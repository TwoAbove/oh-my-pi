import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { parseMhtml } from "@oh-my-pi/pi-utils/ar";
import type { CDPSession, Page } from "puppeteer-core";
import type { ArtifactBundleAllocation } from "../../session/artifacts";
import { throwIfAborted } from "../tool-errors";
import { extractReadableFromHtml, type ReadableFormat, type ReadableResult } from "./readable";
import type { BrowserViewManifest, BrowserViewOriginal, BrowserViewReference } from "./view-types";

type Original = BrowserViewOriginal & { loaderId: string };
type ResponseCapture = {
	original?: Original;
	received: number;
	chunks: Buffer[];
	streamErrors: string[];
	stream?: Promise<Buffer | undefined>;
};
export type ViewStore = (action: "allocate" | "publish" | "discard", bundleId?: string) => Promise<unknown>;

/** One CDP observer per managed target; loader identity survives worker reconnection. */
export class RetainedViewCapture {
	#cdp: CDPSession;
	#page: Page;
	#directory: string;
	#responses = new Map<string, ResponseCapture>();
	#unavailable = new Map<string, string>();
	#pending = new Map<string, Promise<void>>();
	latest: BrowserViewReference | null = null;

	private constructor(page: Page, cdp: CDPSession, directory: string) {
		this.#page = page;
		this.#cdp = cdp;
		this.#directory = directory;
	}

	static async start(page: Page, safeDir: string, targetId: string): Promise<RetainedViewCapture> {
		const cdp = await page.createCDPSession();
		const capture = new RetainedViewCapture(page, cdp, path.join(safeDir, "retained-originals", targetId));
		await fs.mkdir(capture.#directory, { recursive: true });
		try {
			capture.latest = JSON.parse(
				await fs.readFile(path.join(capture.#directory, "latest.json"), "utf8"),
			) as BrowserViewReference;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		cdp.on("Network.requestWillBeSent", event => {
			if (event.type !== "Document") return;
			// Enable while ResourceData is still pending: fast responses can already
			// have decoded their buffer by the time responseReceived reaches us.
			const response: ResponseCapture = { received: 0, chunks: [], streamErrors: [] };
			capture.#responses.set(event.requestId, response);
			response.stream = cdp.send("Network.streamResourceContent", { requestId: event.requestId }).then(
				reply => Buffer.from(reply.bufferedData, "base64"),
				error => {
					response.streamErrors.push(
						`requestWillBeSent: ${error instanceof Error ? error.message : String(error)}`,
					);
					return undefined;
				},
			);
		});
		cdp.on("Network.dataReceived", event => {
			const response = capture.#responses.get(event.requestId);
			if (!response) return;
			response.received += event.dataLength;
			if (event.data) response.chunks.push(Buffer.from(event.data, "base64"));
		});
		cdp.on("Network.responseReceived", event => {
			if (event.type !== "Document") return;
			const response: ResponseCapture = capture.#responses.get(event.requestId) ?? {
				received: 0,
				chunks: [],
				streamErrors: [],
			};
			response.original = {
				loaderId: event.loaderId,
				url: event.response.url,
				status: event.response.status,
				contentType: event.response.mimeType,
				capturedAt: new Date().toISOString(),
				path: "original.body",
			};
			capture.#responses.set(event.requestId, response);
			const earlyStream = response.stream;
			response.stream = (async () => {
				const prefix = await earlyStream;
				if (prefix !== undefined) return prefix;
				// Some Chromium versions expose the resource only after headers.
				return await cdp.send("Network.streamResourceContent", { requestId: event.requestId }).then(
					reply => Buffer.from(reply.bufferedData, "base64"),
					error => {
						response.streamErrors.push(
							`responseReceived: ${error instanceof Error ? error.message : String(error)}`,
						);
						return undefined;
					},
				);
			})();
		});
		cdp.on("Network.loadingFinished", event => {
			const response = capture.#responses.get(event.requestId);
			if (!response?.original) return;
			capture.#responses.delete(event.requestId);
			const loaderId = response.original.loaderId;
			const pending = capture.#saveOriginal(event.requestId, response);
			capture.#pending.set(loaderId, pending);
			void pending.finally(() => capture.#pending.delete(loaderId));
		});
		cdp.on("Network.loadingFailed", event => capture.#responses.delete(event.requestId));
		await cdp.send("Network.enable");
		return capture;
	}

	#originalPath(loaderId: string): string {
		return path.join(this.#directory, createHash("sha256").update(loaderId).digest("hex"));
	}

	async #saveOriginal(requestId: string, response: ResponseCapture): Promise<void> {
		const original = response.original!;
		try {
			const prefix = await response.stream;
			let chunks: Buffer[];
			if (
				prefix !== undefined &&
				prefix.length + response.chunks.reduce((size, chunk) => size + chunk.length, 0) === response.received
			) {
				chunks = [prefix, ...response.chunks];
			} else {
				const body = await this.#cdp.send("Network.getResponseBody", { requestId });
				if (!body.base64Encoded)
					throw new Error(
						prefix === undefined
							? `Native raw response streaming was unavailable; CDP only retained decoded text. ${response.streamErrors.join("; ")}`
							: "Native raw response stream was incomplete; CDP only retained decoded text.",
					);
				chunks = [Buffer.from(body.body, "base64")];
			}
			const base = this.#originalPath(original.loaderId);
			// Iterable writes preserve prefix/chunk order without concatenating the body.
			await fs.writeFile(`${base}.body`, chunks);
			await fs.writeFile(`${base}.json`, JSON.stringify(original));
		} catch (error) {
			this.#unavailable.set(
				original.loaderId,
				`Original main response body unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	async capture<T>(
		store: ViewStore,
		signal: AbortSignal,
		format: ReadableFormat,
		options: { screenshot?: () => Promise<Uint8Array>; inspect?: () => Promise<T> },
	): Promise<{
		reference: BrowserViewReference;
		markdown?: string;
		text?: string;
		inspection?: T;
		screenshot?: Uint8Array;
		screenshotPath?: string;
	}> {
		throwIfAborted(signal);
		const bundle = (await store("allocate")) as ArtifactBundleAllocation;
		try {
			const frame = (await this.#cdp.send("Page.getFrameTree")).frameTree.frame;
			const capturedAt = new Date().toISOString();
			const manifest: BrowserViewManifest = {
				version: 1,
				url: this.#page.url(),
				title: await this.#page.title(),
				capturedAt,
				files: [],
				warnings: [],
			};
			const save = async (
				name: string,
				bytes: Uint8Array,
				role: BrowserViewManifest["files"][number]["role"],
				contentType: string,
				sourceUrl?: string,
			): Promise<void> => {
				throwIfAborted(signal);
				const dest = path.join(bundle.stagingPath, name);
				await fs.mkdir(path.dirname(dest), { recursive: true });
				throwIfAborted(signal);
				await fs.writeFile(dest, bytes);
				manifest.files.push({
					path: name,
					role,
					contentType,
					bytes: bytes.byteLength,
					sha256: createHash("sha256").update(bytes).digest("hex"),
					...(sourceUrl ? { sourceUrl } : {}),
				});
			};
			const snapshot = await this.#cdp.send("Page.captureSnapshot", { format: "mhtml" });
			const mhtml = Buffer.from(snapshot.data);
			await save("page.mhtml", mhtml, "snapshot", "multipart/related");
			const parsed = await parseMhtml(mhtml);
			let html: string | undefined;
			for (const part of parsed.parts) {
				const main = part.path === parsed.mainDocumentPath;
				await save(part.path, part.bytes, main ? "rendered" : "resource", part.contentType, part.location);
				if (main) html = new TextDecoder(part.charset ?? "utf-8").decode(part.bytes);
			}
			if (html === undefined) throw new Error("Saved MHTML contains no main document");
			let readable: ReadableResult | null = null;
			try {
				readable = await extractReadableFromHtml(html, manifest.url, format);
			} catch (error) {
				manifest.warnings.push(
					`Reader extraction failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (!readable) manifest.warnings.push("No readable content was extracted from the saved snapshot.");
			const markdown = readable?.markdown;
			const text = readable?.text;
			await save("index.md", Buffer.from(markdown ?? ""), "markdown", "text/markdown");
			if (text !== undefined) await save("page.txt", Buffer.from(text), "text", "text/plain");
			const screenshot = await options.screenshot?.();
			if (screenshot !== undefined) await save("screenshot.png", screenshot, "screenshot", "image/png");
			await this.#pending.get(frame.loaderId);
			try {
				const base = this.#originalPath(frame.loaderId);
				const original = JSON.parse(await fs.readFile(`${base}.json`, "utf8")) as Original;
				if (original.loaderId !== frame.loaderId) throw new Error("Original document identity mismatch");
				await save(
					"original.body",
					await fs.readFile(`${base}.body`),
					"response",
					original.contentType,
					original.url,
				);
				const { loaderId: _, ...metadata } = original;
				manifest.original = metadata;
			} catch {
				manifest.warnings.push(
					this.#unavailable.get(frame.loaderId) ??
						"Original main response body was unavailable for this document (not observed or evicted).",
				);
			}
			const beforeInspection = (await this.#cdp.send("Page.getFrameTree")).frameTree.frame;
			if (beforeInspection.loaderId !== frame.loaderId || this.#page.url() !== manifest.url)
				throw new Error("Document changed during retained inspection");
			const inspection = await options.inspect?.();
			const after = (await this.#cdp.send("Page.getFrameTree")).frameTree.frame;
			if (after.loaderId !== frame.loaderId || this.#page.url() !== manifest.url)
				throw new Error("Document changed during retained inspection");
			throwIfAborted(signal);
			await fs.writeFile(path.join(bundle.stagingPath, "view.json"), JSON.stringify(manifest, null, 2));
			await store("publish", bundle.id);
			throwIfAborted(signal);
			const content = format === "text" ? text : markdown;
			const reference: BrowserViewReference = {
				artifact: `artifact://${bundle.id}${format === "text" && text !== undefined ? "/page.txt" : ""}`,
				url: manifest.url,
				capturedAt,
				characters: (content ?? "").length,
				bytes: Buffer.byteLength(content ?? ""),
			};
			this.latest = reference;
			await fs.writeFile(path.join(this.#directory, "latest.json"), JSON.stringify(reference)).catch(error => {
				console.warn("Could not persist latest retained-view pointer", error);
			});
			return {
				reference,
				markdown,
				text,
				inspection,
				screenshot,
				screenshotPath: screenshot === undefined ? undefined : path.join(bundle.assetsPath, "screenshot.png"),
			};
		} catch (error) {
			if (!signal.aborted) await store("discard", bundle.id);
			throw error;
		}
	}

	async close(): Promise<void> {
		await Promise.all(this.#pending.values());
		await this.#cdp.detach();
	}
}

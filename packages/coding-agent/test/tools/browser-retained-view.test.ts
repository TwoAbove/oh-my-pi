import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { RetainedViewCapture, type ViewStore } from "../../src/tools/browser/retained-view";

async function fixture() {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "retained-capture-test-"));
	const stagingPath = path.join(directory, "staging");
	await fs.mkdir(stagingPath);
	let loaderId = "loader-before";
	const actions: string[] = [];
	const stream = Promise.withResolvers<{ bufferedData: string }>();
	const cdp = Object.assign(new EventEmitter(), {
		async send(method: string) {
			switch (method) {
				case "Network.enable":
					return {};
				case "Network.streamResourceContent":
					return stream.promise;
				case "Network.getResponseBody":
					return { body: "decoded €é", base64Encoded: false };
				case "Page.getFrameTree":
					return { frameTree: { frame: { id: "main", loaderId } } };
				case "Page.captureSnapshot":
					return {
						data: [
							"MIME-Version: 1.0",
							'Content-Type: multipart/related; boundary="capture-boundary"',
							"",
							"--capture-boundary",
							"Content-Type: text/html; charset=utf-8",
							"Content-Location: https://example.test/",
							"Content-Transfer-Encoding: base64",
							"",
							Buffer.from(
								"<html><head><title>Capture</title></head><body><article><p>Saved evidence for a retained browser inspection.</p></article></body></html>",
							).toString("base64"),
							"--capture-boundary",
							"Content-Type: text/css",
							"Content-Location: https://example.test/style.css",
							"",
							"article { color: black; }",
							"--capture-boundary--",
							"",
						].join("\r\n"),
					};
				default:
					throw new Error(`Unexpected CDP method: ${method}`);
			}
		},
		async detach() {},
	});
	const page = {
		createCDPSession: async () => cdp,
		url: () => "https://example.test/",
		title: async () => "Capture",
	} as unknown as Page;
	const capture = await RetainedViewCapture.start(page, directory, "target");
	const store: ViewStore = async action => {
		actions.push(action);
		return { id: "capture", stagingPath, assetsPath: stagingPath };
	};
	return {
		capture,
		cdp,
		stream,
		store,
		actions,
		stagingPath,
		changeLoader() {
			loaderId = "loader-after";
		},
		async close() {
			await capture.close();
			await fs.rm(directory, { recursive: true, force: true });
		},
	};
}

const screenshot = async () => Buffer.from("exact screenshot bytes");

describe("retained view capture integrity", () => {
	it("publishes semantic evidence and inspection without screenshot capability", async () => {
		const f = await fixture();
		try {
			const result = await f.capture.capture(f.store, new AbortController().signal, "text", {
				inspect: async () => "saved observation",
			});
			expect(f.actions).toEqual(["allocate", "publish"]);
			expect(result.inspection).toBe("saved observation");
			expect(result.text).toContain("Saved evidence for a retained browser inspection.");
			expect(await fs.readFile(path.join(f.stagingPath, "page.txt"), "utf8")).toBe(result.text!);
			expect(await fs.readFile(path.join(f.stagingPath, "index.md"), "utf8")).toBe(result.markdown!);
			expect(await fs.readFile(path.join(f.stagingPath, "index.html"), "utf8")).toContain(
				"Saved evidence for a retained browser inspection.",
			);
			expect(await fs.readFile(path.join(f.stagingPath, "page.mhtml"), "utf8")).toContain(
				"Content-Location: https://example.test/style.css",
			);
			const manifest = JSON.parse(await fs.readFile(path.join(f.stagingPath, "view.json"), "utf8"));
			const resource = manifest.files.find((file: { role: string }) => file.role === "resource");
			expect(await fs.readFile(path.join(f.stagingPath, resource.path), "utf8")).toContain(
				"article { color: black; }",
			);
			expect(manifest.files.some((file: { role: string }) => file.role === "screenshot")).toBe(false);
			await expect(fs.stat(path.join(f.stagingPath, "screenshot.png"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(result.screenshot).toBeUndefined();
			expect(result.screenshotPath).toBeUndefined();
			expect(f.capture.latest).toEqual(result.reference);
		} finally {
			await f.close();
		}
	});

	it("rejects an explicit screenshot failure instead of publishing semantic evidence as a screenshot", async () => {
		const f = await fixture();
		const failure = new Error("Page is too large");
		try {
			await expect(
				f.capture.capture(f.store, new AbortController().signal, "markdown", {
					screenshot: async () => {
						throw failure;
					},
				}),
			).rejects.toBe(failure);
			expect(f.actions).toEqual(["allocate", "discard"]);
			expect(f.capture.latest).toBeNull();
		} finally {
			await f.close();
		}
	});

	it("combines buffered and streamed bytes without decoding Windows-1252 or removing a BOM", async () => {
		const f = await fixture();
		try {
			const prefix = Buffer.from([0xef, 0xbb, 0xbf, 0x80]);
			const suffix = Buffer.from([0xe9, 0x0a]);
			f.cdp.emit("Network.responseReceived", {
				requestId: "request",
				loaderId: "loader-before",
				type: "Document",
				response: {
					url: "https://example.test/",
					status: 200,
					mimeType: "text/html",
					headers: { "Content-Type": "text/html; charset=windows-1252" },
				},
			});
			f.cdp.emit("Network.dataReceived", {
				requestId: "request",
				dataLength: prefix.length,
				encodedDataLength: prefix.length,
			});
			f.cdp.emit("Network.dataReceived", {
				requestId: "request",
				dataLength: suffix.length,
				encodedDataLength: suffix.length,
				data: suffix.toString("base64"),
			});
			f.cdp.emit("Network.loadingFinished", {
				requestId: "request",
				encodedDataLength: prefix.length + suffix.length,
			});
			f.stream.resolve({ bufferedData: prefix.toString("base64") });
			await f.capture.capture(f.store, new AbortController().signal, "markdown", { screenshot });
			expect(await fs.readFile(path.join(f.stagingPath, "original.body"))).toEqual(Buffer.concat([prefix, suffix]));
		} finally {
			await f.close();
		}
	});

	it("does not substitute a decoded response string when raw streaming is unavailable", async () => {
		const f = await fixture();
		try {
			f.cdp.emit("Network.responseReceived", {
				requestId: "request",
				loaderId: "loader-before",
				type: "Document",
				response: { url: "https://example.test/", status: 200, mimeType: "text/html", headers: {} },
			});
			f.stream.reject(new Error("Streaming unavailable"));
			f.cdp.emit("Network.loadingFinished", { requestId: "request", encodedDataLength: 12 });
			await f.capture.capture(f.store, new AbortController().signal, "markdown", { screenshot });
			const manifest = JSON.parse(await fs.readFile(path.join(f.stagingPath, "view.json"), "utf8"));
			expect(manifest.original).toBeUndefined();
			expect(manifest.files.some((file: { path: string }) => file.path === "original.body")).toBe(false);
		} finally {
			await f.close();
		}
	});

	it("omits an incomplete raw stream rather than publishing decoded fallback text", async () => {
		const f = await fixture();
		try {
			f.cdp.emit("Network.responseReceived", {
				requestId: "request",
				loaderId: "loader-before",
				type: "Document",
				response: { url: "https://example.test/", status: 200, mimeType: "text/html", headers: {} },
			});
			f.cdp.emit("Network.dataReceived", { requestId: "request", dataLength: 3, encodedDataLength: 3 });
			f.stream.resolve({ bufferedData: Buffer.from([0x80, 0xe9]).toString("base64") });
			f.cdp.emit("Network.loadingFinished", { requestId: "request", encodedDataLength: 3 });
			await f.capture.capture(f.store, new AbortController().signal, "markdown", { screenshot });
			const manifest = JSON.parse(await fs.readFile(path.join(f.stagingPath, "view.json"), "utf8"));
			expect(manifest.original).toBeUndefined();
			expect(manifest.files.some((file: { path: string }) => file.path === "original.body")).toBe(false);
		} finally {
			await f.close();
		}
	});

	it("rejects a loader change during inspection before publishing", async () => {
		const f = await fixture();
		try {
			await expect(
				f.capture.capture(f.store, new AbortController().signal, "markdown", {
					screenshot,
					inspect: async () => {
						f.changeLoader();
						return "different document";
					},
				}),
			).rejects.toThrow();
			expect(f.actions).not.toContain("publish");
			expect(f.capture.latest).toBeNull();
		} finally {
			await f.close();
		}
	});

	it("does not publish a cancelled inspection and allows a later capture", async () => {
		const f = await fixture();
		const controller = new AbortController();
		try {
			await expect(
				f.capture.capture(f.store, controller.signal, "markdown", {
					screenshot,
					inspect: async () => {
						controller.abort(new Error("capture cancelled"));
						return "late inspection";
					},
				}),
			).rejects.toThrow();
			expect(f.actions).not.toContain("publish");
			expect(f.capture.latest).toBeNull();
			const next = await f.capture.capture(f.store, new AbortController().signal, "markdown", { screenshot });
			expect(f.capture.latest).toEqual(next.reference);
			expect(f.actions.filter(action => action === "publish")).toEqual(["publish"]);
			expect(await fs.readFile(path.join(f.stagingPath, "screenshot.png"))).toEqual(await screenshot());
		} finally {
			await f.close();
		}
	});

	it("returns the saved inspection when the live document changes during publication", async () => {
		const f = await fixture();
		let liveDocument = "document A";
		try {
			const result = await f.capture.capture(
				async (action, bundleId) => {
					if (action === "publish") {
						f.changeLoader();
						liveDocument = "document B";
					}
					return f.store(action, bundleId);
				},
				new AbortController().signal,
				"markdown",
				{
					screenshot,
					inspect: async () => liveDocument,
				},
			);
			expect(liveDocument).toBe("document B");
			expect(result.inspection).toBe("document A");
			const manifest = JSON.parse(await fs.readFile(path.join(f.stagingPath, "view.json"), "utf8"));
			expect(manifest.url).toBe("https://example.test/");
			expect(manifest.title).toBe("Capture");
			expect(f.capture.latest).toEqual(result.reference);
		} finally {
			await f.close();
		}
	});
});

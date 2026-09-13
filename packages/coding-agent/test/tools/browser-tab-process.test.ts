import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveArtifactMember } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import type { BrowserViewManifest, BrowserViewReference } from "@oh-my-pi/pi-coding-agent/tools/browser/view-types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { getTabsMapForTest, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

function makeSession(): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "browser.headless": true }),
	};
}

function createBrowserHost() {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown) => prelude.invoke(parameters, { session, toolCallId: "browser-tab-process-test" });
}

async function waitForCondition(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for browser lifecycle condition");
		await Bun.sleep(10);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tab process", () => {
	it("preserves encoded response bytes and the full-resolution selector screenshot", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browser-view-integrity-"));
		let sequence = 0;
		const documents = [
			{
				charset: "windows-1252",
				bytes: Buffer.concat([
					Buffer.from("<html><body><p>"),
					Buffer.from([0x80, 0xe9]),
					Buffer.from("</p></body></html>"),
				]),
			},
			{
				charset: "utf-8",
				bytes: Buffer.concat([
					Buffer.from([0xef, 0xbb, 0xbf]),
					Buffer.from("<html><body><p>Euro € and café</p></body></html>"),
				]),
			},
		];
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				const pathname = new URL(request.url).pathname;
				if (pathname !== "/0" && pathname !== "/1") return new Response(null, { status: 404 });
				const document = documents[Number(pathname.slice(1))]!;
				return new Response(document.bytes, {
					headers: { "content-type": `text/html; charset=${document.charset}` },
				});
			},
		});
		const session: ToolSession = {
			...makeSession(),
			cwd: directory,
			settings: Settings.isolated({ "browser.headless": true, "browser.retainViews": true }),
			getArtifactsDir: () => directory,
			allocateOutputArtifact: async toolType => {
				const id = String(++sequence);
				return { id, path: path.join(directory, `${id}.${toolType}.log`) };
			},
		};
		const prelude = createBrowserPrelude(session);
		const invoke = (parameters: unknown) =>
			prelude.invoke(parameters, { session, toolCallId: "capture-integrity-test" });
		const name = `capture-integrity-${process.pid}`;
		const member = async (reference: BrowserViewReference, file: string) => {
			const id = reference.artifact.slice("artifact://".length).split("/")[0]!;
			return fs.readFile(await resolveArtifactMember(path.join(directory, `${id}.browser-view.assets`), file));
		};
		try {
			await invoke({ action: "open", name, url: `${server.url}0` });
			for (const [index, document] of documents.entries()) {
				const result = await runInTab(name, {
					session,
					timeoutMs: 30_000,
					code: `await tab.goto(${JSON.stringify(`${server.url}${index}`)}); await tab.observe(); return tab.view();`,
				});
				expect(await member(result.returnValue as BrowserViewReference, "original.body")).toEqual(document.bytes);
			}
			const result = await runInTab(name, {
				session,
				timeoutMs: 30_000,
				code: `
					await page.setViewport({ width: 1600, height: 600, deviceScaleFactor: 1 });
					await page.evaluate(() => { document.body.innerHTML = '<div id="capture" style="width:1400px;height:80px;background:rgb(12,34,56)"></div>'; });
					const element = await page.$("#capture");
					const expected = Buffer.from(await element.screenshot({ type: "png", scrollIntoView: false })).toString("base64");
					await element.dispose();
					const dest = await tab.screenshot({ selector: "#capture", silent: true });
					return { expected, dest, view: tab.view() };
				`,
			});
			const { expected, dest, view } = result.returnValue as {
				expected: string;
				dest: string;
				view: BrowserViewReference;
			};
			const screenshot = await member(view, "screenshot.png");
			expect(screenshot).toEqual(Buffer.from(expected, "base64"));
			expect(screenshot.readUInt32BE(16)).toBe(1400);
			expect(screenshot.readUInt32BE(20)).toBe(80);
			expect(await fs.readFile(dest)).toEqual(screenshot);
			expect(result.screenshots).toEqual([
				{ dest, mimeType: "image/png", bytes: screenshot.length, width: 1400, height: 80 },
			]);
		} finally {
			await invoke({ action: "close", name, kill: true });
			await server.stop(true);
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 180_000);

	it("retains distinct saved documents, resources and original responses across navigation, recycle and close", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browser-views-"));
		let sequence = 0;
		let requests = 0;
		let documentVersion = 1;
		let pendingBody: ReadableStreamDefaultController<Uint8Array> | undefined;
		const image = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==",
			"base64",
		);
		const source = (version: number) =>
			`<html><head><title>Report ${version}</title></head><body><article><h1>Report ${version}</h1><p>The original report contains independently retained evidence for document ${version}.</p><img src="/image.png"><p>Additional report details support the financial statement and its reported figures.</p></article><script>document.querySelector('h1').textContent='Rendered ${version}'</script></body></html>`;
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				requests++;
				const pathname = new URL(request.url).pathname;
				if (pathname === "/image.png") return new Response(image, { headers: { "content-type": "image/png" } });
				if (pathname === "/release") {
					if (!pendingBody) return new Response("No pending document", { status: 409 });
					pendingBody.close();
					pendingBody = undefined;
					return new Response(null, { status: 204 });
				}
				if (pathname !== "/") return new Response(null, { status: 404 });
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							pendingBody = controller;
							controller.enqueue(Buffer.from(source(documentVersion)));
						},
					}),
					{ headers: { "content-type": "text/html; charset=utf-8" } },
				);
			},
		});
		const session: ToolSession = {
			...makeSession(),
			cwd: directory,
			settings: Settings.isolated({ "browser.headless": true, "browser.retainViews": true }),
			getArtifactsDir: () => directory,
			allocateOutputArtifact: async toolType => {
				const id = String(++sequence);
				return { id, path: path.join(directory, `${id}.${toolType}.log`) };
			},
		};
		const prelude = createBrowserPrelude(session);
		const invoke = (parameters: unknown) => prelude.invoke(parameters, { session, toolCallId: "retained-view-test" });
		const name = `retained-${process.pid}`;
		const url = server.url.href;
		// Keep the native response available until the browser has processed the
		// header notification and a protocol roundtrip. Already-finished responses
		// intentionally cannot promise raw bytes; that fallback is tested separately.
		const navigate = `{
			const response = page.waitForResponse(response => response.url() === ${JSON.stringify(url)});
			const navigation = tab.goto(${JSON.stringify(url)});
			await response;
			const checkpoint = await page.createCDPSession();
			try { await checkpoint.send("Page.getFrameTree"); } finally { await checkpoint.detach(); }
			await fetch(${JSON.stringify(`${url}release`)});
			await navigation;
		}`;
		try {
			await invoke({ action: "open", name, url: "about:blank" });
			const first = await runInTab(name, {
				session,
				timeoutMs: 30_000,
				code: `${navigate} await tab.observe(); const first = tab.view(); ${navigate} await tab.extract("text"); return [first, tab.view()];`,
			});
			const references = first.returnValue as BrowserViewReference[];
			expect(first.views).toEqual(references);
			expect(references[0]!.artifact).not.toBe(references[1]!.artifact);
			expect(references[1]!.artifact).toEndWith("/page.txt");
			const readMember = async (reference: BrowserViewReference, member: string) => {
				const id = reference.artifact.slice("artifact://".length).split("/")[0]!;
				return await resolveArtifactMember(path.join(directory, `${id}.browser-view.assets`), member);
			};
			const manifest = JSON.parse(
				await fs.readFile(await readMember(references[0]!, "view.json"), "utf8"),
			) as BrowserViewManifest;
			expect(await fs.readFile(await readMember(references[0]!, "original.body"), "utf8")).toBe(source(1));
			expect(await fs.readFile(await readMember(references[0]!, "index.html"), "utf8")).toContain("Rendered 1");
			const resource = manifest.files.find(file => file.contentType === "image/png" && file.role === "resource");
			expect(resource).toBeDefined();
			expect(await fs.readFile(await readMember(references[0]!, resource!.path))).toEqual(image);
			const beforeView = requests;
			await runInTab(name, { session, timeoutMs: 10_000, code: "return tab.view();" });
			expect(requests).toBe(beforeView);
			await runInTab(name, {
				session,
				timeoutMs: 30_000,
				code: "await page.setRequestInterception(true); page.setRequestInterception = async () => { throw new Error('recycle'); }; return true;",
			});
			const afterRecycle = await runInTab(name, {
				session,
				timeoutMs: 30_000,
				code: "await tab.observe(); return tab.view();",
			});
			const recycled = afterRecycle.returnValue as BrowserViewReference;
			expect(await fs.readFile(await readMember(recycled, "original.body"), "utf8")).toBe(source(1));
			documentVersion = 2;
			let failure: unknown;
			try {
				await runInTab(name, {
					session,
					timeoutMs: 30_000,
					code: `${navigate} await tab.observe(); throw new Error("after saved view");`,
				});
			} catch (error) {
				failure = error;
			}
			const failedViews = (failure as Error & { views: BrowserViewReference[] }).views;
			expect(failedViews).toHaveLength(1);
			const failedManifest = await fs.readFile(await readMember(failedViews[0]!, "view.json"), "utf8");
			if (!(JSON.parse(failedManifest) as BrowserViewManifest).original) {
				throw new Error(`Saved fourth view has no original response:\n${failedManifest}`);
			}
			expect(await fs.readFile(await readMember(failedViews[0]!, "original.body"), "utf8")).toBe(source(2));
			await invoke({ action: "close", name, kill: true });
			await server.stop(true);
			expect(await fs.readFile(await readMember(references[0]!, "original.body"), "utf8")).toBe(source(1));
			expect(manifest.files.some(file => file.role === "screenshot")).toBe(false);
		} finally {
			await invoke({ action: "close", name, kill: true });
			await server.stop(true);
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 180_000);

	it("runs each Puppeteer tab in a child process", async () => {
		const invokeBrowser = createBrowserHost();
		const name = `process-tab-${process.pid}`;

		try {
			await invokeBrowser({
				action: "open",
				name,
				url: "data:text/html,<script>globalThis.__ompMainWorld = 42</script>",
			});
			const tabSession = getTabsMapForTest().get(name);
			if (tabSession?.backend !== "worker") throw new Error("Browser tab was not created");
			expect(tabSession.worker.mode).toBe("process");

			const result = await invokeBrowser({
				action: "run",
				name,
				code: "return await tab.evaluate(() => globalThis.__ompMainWorld);",
			});
			expect(result.details).toMatchObject({ value: 42 });
		} finally {
			await invokeBrowser({ action: "close", name, kill: true });
		}
		expect(getTabsMapForTest().has(name)).toBe(false);
	}, 30_000);

	it("contains a clean child exit and permits a fresh tab", async () => {
		const invokeBrowser = createBrowserHost();
		const name = `process-exit-${process.pid}`;

		try {
			await invokeBrowser({
				action: "open",
				name,
				timeout: 45,
				url: "data:text/html,<h1>before crash</h1>",
			});
			const crash = invokeBrowser({
				action: "run",
				name,
				timeout: 10,
				code: `
					if (!Bun.argv.includes("__omp_worker_tab_process")) {
						throw new Error("Browser tab runtime is not process-isolated");
					}
					process.exit(0);
				`,
			});
			await expect(crash).rejects.toThrow("browser tab worker exited with code 0");

			await waitForCondition(() => !getTabsMapForTest().has(name));
			await invokeBrowser({
				action: "open",
				name,
				timeout: 45,
				url: "data:text/html,<h1>after crash</h1>",
			});
			const followup = await invokeBrowser({
				action: "run",
				name,
				code: "return await tab.evaluate(() => document.querySelector('h1')?.textContent);",
			});
			expect(followup.details).toMatchObject({ value: "after crash" });
		} finally {
			await invokeBrowser({ action: "close", name, kill: true });
		}
	}, 120_000);

	it("returns completed work when cleanup fails and recycles the tab", async () => {
		const invokeBrowser = createBrowserHost();
		const name = `cleanup-recovery-${process.pid}`;
		const url = "data:text/html,<title>cleanup recovery</title>";

		try {
			await invokeBrowser({ action: "open", name, url });
			const result = await invokeBrowser({
				action: "run",
				name,
				code: `
					await page.setRequestInterception(true);
					page.setRequestInterception = async () => {
						throw new Error("simulated cleanup failure");
					};
					return "completed";
				`,
			});
			expect(result.details).toMatchObject({ value: "completed" });

			const followup = await invokeBrowser({
				action: "run",
				name,
				code: "return tab.url();",
			});
			expect(followup.details).toMatchObject({ value: url });
		} finally {
			await invokeBrowser({ action: "close", name, kill: true });
		}
	}, 30_000);
});

import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude, persistBrowserOutputArtifact } from "@oh-my-pi/pi-coding-agent/tools/browser";
import * as tabSupervisor from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

function makeSession(settings = Settings.isolated({ "browser.enabled": true })): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
	};
}

describe("browser prelude", () => {
	it("returns an artifact for direct extraction while retaining raw text for in-tab processing", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "browser-extract-"));
		const artifactPath = path.join(tempDir, "full.txt");
		const content = `start\n${"é".repeat(100_000)}\nEND_SENTINEL`;
		const run = spyOn(tabSupervisor, "runInTab").mockResolvedValue({
			displays: [],
			returnValue: content,
			screenshots: [],
		});
		const session: ToolSession = {
			...makeSession(),
			allocateOutputArtifact: async () => ({ id: "extracted", path: artifactPath }),
		};
		const context = { session, toolCallId: "browser-extract-test" };
		const prelude = createBrowserPrelude(session);
		try {
			const result = await prelude.invoke(
				{ action: "call", name: "docs", chain: [{ method: "extract", args: ["markdown"] }] },
				context,
			);
			expect(result.details).toMatchObject({
				value: {
					artifact: "artifact://extracted",
					characters: content.length,
					bytes: Buffer.byteLength(content, "utf-8"),
				},
			});
			expect(result.content).toEqual([]);
			expect(await Bun.file(artifactPath).text()).toBe(content);
			const raw = await prelude.invoke(
				{ action: "run", name: "docs", code: "return await tab.extract();" },
				context,
			);
			expect(raw.details).toMatchObject({ value: content });
			const unavailable = makeSession();
			await expect(
				createBrowserPrelude(unavailable).invoke(
					{ action: "call", name: "docs", chain: [{ method: "extract", args: ["text"] }] },
					{ session: unavailable, toolCallId: "browser-extract-unavailable" },
				),
			).rejects.toThrow(/refusing to truncate output/);
		} finally {
			run.mockRestore();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("persists browser output byte-for-byte and refuses lossy fallback", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "browser-artifact-"));
		const artifactPath = path.join(tempDir, "full.txt");
		const content = `start\n${"é".repeat(100_000)}\nEND_SENTINEL`;
		try {
			const id = await persistBrowserOutputArtifact(
				{
					...makeSession(),
					allocateOutputArtifact: async () => ({ id: "full", path: artifactPath }),
				},
				content,
			);
			expect(id).toBe("full");
			expect(await Bun.file(artifactPath).text()).toBe(content);
			await expect(persistBrowserOutputArtifact(makeSession(), content)).rejects.toThrow(
				/refusing to truncate output/,
			);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("tracks the live browser capability setting", () => {
		const settings = Settings.isolated();
		settings.set("browser.enabled", false);
		const prelude = createBrowserPrelude(makeSession(settings));

		expect(prelude.enabled?.()).toBe(false);
		settings.set("browser.enabled", true);
		expect(prelude.enabled?.()).toBe(true);
	});

	it("validates host arguments before dispatch", async () => {
		const session = makeSession();
		const prelude = createBrowserPrelude(session);
		const context = { session, toolCallId: "browser-invalid-arguments" };

		await expect(prelude.invoke({ action: "run", name: "x", code: 42 }, context)).rejects.toThrow(
			/browser received invalid arguments/,
		);
		await expect(prelude.invoke({ action: "run", name: "x" }, context)).rejects.toThrow(
			"Action 'run' requires exactly one of 'code' or 'fn'.",
		);
		await expect(
			prelude.invoke({ action: "run", name: "x", code: "return 1", fn: "() => 1" }, context),
		).rejects.toThrow("Action 'run' requires exactly one of 'code' or 'fn'.");
		await expect(prelude.invoke({ action: "run", name: "x", code: "   " }, context)).rejects.toThrow(
			"Action 'run' requires exactly one of 'code' or 'fn'.",
		);
		await expect(prelude.invoke({ action: "call", name: "x", chain: [] }, context)).rejects.toThrow(
			"Action 'call' requires a non-empty 'chain'.",
		);
	});

	it("closes through the real host for an absent named tab", async () => {
		const session = makeSession();
		const prelude = createBrowserPrelude(session);
		const result = await prelude.invoke(
			{ action: "close", name: `missing-${crypto.randomUUID()}` },
			{ session, toolCallId: "browser-close-missing" },
		);

		expect(result.content).toEqual([
			{
				type: "text",
				text: expect.stringMatching(/^No tab named "missing-/),
			},
		]);
	});

	it("owns actions and exposes tab handles instead of browser.run", async () => {
		const calls: unknown[] = [];
		const displayed: unknown[] = [];
		const context = createContext({
			__omp_display__: (value: unknown) => displayed.push(value),
			__omp_prelude__: async (name: string, parameters: unknown) => {
				calls.push({ name, parameters });
				if (parameters === null || typeof parameters !== "object") return { text: "", details: {} };
				const action = Reflect.get(parameters, "action");
				const tabName = Reflect.get(parameters, "name");
				return {
					text: action === "open" ? "Opened tab" : "",
					details: {
						name: typeof tabName === "string" ? tabName : "main",
						value: action === "call" ? "page title" : undefined,
					},
				};
			},
		});
		const session = makeSession();
		const prelude = createBrowserPrelude(session);
		runInContext(prelude.javascript, context);
		const browser = runInContext("browser", context);

		const tab = await browser.open({ action: "close", name: "docs", url: "https://example.com" });
		expect(tab.name).toBe("docs");
		expect(String(tab)).toBe("<tab docs>");
		expect(String(tab.id(5))).toBe("<element tab.id(5) on docs>");
		expect(await tab.title()).toBe("page title");
		expect(browser.run).toBeUndefined();
		await browser.close({ action: "run", all: true });
		await expect(browser.open(null)).rejects.toThrow(/expects an options object/);
		expect(displayed).toEqual(["Opened tab"]);
		expect(calls).toEqual([
			{
				name: "browser",
				parameters: { action: "open", name: "docs", url: "https://example.com" },
			},
			{
				name: "browser",
				parameters: { action: "call", name: "docs", chain: [{ method: "title", args: [] }] },
			},
			{
				name: "browser",
				parameters: { action: "close", all: true },
			},
		]);
	});
});

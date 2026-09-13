import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type completeSimple, Effort, type ImageContent, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ImageAttachmentEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TINY_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="7"><rect width="12" height="7" fill="red"/></svg>';

const visionModel: Model<"openai-responses"> = buildModel({
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
	contextWindow: 128000,
	maxTokens: 4096,
});

const textOnlyModel: Model<"openai-responses"> = {
	...visionModel,
	id: "gpt-4.1",
	input: ["text"],
};

const reasoningVisionModel: Model<"openai-responses"> = {
	...visionModel,
	id: "gpt-5-vision",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
};

interface CreateSessionOptions {
	availableModels?: Model<"openai-responses">[];
	activeModel?: Model<"openai-responses">;
	configureVisionRole?: boolean;
	imageAttachments?: ImageAttachmentEntry[];
}

interface CompleteSimpleStub {
	calls: unknown[][];
	fn: typeof completeSimple;
}

function createSession(
	cwd: string,
	model: Model<"openai-responses">,
	apiKey: string | undefined = "test-key",
	settings = Settings.isolated(),
	options: CreateSessionOptions = {},
): ToolSession {
	settings.set("images.autoResize", false);
	const availableModels = options.availableModels ?? [model];
	const activeModel = options.activeModel ?? model;
	if (options.configureVisionRole !== false) {
		settings.setModelRole("vision", `${model.provider}/${model.id}`);
	}

	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getModelString: () => `${activeModel.provider}/${activeModel.id}`,
		getActiveModelString: () => `${activeModel.provider}/${activeModel.id}`,
		getActiveModel: () => activeModel,
		settings,
		modelRegistry: {
			getAvailable: () => availableModels,
			getApiKey: async () => apiKey,
			getApiKeyForProvider: async () => apiKey,
			authStorage: { rotateSessionCredential: async () => false },
			resolver: () => async () => apiKey,
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
	};
	if (options.imageAttachments) {
		session.getImageAttachments = () => options.imageAttachments ?? [];
	}
	return session;
}

function createCompleteSimpleSuccessStub(text: string): CompleteSimpleStub {
	const calls: unknown[][] = [];
	const fn = (async (...args: unknown[]) => {
		calls.push(args);
		return {
			role: "assistant",
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			content: [{ type: "text", text }],
		};
	}) as typeof completeSimple;
	return { calls, fn };
}

function createCompleteSimpleForbiddenStub(): CompleteSimpleStub {
	const calls: unknown[][] = [];
	const fn = (async (...args: unknown[]) => {
		calls.push(args);
		throw new Error("completeSimple should not be called");
	}) as typeof completeSimple;
	return { calls, fn };
}

function createCompleteSimpleHangingStub(): CompleteSimpleStub {
	const calls: unknown[][] = [];
	const fn = (async (...args: unknown[]) => {
		calls.push(args);
		const options = args[2] as { signal?: AbortSignal } | undefined;
		const signal = options?.signal;
		const aborted = Promise.withResolvers<void>();
		if (signal?.aborted) aborted.resolve();
		else signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
		return {
			role: "assistant",
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "aborted",
			timestamp: Date.now(),
			content: [],
		};
	}) as unknown as typeof completeSimple;
	return { calls, fn };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
}

describe("read image questions", () => {
	let testDir: string;
	let imagePath: string;

	beforeAll(() => {
		testDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-read-image-question-"));
		imagePath = path.join(testDir, "screen.png");
		fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));
	});

	afterAll(() => {
		removeSyncWithRetries(testDir);
	});

	it("returns only answer text and sends image before the question", async () => {
		const stub = createCompleteSimpleSuccessStub("Detected text: Settings");
		const tool = new ReadTool(createSession(testDir, visionModel), stub.fn);

		const result = await tool.execute("call", { path: `${imagePath}?q=What text is visible?` });

		expect(result.content).toEqual([{ type: "text", text: "Detected text: Settings" }]);
		expect(stub.calls).toHaveLength(1);
		const request = stub.calls[0]?.[1] as { messages?: Array<{ content?: unknown }> } | undefined;
		const content = request?.messages?.[0]?.content;
		const parts = (Array.isArray(content) ? content : []) as Array<{ type: string; text?: string }>;
		expect(parts[0]?.type).toBe("image");
		expect(parts[1]).toEqual({ type: "text", text: "What text is visible?" });
	});

	it("keeps retained image hints portable and sends artifact questions to the vision reader", async () => {
		const artifacts = path.join(testDir, "artifacts");
		const assets = path.join(artifacts, "0.browser-view.assets");
		fs.mkdirSync(assets, { recursive: true });
		fs.writeFileSync(path.join(artifacts, "0.browser-view.log"), "Retained page");
		fs.writeFileSync(path.join(assets, "screenshot.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		fs.writeFileSync(path.join(assets, "index.md"), "Retained page");
		const stub = createCompleteSimpleSuccessStub("Retained pixels inspected");
		const session = createSession(testDir, visionModel, "test-key", Settings.isolated(), {
			activeModel: textOnlyModel,
		});
		session.localProtocolOptions = { getArtifactsDir: () => artifacts };
		const tool = new ReadTool(session, stub.fn);
		const reference = "artifact://0/screenshot.png";
		const metadata = await tool.execute("retained-hint", { path: reference });
		expect(textOf(metadata)).toContain(`${reference}?q=<question>`);
		expect(textOf(metadata)).not.toContain(assets);
		const answer = await tool.execute("retained-question", { path: `${reference}?q=What is visible?` });
		expect(textOf(answer)).toBe("Retained pixels inspected");
		const request = stub.calls[0]?.[1] as { messages: Array<{ content: Array<{ type: string }> }> };
		expect(request.messages[0]?.content[0]?.type).toBe("image");
		await expect(
			tool.execute("text-question", { path: "artifact://0/index.md?q=What is visible?" }),
		).rejects.toThrow();
		expect(textOf(await tool.execute("root-query", { path: "artifact://0?q=unchanged" }))).toContain("Retained page");
	});

	it("keeps archive image question hints usable after temporary extraction is removed", async () => {
		const archivePath = path.join(testDir, "retained-images.zip");
		await writeArchive(archivePath, "zip", [["screen.png", Buffer.from(TINY_PNG_BASE64, "base64")]]);
		const stub = createCompleteSimpleSuccessStub("Archived pixels inspected");
		const tool = new ReadTool(
			createSession(testDir, visionModel, "test-key", Settings.isolated(), { activeModel: textOnlyModel }),
			stub.fn,
		);
		const reference = `${archivePath}:screen.png`;
		const metadata = await tool.execute("archive-hint", { path: reference });
		expect(textOf(metadata)).toContain(`${reference}?q=<question>`);
		expect(textOf(metadata)).not.toContain("omp-archive-read-");
		const answer = await tool.execute("archive-question", { path: `${reference}?q=What is visible?` });
		expect(textOf(answer)).toBe("Archived pixels inspected");
	});

	it("composes retained archive members with selectors and image questions without escaping the bundle", async () => {
		const artifacts = path.join(testDir, "archive-artifacts");
		const assets = path.join(artifacts, "1.browser-view.assets");
		fs.mkdirSync(assets, { recursive: true });
		fs.writeFileSync(path.join(artifacts, "1.browser-view.log"), "Saved archive");
		await writeArchive(path.join(assets, "saved.zip"), "zip", [
			["notes.txt", "alpha\nbeta\ngamma"],
			["screen.png", Buffer.from(TINY_PNG_BASE64, "base64")],
			["literal.txt", "inside archive"],
			["notes:2", "literal archive member"],
		]);
		fs.writeFileSync(path.join(assets, "saved.zip:literal.txt"), "literal bundle member");
		fs.writeFileSync(
			path.join(assets, "page.mhtml"),
			[
				"MIME-Version: 1.0",
				'Content-Type: multipart/related; boundary="snapshot"',
				"",
				"--snapshot",
				"Content-Type: text/html; charset=utf-8",
				"Content-Location: https://example.com/",
				"",
				"<html><body>Saved HTML</body></html>",
				"--snapshot--",
				"",
			].join("\r\n"),
		);
		const stub = createCompleteSimpleSuccessStub("Saved archive pixels inspected");
		const session = createSession(testDir, visionModel, "test-key", Settings.isolated(), {
			activeModel: textOnlyModel,
		});
		session.localProtocolOptions = { getArtifactsDir: () => artifacts };
		const tool = new ReadTool(session, stub.fn);
		const textReference = "artifact://1/saved.zip:notes.txt";
		const selected = await tool.execute("saved-range", { path: `${textReference}:raw:2-2` });
		expect(textOf(selected)).toBe("beta");
		expect(selected.details?.meta?.source).toEqual({ type: "internal", value: textReference });
		expect(textOf(await tool.execute("saved-mhtml", { path: "artifact://1/page.mhtml:index.html:raw" })).trim()).toBe(
			"<html><body>Saved HTML</body></html>",
		);
		expect(textOf(await tool.execute("saved-literal", { path: "artifact://1/saved.zip:literal.txt:raw" }))).toBe(
			"literal bundle member",
		);
		expect(
			textOf(await tool.execute("saved-encoded-literal", { path: "artifact://1/saved.zip%3Aliteral.txt:raw" })),
		).toBe("literal bundle member");
		expect(
			textOf(await tool.execute("saved-encoded-archive-member", { path: "artifact://1/saved.zip:notes%3A2:raw" })),
		).toBe("literal archive member");
		const imageReference = "artifact://1/saved.zip:screen.png";
		expect(textOf(await tool.execute("saved-image-hint", { path: imageReference }))).toContain(
			`${imageReference}?q=<question>`,
		);
		expect(textOf(await tool.execute("saved-image-question", { path: `${imageReference}?q=What is visible?` }))).toBe(
			"Saved archive pixels inspected",
		);
		await expect(
			tool.execute("saved-traversal", { path: "artifact://1/%2e%2e/saved.zip:notes.txt" }),
		).rejects.toThrow();
		await writeArchive(path.join(artifacts, "external.zip"), "zip", [["secret.txt", "outside bundle"]]);
		fs.symlinkSync(path.join(artifacts, "external.zip"), path.join(assets, "external.zip"));
		await expect(tool.execute("saved-escape", { path: "artifact://1/external.zip:secret.txt" })).rejects.toThrow();
	});

	it("answers questions about attachment URLs", async () => {
		const image: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
		const stub = createCompleteSimpleSuccessStub("Attached image");
		const session = createSession(testDir, visionModel, "test-key", Settings.isolated(), {
			imageAttachments: [{ label: "Image #1", uri: "attachment://1", image, sourcePath: imagePath }],
		});

		const result = await new ReadTool(session, stub.fn).execute("call", {
			path: "attachment://1?q=Describe the attachment",
		});

		expect(result.content).toEqual([{ type: "text", text: "Attached image" }]);
		expect(stub.calls).toHaveLength(1);
	});

	it("rasterizes selected SVGs before asking the vision model", async () => {
		const svgPath = path.join(testDir, "diagram.svg");
		fs.writeFileSync(svgPath, TINY_SVG);
		const stub = createCompleteSimpleSuccessStub("Red rectangle");

		const result = await new ReadTool(createSession(testDir, visionModel), stub.fn).execute("call", {
			path: `${svgPath}:img?q=Describe the diagram`,
		});

		expect(result.content).toEqual([{ type: "text", text: "Red rectangle" }]);
		const request = stub.calls[0]?.[1] as { messages?: Array<{ content?: unknown }> } | undefined;
		const content = request?.messages?.[0]?.content;
		const parts = (Array.isArray(content) ? content : []) as Array<{ type: string; mimeType?: string }>;
		expect(parts[0]?.mimeType).toBe("image/png");
	});

	it("forwards configured thinking effort", async () => {
		const settings = Settings.isolated();
		settings.setModelRole("vision", `${reasoningVisionModel.provider}/${reasoningVisionModel.id}:high`);
		const stub = createCompleteSimpleSuccessStub("Red");
		const session = createSession(testDir, reasoningVisionModel, "test-key", settings, {
			configureVisionRole: false,
			availableModels: [reasoningVisionModel],
		});

		await new ReadTool(session, stub.fn).execute("call", { path: `${imagePath}?q=What color?` });

		const options = stub.calls[0]?.[2] as { reasoning?: string } | undefined;
		expect(options?.reasoning).toBe("high");
	});

	it("maps a stalled vision request to the image question timeout", async () => {
		const stub = createCompleteSimpleHangingStub();
		const settings = Settings.isolated({ "images.questionTimeoutMs": 50 });
		const tool = new ReadTool(createSession(testDir, visionModel, "test-key", settings), stub.fn);
		const timeoutController = new AbortController();
		const nativeTimeout = AbortSignal.timeout;
		let sawConfiguredTimeout = false;
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(timeoutMs => {
			if (timeoutMs !== 50) return nativeTimeout(timeoutMs);
			sawConfiguredTimeout = true;
			queueMicrotask(() => timeoutController.abort());
			return timeoutController.signal;
		});

		try {
			await expect(tool.execute("call", { path: `${imagePath}?q=Anything?` })).rejects.toThrow(
				/Image question timed out/,
			);
		} finally {
			timeoutSpy.mockRestore();
		}
		expect(sawConfiguredTimeout).toBe(true);
		expect(stub.calls).toHaveLength(1);
	});

	it("blocks delegated image questions when image submission is disabled", async () => {
		const stub = createCompleteSimpleForbiddenStub();
		const settings = Settings.isolated({ "images.blockImages": true });
		const tool = new ReadTool(createSession(testDir, visionModel, "test-key", settings), stub.fn);

		await expect(tool.execute("call", { path: `${imagePath}?q=What is visible?` })).rejects.toThrow(
			/Image submission is disabled/,
		);
		expect(stub.calls).toHaveLength(0);
	});

	it("rejects a registry containing only text-only models", async () => {
		const stub = createCompleteSimpleForbiddenStub();
		const tool = new ReadTool(createSession(testDir, textOnlyModel), stub.fn);

		await expect(tool.execute("call", { path: `${imagePath}?q=What is visible?` })).rejects.toThrow(
			/does not support image input/,
		);
		expect(stub.calls).toHaveLength(0);
	});

	it("returns metadata and a question hint without pixels for text-only active models", async () => {
		const session = createSession(testDir, visionModel, "test-key", Settings.isolated(), {
			activeModel: textOnlyModel,
			availableModels: [textOnlyModel, visionModel],
		});
		const result = await new ReadTool(session).execute("call", { path: imagePath });

		expect(textOf(result)).toContain("Dimensions:");
		expect(textOf(result)).toContain("screen.png?q=<question>");
		expect(result.content.some(entry => entry.type === "image")).toBe(false);
	});
});

import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import { resolveArtifactFile } from "../src/internal-urls/artifact-protocol";
import { parseInternalUrl } from "../src/internal-urls/parse";
import {
	ArtifactManager,
	allocateArtifactBundle,
	publishArtifactBundle,
	discardArtifactBundle,
} from "../src/session/artifacts";
import type { ToolSession } from "../src/sdk";
import { ReadTool } from "../src/tools/read";
import { WriteTool } from "../src/tools/write";
import { resolveBrowserView } from "../src/tools/browser/view";
import type { BrowserViewManifest } from "../src/tools/browser/view-types";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";

const directories: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(directories.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});
async function fixture() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bundle-test-"));
	directories.push(dir);
	const manager = new ArtifactManager(dir);
	const bundle = await allocateArtifactBundle(await manager.allocatePath("browser-view"));
	await fs.writeFile(path.join(bundle.stagingPath, "index.md"), "first\nsecond\nthird\n");
	const localProtocolOptions = { getArtifactsDir: () => dir };
	const settings = Settings.isolated();
	const context = { cwd: dir, settings, localProtocolOptions };
	return { dir, manager, bundle, context };
}

describe("durable artifact bundles", () => {
	it("never registers retained conflict markers as writable conflict targets", async () => {
		const { dir, bundle, context } = await fixture();
		const original = "<<<<<<< ours\noriginal ours\n=======\noriginal theirs\n>>>>>>> theirs\n";
		await fs.writeFile(path.join(bundle.stagingPath, "conflicted.txt"), original);
		await publishArtifactBundle(bundle, "index.md");
		const session: ToolSession = {
			...context,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => dir,
		};
		const read = new ReadTool(session);
		const source = `artifact://${bundle.id}/conflicted.txt`;
		await expect(read.execute("retained-conflicts", { path: `${source}:conflicts` })).rejects.toThrow(/immutable/);
		await read.execute("retained-text", { path: source });
		await expect(
			new WriteTool(session).execute("resolve", { path: "conflict://*", content: "@ours" }),
		).rejects.toThrow(/nothing to resolve/);
		expect(await fs.readFile(path.join(bundle.assetsPath, "conflicted.txt"), "utf8")).toBe(original);
	});

	it("publishes the primary only after assets and selects it instead of directories", async () => {
		const { bundle, manager, context } = await fixture();
		expect(await manager.getPath(bundle.id)).toBeNull();
		await expect(resolveArtifactFile(parseInternalUrl(`artifact://${bundle.id}`), context)).rejects.toThrow();
		await publishArtifactBundle(bundle, "index.md");
		expect(await manager.getPath(bundle.id)).toBe(bundle.path);
		const member = await resolveArtifactFile(parseInternalUrl(`artifact://${bundle.id}/index.md`), context);
		expect(await fs.readFile(member.path, "utf8")).toBe(await fs.readFile(bundle.path, "utf8"));
		expect(member.size).toBe(Buffer.byteLength("first\nsecond\nthird\n"));
	});

	it("does not publish a root if assets cannot publish", async () => {
		const { bundle, manager } = await fixture();
		await fs.mkdir(bundle.assetsPath);
		await fs.writeFile(path.join(bundle.assetsPath, "occupied"), "existing");
		await expect(publishArtifactBundle(bundle, "index.md")).rejects.toThrow();
		expect(await manager.exists(bundle.id)).toBe(false);
		await discardArtifactBundle(bundle);
		expect(await fs.readFile(path.join(bundle.assetsPath, "occupied"), "utf8")).toBe("existing");
	});

	it("reserves staged and orphan asset IDs across resume without exposing false roots", async () => {
		const { dir, bundle } = await fixture();
		const resumed = new ArtifactManager(dir);
		const next = await resumed.allocatePath("read");
		expect(Number(next.id)).toBeGreaterThan(Number(bundle.id));
		await fs.rename(bundle.stagingPath, bundle.assetsPath);
		const restarted = new ArtifactManager(dir);
		expect(Number((await restarted.allocatePath("read")).id)).toBeGreaterThan(Number(bundle.id));
		expect(await restarted.getPath(bundle.id)).toBeNull();
	});

	it("denies cancellation between asset publication and root commit", async () => {
		const { bundle, manager } = await fixture();
		const controller = new AbortController();
		const rename = fs.rename.bind(fs);
		vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			controller.abort();
		});
		await expect(publishArtifactBundle(bundle, "index.md", controller.signal)).rejects.toThrow();
		expect(await manager.getPath(bundle.id)).toBeNull();
		expect(await fs.readFile(path.join(bundle.assetsPath, "index.md"), "utf8")).toBe("first\nsecond\nthird\n");
	});

	it("does not commit after a deadline expires during asset publication", async () => {
		const { bundle, manager } = await fixture();
		await publishArtifactBundle(bundle, "index.md");
		const next = await allocateArtifactBundle(await manager.allocatePath("browser-view"));
		await fs.writeFile(path.join(next.stagingPath, "index.md"), "later view");
		let now = Date.now();
		const deadline = now + 100;
		const signal = new AbortController().signal;
		const rename = fs.rename.bind(fs);
		vi.spyOn(Date, "now").mockImplementation(() => now);
		vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			now = deadline;
		});
		await expect(publishArtifactBundle(next, "index.md", signal, deadline)).rejects.toThrow("deadline");
		expect(signal.aborted).toBe(false);
		expect(await manager.getPath(next.id)).toBeNull();
		expect(await fs.readFile(bundle.path, "utf8")).toBe("first\nsecond\nthird\n");
	});

	it("rejects decoded traversal and symlinks escaping the asset tree", async () => {
		const { dir, bundle, context } = await fixture();
		await fs.writeFile(path.join(dir, "secret"), "outside");
		await fs.symlink(dir, path.join(bundle.stagingPath, "outside"));
		await publishArtifactBundle(bundle, "index.md");
		for (const member of ["../secret", "%2e%2e/secret", "outside/secret", "..%5csecret"]) {
			await expect(
				resolveArtifactFile(parseInternalUrl(`artifact://${bundle.id}/${member}`), context),
			).rejects.toThrow();
		}
	});

	it("rejects changed source bytes when resolving a published view for evidence", async () => {
		const { dir, bundle, context } = await fixture();
		const source = Buffer.from("original");
		await fs.writeFile(path.join(bundle.stagingPath, "original.body"), source);
		const markdown = await fs.readFile(path.join(bundle.stagingPath, "index.md"));
		const manifest: BrowserViewManifest = {
			version: 1,
			url: "https://example.com/report",
			title: "Report",
			capturedAt: "2026-09-12T12:00:00Z",
			files: [
				{
					path: "index.md",
					role: "markdown",
					contentType: "text/markdown",
					bytes: markdown.length,
					sha256: new Bun.CryptoHasher("sha256").update(markdown).digest("hex"),
				},
				{
					path: "original.body",
					role: "response",
					contentType: "text/html",
					bytes: source.length,
					sha256: new Bun.CryptoHasher("sha256").update(source).digest("hex"),
				},
			],
			warnings: [],
		};
		await fs.writeFile(path.join(bundle.stagingPath, "view.json"), JSON.stringify(manifest));
		await publishArtifactBundle(bundle, "index.md");
		const session: ToolSession = {
			...context,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => dir,
		};
		const reference = `artifact://${bundle.id}`;
		const resolved = await resolveBrowserView(session, reference);
		const original = resolved.files.find(file => file.role === "response")!;
		expect(await fs.readFile(original.absolutePath)).toEqual(source);
		await fs.writeFile(original.absolutePath, "tampered");
		await expect(resolveBrowserView(session, reference)).rejects.toThrow("digest mismatch");
	});

	it("reads retained member images and selected text through native read", async () => {
		const { dir, bundle, context } = await fixture();
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			"base64",
		);
		await fs.writeFile(path.join(bundle.stagingPath, "screenshot.png"), png);
		await publishArtifactBundle(bundle, "index.md");
		const session: ToolSession = {
			...context,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => dir,
		};
		const read = new ReadTool(session);
		const image = await read.execute("image", { path: `artifact://${bundle.id}/screenshot.png` });
		const retainedImage = image.content.find(content => content.type === "image");
		expect(retainedImage).toBeDefined();
		if (!retainedImage) throw new Error("Retained image did not produce an image block");
		const retainedMetadata = parseImageMetadata(Buffer.from(retainedImage.data, "base64"));
		if (!retainedMetadata) throw new Error("Retained image metadata could not be decoded");
		expect(retainedMetadata).toMatchObject({ mimeType: retainedImage.mimeType });
		expect(retainedMetadata.width).toBe(retainedMetadata.height);
		const text = await read.execute("text", { path: `artifact://${bundle.id}/index.md:raw:2-2` });
		expect(
			text.content
				.filter(content => content.type === "text")
				.map(content => content.text)
				.join("\n")
				.trim(),
		).toBe("second");
		const archivePath = path.join(dir, "saved.zip");
		await writeArchive(archivePath, "zip", [
			["image.png", png],
			["notes.txt", "alpha\nbeta\ngamma"],
		]);
		const archivedImage = await read.execute("archive-image", { path: `${archivePath}:image.png` });
		const archivedImageContent = archivedImage.content.find(content => content.type === "image");
		expect(archivedImageContent).toBeDefined();
		if (!archivedImageContent) throw new Error("Archived image did not produce an image block");
		const archivedMetadata = parseImageMetadata(Buffer.from(archivedImageContent.data, "base64"));
		if (!archivedMetadata) throw new Error("Archived image metadata could not be decoded");
		expect(archivedMetadata).toMatchObject({ mimeType: archivedImageContent.mimeType });
		expect(archivedMetadata.width).toBe(archivedMetadata.height);
		expect(archivedImage.details?.resolvedPath).toBe(`${archivePath}:image.png`);
		expect(archivedImage.details?.meta?.source).toEqual({ type: "path", value: `${archivePath}:image.png` });
		const archivedText = await read.execute("archive-text", { path: `${archivePath}:notes.txt:raw:2-2` });
		expect(
			archivedText.content
				.filter(content => content.type === "text")
				.map(content => content.text)
				.join("\n")
				.trim(),
		).toBe("beta");
	});
});

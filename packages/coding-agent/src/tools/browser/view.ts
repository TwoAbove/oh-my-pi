import { constants } from "node:fs";
import { open } from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { resolveArtifactFile } from "../../internal-urls/artifact-protocol";
import { parseInternalUrl } from "../../internal-urls/parse";
import type { ToolSession } from "../../sdk";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { throwIfAborted } from "../tool-errors";
import type { BrowserViewManifest, ResolvedBrowserView } from "./view-types";

const fileSchema = type({
	path: "string",
	role: "'response' | 'snapshot' | 'rendered' | 'markdown' | 'text' | 'screenshot' | 'resource'",
	contentType: "string",
	bytes: "number.integer >= 0",
	sha256: "string",
	"sourceUrl?": "string",
});

const manifestSchema = type({
	version: "1",
	url: "string",
	title: "string",
	capturedAt: "string",
	"original?": {
		url: "string",
		status: "number.integer",
		contentType: "string",
		capturedAt: "string",
		path: "string",
	},
	files: fileSchema.array(),
	warnings: "string[]",
});

/** Resolve only published browser bundles, independently of the originating tab. */
export async function resolveBrowserView(
	session: ToolSession,
	reference: string,
	signal?: AbortSignal,
): Promise<ResolvedBrowserView> {
	throwIfAborted(signal);
	const url = parseInternalUrl(reference);
	if (url.protocol !== "artifact:" || !/^\d+$/.test(url.rawHost) || url.search || url.hash) {
		throw new ToolError("A saved browser view must be an artifact:// reference.");
	}
	const artifact = `artifact://${url.rawHost}`;
	const context = {
		cwd: session.cwd,
		signal,
		localProtocolOptions: session.localProtocolOptions ?? {
			getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
			getSessionId: () => session.getSessionId?.() ?? null,
		},
	};
	const selected = await resolveArtifactFile(url, context);
	const root =
		url.rawPathname && url.rawPathname !== "/"
			? await resolveArtifactFile(parseInternalUrl(artifact), context)
			: selected;
	if (path.basename(root.path) !== `${url.rawHost}.browser-view.log`) {
		throw new ToolError("The artifact is not a retained browser view.");
	}
	const descriptor = await resolveArtifactFile(parseInternalUrl(`${artifact}/view.json`), context);
	const descriptorFile = await open(descriptor.path, constants.O_RDONLY | constants.O_NOFOLLOW);
	let raw: unknown;
	try {
		raw = JSON.parse(await descriptorFile.readFile("utf8"));
	} finally {
		await descriptorFile.close();
	}
	const parsed = manifestSchema(raw);
	if (parsed instanceof type.errors) throw new ToolError(`Invalid browser view manifest: ${parsed.summary}`);
	const manifest: BrowserViewManifest = parsed;
	if (!Number.isFinite(Date.parse(manifest.capturedAt))) throw new ToolError("Invalid browser view capture time.");
	const names = new Set<string>();
	const files: ResolvedBrowserView["files"] = [];
	for (const member of manifest.files) {
		throwIfAborted(signal);
		if (!member.path || names.has(member.path) || !/^[a-f0-9]{64}$/.test(member.sha256)) {
			throw new ToolError("Invalid or duplicate browser view member.");
		}
		names.add(member.path);
		const memberUrl = `${artifact}/${member.path.split("/").map(encodeURIComponent).join("/")}`;
		const resolved = await resolveArtifactFile(parseInternalUrl(memberUrl), context);
		const file = await open(resolved.path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size !== member.bytes) {
				throw new ToolError(`Retained browser member changed: ${member.path}`);
			}
			const hash = new Bun.CryptoHasher("sha256");
			for await (const chunk of file.createReadStream({ autoClose: false })) {
				throwIfAborted(signal);
				hash.update(chunk);
			}
			if (hash.digest("hex") !== member.sha256) {
				throw new ToolError(`Retained browser member digest mismatch: ${member.path}`);
			}
		} finally {
			await file.close();
		}
		files.push({ ...member, absolutePath: resolved.path });
	}
	const original = manifest.original;
	if (original && !files.some(file => file.path === original.path && file.role === "response")) {
		throw new ToolError("Retained browser view is missing its original response.");
	}
	const primary = files.find(file => file.path === "index.md");
	if (!primary) throw new ToolError("Retained browser view is missing its readable index.");
	const content = await Bun.file(root.path).text();
	if (new Bun.CryptoHasher("sha256").update(content).digest("hex") !== primary.sha256) {
		throw new ToolError("Retained browser view index does not match its published artifact.");
	}
	return {
		reference: {
			artifact,
			url: manifest.url,
			capturedAt: manifest.capturedAt,
			characters: content.length,
			bytes: root.size,
		},
		manifest,
		files,
	};
}

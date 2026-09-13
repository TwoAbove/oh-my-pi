/**
 * Session-scoped artifact storage for truncated tool outputs.
 *
 * Artifacts are stored in a directory alongside the session file,
 * accessible via artifact:// URLs.
 */
import { linkSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { replaceFileAtomically } from "../utils/atomic-file";

/**
 * Sanitize a tool name for safe use as the middle segment of the artifact
 * filename (`${id}.${toolType}.log`). Built-in tool names are fixed, but MCP,
 * extension, and RPC-host tool names are arbitrary and may contain path
 * separators (`/`, `\`) or traversal sequences (`..`) that would otherwise let
 * a spilled artifact escape the artifacts directory. Collapse everything
 * outside `[A-Za-z0-9_-]` to `_`, and cap the length so an arbitrarily long
 * name cannot overflow the filesystem's filename limit (ENAMETOOLONG). Fall
 * back to `tool` when nothing survives.
 */
function sanitizeToolType(toolType: string): string {
	const sanitized = toolType
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.slice(0, 64)
		.replace(/^_+|_+$/g, "");
	return sanitized.length > 0 ? sanitized : "tool";
}

/**
 * Persist an artifact only when the filesystem confirms the complete payload is
 * readable, then swap it into place atomically.
 *
 * Content is staged to a temporary sibling and verified (byte count, on-disk
 * size, readability) before an atomic `rename` publishes it. `agent://<id>`
 * discovers `${id}.md` by scanning the artifacts directory rather than reading
 * `result.outputPath`, so a direct in-place write that fell short would leave a
 * truncated file resolvable as incomplete output and a failed follow-up write
 * would destroy the prior valid artifact. Staging keeps both hazards out: on
 * any failure the temp file is removed and the existing artifact at `path` is
 * untouched.
 *
 * Returns the verified UTF-8 byte count.
 */
export async function writeArtifact(path: string, content: string): Promise<number> {
	const expectedBytes = Buffer.byteLength(content);
	const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
	try {
		const writtenBytes = await Bun.write(tempPath, content);
		if (writtenBytes !== expectedBytes) {
			throw new Error(`Artifact write incomplete: wrote ${writtenBytes} of ${expectedBytes} bytes`);
		}
		const file = Bun.file(tempPath);
		if (file.size !== expectedBytes) {
			throw new Error(`Artifact size mismatch: found ${file.size} of ${expectedBytes} bytes`);
		}
		await file.slice(0, Math.min(expectedBytes, 1)).arrayBuffer();
		await replaceFileAtomically(tempPath, path);
	} catch (error) {
		await fs.rm(tempPath, { force: true });
		throw error;
	}
	return expectedBytes;
}

export interface ArtifactBundleAllocation {
	id: string;
	path: string;
	assetsPath: string;
	stagingPath: string;
}

/** Reserve the ID on disk before writing any bundle members. */
export async function allocateArtifactBundle(allocation: {
	id: string;
	path: string;
}): Promise<ArtifactBundleAllocation> {
	const assetsPath = allocation.path.replace(/\.log$/, ".assets");
	const stagingPath = `${allocation.path}.stage-${crypto.randomUUID()}`;
	await fs.mkdir(stagingPath);
	return { ...allocation, assetsPath, stagingPath };
}

/** Resolve a member without permitting lexical traversal or filesystem escape. */
export async function resolveArtifactMember(root: string, member: string): Promise<string> {
	const segments = member.split("/");
	if (!member || segments.some(segment => !segment || segment === "." || segment === "..") || /[\\\0]/.test(member)) {
		throw new Error("Invalid artifact member path");
	}
	const realRoot = await fs.realpath(root);
	const target = await fs.realpath(path.join(root, ...segments));
	if (!target.startsWith(`${realRoot}${path.sep}`) || !(await fs.stat(target)).isFile()) {
		throw new Error("Artifact member escapes its bundle or is not a file");
	}
	return target;
}

function assertPublicationActive(signal?: AbortSignal, deadlineAt?: number): void {
	signal?.throwIfAborted();
	if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
		throw new DOMException("Artifact publication deadline exceeded", "TimeoutError");
	}
}

/** Publish assets before atomically committing a new, non-overwriting primary hardlink. */
export async function publishArtifactBundle(
	bundle: ArtifactBundleAllocation,
	primaryMember: string,
	signal?: AbortSignal,
	deadlineAt?: number,
): Promise<void> {
	assertPublicationActive(signal, deadlineAt);
	const primary = await resolveArtifactMember(bundle.stagingPath, primaryMember);
	const relativePrimary = path.relative(await fs.realpath(bundle.stagingPath), primary);
	assertPublicationActive(signal, deadlineAt);
	await fs.rename(bundle.stagingPath, bundle.assetsPath);
	// No asynchronous gap between cancellation check and visibility commit.
	assertPublicationActive(signal, deadlineAt);
	linkSync(path.join(bundle.assetsPath, relativePrimary), bundle.path);
}

/** Discard unpublished staging; published assets remain durable and reserve their ID. */
export async function discardArtifactBundle(bundle: ArtifactBundleAllocation): Promise<void> {
	await fs.rm(bundle.stagingPath, { recursive: true, force: true });
}

/**
 * Manages artifact storage for a session.
 *
 * Artifacts are stored with sequential IDs in the session's artifact directory.
 * The directory is created lazily on first write.
 *
 * Subagents do not own their own `ArtifactManager`. The parent's instance is
 * adopted via `SessionManager.adoptArtifactManager`, so the whole parent +
 * subagent tree shares one ID space and one directory.
 */
export class ArtifactManager {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#initPromise: Promise<void> | null = null;

	/**
	 * @param dir Directory that will hold artifact files. Created lazily on first save.
	 */
	constructor(dir: string) {
		this.#dir = dir;
	}

	/**
	 * Artifact directory path.
	 * Directory may not exist until first artifact is saved.
	 */
	get dir(): string {
		return this.#dir;
	}

	async #ensureDir(): Promise<void> {
		if (!this.#dirCreated) {
			await fs.mkdir(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
		// Memoize the first-use scan so it runs exactly once. Concurrent callers
		// share the in-flight promise instead of each re-seeding #nextId across
		// the readdir yield in #scanExistingIds (which would hand duplicate ids).
		this.#initPromise ??= this.#scanExistingIds();
		await this.#initPromise;
	}

	/**
	 * Scan existing artifact files to find the next available ID.
	 * This ensures we don't overwrite artifacts when resuming a session.
	 */
	async #scanExistingIds(): Promise<void> {
		const files = await this.listFiles();
		let maxId = -1;
		for (const file of files) {
			// Files are named: {id}.{toolType}.log
			const match = file.match(/^(\d+)\..*(?:\.log(?:$|\.stage-|\.tmp-)|\.assets$)/);
			if (match) {
				const id = parseInt(match[1], 10);
				if (id > maxId) maxId = id;
			}
		}
		this.#nextId = maxId + 1;
	}

	/**
	 * Atomically allocate next artifact ID.
	 * IDs are sequential within the session.
	 */
	allocateId(): number {
		return this.#nextId++;
	}

	/**
	 * Allocate a new artifact path and ID without writing content.
	 *
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 */
	async allocatePath(toolType: string): Promise<{ id: string; path: string }> {
		await this.#ensureDir();
		const id = String(this.allocateId());
		const filename = `${id}.${sanitizeToolType(toolType)}.log`;
		return { id, path: path.join(this.#dir, filename) };
	}

	/**
	 * Save content as an artifact and return the artifact ID.
	 *
	 * @param content Full content to save
	 * @param toolType Tool name for file extension (e.g., "bash", "read")
	 * @returns Artifact ID (numeric string)
	 */
	async save(content: string, toolType: string): Promise<string> {
		const { id, path } = await this.allocatePath(toolType);
		await writeArtifact(path, content);
		return id;
	}

	/**
	 * Check if an artifact exists.
	 * @param id Artifact ID (numeric string)
	 */
	async exists(id: string): Promise<boolean> {
		return (await this.getPath(id)) !== null;
	}

	/**
	 * List all artifact files in the directory.
	 * Returns empty array if directory doesn't exist.
	 */
	async listFiles(): Promise<string[]> {
		try {
			return await fs.readdir(this.#dir);
		} catch {
			return [];
		}
	}

	/**
	 * Get the full path to an artifact file.
	 * Returns null if artifact doesn't exist.
	 *
	 * @param id Artifact ID (numeric string)
	 */
	async getPath(id: string): Promise<string | null> {
		const files = await this.listFiles();
		for (const file of files) {
			if (!file.startsWith(`${id}.`) || !file.endsWith(".log")) continue;
			const candidate = path.join(this.#dir, file);
			if ((await fs.lstat(candidate)).isFile()) return candidate;
		}
		return null;
	}
}

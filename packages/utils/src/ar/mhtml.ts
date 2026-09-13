import sniffHtmlEncoding from "html-encoding-sniffer";
import { ArchiveError } from "./error";
import {
	assertArchiveMemberSize,
	assertEntryCount,
	assertIndexSize,
	assertInMemorySize,
	DEFAULT_ARCHIVE_LIMITS,
	type ArchiveLimits,
} from "./limits";
import { assertArchivePathString, normalizeArchiveEntryPath } from "./paths";
import { readAllBytes } from "./source";
import type { FormatReader, MemberSource } from "./types";

export interface MhtmlPart {
	path: string;
	contentType: string;
	charset?: string;
	location?: string;
	contentId?: string;
	bytes: Uint8Array;
}

export interface MhtmlDocument {
	parts: MhtmlPart[];
	mainDocumentPath: string;
}

function invalid(reason: string): never {
	throw new ArchiveError(`Invalid MHTML: ${reason}`);
}

/** A line scanner over the original bytes; payloads never pass through a string decoder. */
function lineAt(bytes: Uint8Array, offset: number, end: number): { end: number; next: number } {
	let stop = offset;
	while (stop < end && bytes[stop] !== 10) stop++;
	return { end: stop > offset && bytes[stop - 1] === 13 ? stop - 1 : stop, next: stop < end ? stop + 1 : end };
}

function parameterized(value: string): { value: string; parameters: Map<string, string> } {
	let offset = value.indexOf(";");
	const primary = (offset < 0 ? value : value.slice(0, offset)).trim().toLowerCase();
	const parameters = new Map<string, string>();
	while (offset >= 0 && offset < value.length) {
		offset++;
		while (/\s/.test(value[offset] ?? "") && offset < value.length) offset++;
		if (offset === value.length) break;
		const match = /^[!#$%&'*+.^_`|~\w-]+/.exec(value.slice(offset));
		if (!match) invalid("malformed MIME parameter");
		const name = match[0].toLowerCase();
		offset += match[0].length;
		while (value[offset] === " " || value[offset] === "\t") offset++;
		if (value[offset++] !== "=") invalid("missing MIME parameter value");
		while (value[offset] === " " || value[offset] === "\t") offset++;
		let parameter = "";
		if (value[offset] === '"') {
			offset++;
			let closed = false;
			while (offset < value.length) {
				const char = value[offset++];
				if (char === '"') {
					closed = true;
					break;
				}
				if (char === "\\") {
					if (offset === value.length) invalid("truncated quoted parameter");
					parameter += value[offset++];
				} else parameter += char;
			}
			if (!closed) invalid("unterminated quoted parameter");
		} else {
			const start = offset;
			while (offset < value.length && value[offset] !== ";") offset++;
			parameter = value.slice(start, offset).trim();
		}
		if (!parameter || parameters.has(name)) invalid("empty or duplicate MIME parameter");
		parameters.set(name, parameter);
		while (value[offset] === " " || value[offset] === "\t") offset++;
		if (offset < value.length && value[offset] !== ";") invalid("invalid MIME parameter separator");
	}
	return { value: primary, parameters };
}

function decodeBody(bytes: Uint8Array, encoding: string, limits: ArchiveLimits): Uint8Array {
	if (["", "7bit", "8bit", "binary"].includes(encoding)) {
		assertArchiveMemberSize(bytes.length, "MIME part", limits);
		if (encoding === "7bit" && bytes.some(byte => byte > 127)) invalid("non-ASCII 7bit body");
		return bytes;
	}
	if (encoding === "base64") {
		const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
			.toString("latin1")
			.replace(/[\t\r\n ]/g, "");
		const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
		const alphabet = encoded.slice(0, encoded.length - padding);
		if (encoded.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(alphabet)) invalid("malformed base64 body");
		const size = (encoded.length / 4) * 3 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
		assertArchiveMemberSize(size, "MIME part", limits);
		const decoded = Buffer.from(encoded, "base64");
		if (decoded.toString("base64") !== encoded) invalid("noncanonical base64 padding");
		return decoded;
	}
	if (encoding !== "quoted-printable") invalid(`unsupported transfer encoding ${encoding}`);
	// Count and validate first so the allocation follows the decoded member limit.
	const scan = (output?: Uint8Array): number => {
		let count = 0;
		for (let offset = 0; offset < bytes.length; offset++) {
			let byte = bytes[offset];
			if (byte === 32 || byte === 9) {
				let next = offset + 1;
				while (bytes[next] === 32 || bytes[next] === 9) next++;
				const trailing =
					next === bytes.length || bytes[next] === 10 || (bytes[next] === 13 && bytes[next + 1] === 10);
				if (!trailing) {
					if (output) output.set(bytes.subarray(offset, next), count);
					count += next - offset;
				}
				offset = next - 1;
				continue;
			}
			if (byte > 126 || (byte < 32 && byte !== 13 && byte !== 10)) invalid("invalid quoted-printable literal");
			if (byte === 61) {
				let next = offset + 1;
				while (bytes[next] === 32 || bytes[next] === 9) next++;
				if (bytes[next] === 13 && bytes[next + 1] === 10) {
					offset = next + 1;
					continue;
				}
				if (bytes[next] === 10) {
					offset = next;
					continue;
				}
				const hex = String.fromCharCode(bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0);
				if (!/^[\da-f]{2}$/i.test(hex)) invalid("malformed quoted-printable body");
				byte = Number.parseInt(hex, 16);
				offset += 2;
			}
			if (output) output[count] = byte;
			count++;
		}
		return count;
	};
	const size = scan();
	assertArchiveMemberSize(size, "MIME part", limits);
	const decoded = new Uint8Array(size);
	scan(decoded);
	return decoded;
}

/** Decode every MIME leaf, selecting the related root rather than a later iframe. */
export function parseMhtml(bytes: Uint8Array, overrides: Partial<ArchiveLimits> = {}): MhtmlDocument {
	const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...overrides };
	assertInMemorySize(bytes.length, limits);
	const parts: MhtmlPart[] = [];
	let metadataSize = 0;
	let outputSize = 0;
	const parse = (start: number, end: number, depth: number): { root: MhtmlPart; id?: string; location?: string } => {
		if (depth > 64) invalid("multipart nesting exceeds 64 levels");
		const headers = new Map<string, string>();
		let offset = start;
		let name: string | undefined;
		let separated = false;
		while (offset < end) {
			const line = lineAt(bytes, offset, end);
			metadataSize += line.next - offset;
			assertIndexSize(metadataSize, limits, "MIME headers and framing");
			const text = Buffer.from(bytes.buffer, bytes.byteOffset + offset, line.end - offset).toString("latin1");
			offset = line.next;
			if (!text) {
				separated = true;
				break;
			}
			if (/[^\t\x20-\x7e\x80-\xff]/.test(text)) invalid("control character in MIME header");
			if (/^[ \t]/.test(text)) {
				if (!name) invalid("folded header without preceding field");
				headers.set(name, `${headers.get(name)} ${text.trim()}`);
				continue;
			}
			const field = /^([!#$%&'*+.^_`|~\w-]+):[ \t]*(.*)$/.exec(text);
			if (!field) invalid("malformed MIME header");
			name = field[1].toLowerCase();
			if (headers.has(name)) invalid("duplicate MIME header");
			headers.set(name, field[2].trim());
		}
		if (!separated) invalid("truncated MIME headers");
		const type = parameterized(headers.get("content-type") ?? "text/plain");
		if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type.value)) invalid("invalid content type");
		const id = headers.get("content-id");
		const location = headers.get("content-location");
		const encoding = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
		if (type.value.startsWith("multipart/")) {
			if (!["", "7bit", "8bit", "binary"].includes(encoding)) invalid("encoded multipart container");
			const boundary = type.parameters.get("boundary");
			if (!boundary || boundary.length > 70 || !/^[\x20-\x7e]+$/.test(boundary) || boundary.endsWith(" "))
				invalid("invalid multipart boundary");
			const marker = Buffer.from(`--${boundary}`, "ascii");
			const children: { root: MhtmlPart; id?: string; location?: string }[] = [];
			let childStart: number | undefined;
			let closed = false;
			while (offset < end) {
				const lineStart = offset;
				const line = lineAt(bytes, offset, end);
				offset = line.next;
				if (line.end - lineStart < marker.length) continue;
				let matches = true;
				for (let i = 0; i < marker.length; i++)
					if (bytes[lineStart + i] !== marker[i]) {
						matches = false;
						break;
					}
				if (!matches) continue;
				let suffix = lineStart + marker.length;
				const closing = bytes[suffix] === 45 && bytes[suffix + 1] === 45;
				if (closing) suffix += 2;
				while (suffix < line.end && (bytes[suffix] === 32 || bytes[suffix] === 9)) suffix++;
				if (suffix !== line.end) continue;
				metadataSize += line.next - lineStart;
				assertIndexSize(metadataSize, limits, "MIME headers and framing");
				if (childStart !== undefined) {
					let childEnd = lineStart;
					if (childEnd > childStart && bytes[childEnd - 1] === 10) {
						childEnd--;
						if (bytes[childEnd - 1] === 13) childEnd--;
					}
					children.push(parse(childStart, childEnd, depth + 1));
				}
				if (closing) {
					closed = true;
					break;
				}
				childStart = offset;
			}
			if (!closed || !children.length) invalid("missing multipart closing boundary or empty multipart");
			const wantedId = type.parameters.get("start");
			const wantedLocation = headers.get("snapshot-content-location") ?? location;
			const selected = wantedId
				? children.find(child => child.id === wantedId)
				: wantedLocation
					? (children.find(child => child.location === wantedLocation || child.root.location === wantedLocation) ??
						children[0])
					: children[0];
			if (!selected) invalid("multipart start does not identify a child");
			return { root: selected.root, id, location };
		}
		assertEntryCount(parts.length + 1, limits);
		const decoded = decodeBody(bytes.subarray(offset, end), encoding, {
			...limits,
			maxMemberSize: Math.min(limits.maxMemberSize, limits.maxInMemorySize - outputSize),
		});
		outputSize += decoded.length;
		assertInMemorySize(outputSize, limits);
		// Chromium can move the document encoding from MIME headers into HTML metadata.
		// The standard sniffer honors BOM, transport charset, then HTML declarations.
		const charset =
			type.value === "text/html"
				? sniffHtmlEncoding(decoded, {
						transportLayerEncodingLabel: type.parameters.get("charset"),
						defaultEncoding: "UTF-8",
					})
				: type.parameters.get("charset");
		const part: MhtmlPart = { path: "", contentType: type.value, charset, location, contentId: id, bytes: decoded };
		parts.push(part);
		return { root: part, id, location };
	};
	const { root } = parse(0, bytes.length, 0);
	if (root.contentType !== "text/html") invalid("root document is not text/html");
	const extensions: Record<string, string> = {
		"text/html": "html",
		"text/css": "css",
		"text/plain": "txt",
		"application/javascript": "js",
		"text/javascript": "js",
		"image/png": "png",
		"image/jpeg": "jpg",
		"image/gif": "gif",
		"image/webp": "webp",
		"image/svg+xml": "svg",
		"image/avif": "avif",
		"font/woff": "woff",
		"font/woff2": "woff2",
	};
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index];
		const path = part === root ? "index.html" : `parts/${index + 1}.${extensions[part.contentType] ?? "bin"}`;
		assertArchivePathString(path, "member path", limits.maxPathBytes);
		part.path = normalizeArchiveEntryPath(path)!;
	}
	return { parts, mainDocumentPath: root.path };
}

class MhtmlMember implements MemberSource {
	constructor(private readonly bytes: Uint8Array) {}
	async read(): Promise<Uint8Array> {
		return this.bytes;
	}
}

export const readMhtml: FormatReader = async (source, options) => {
	assertInMemorySize(source.size, options.limits);
	return parseMhtml(await readAllBytes(source), options.limits).parts.map(part => ({
		path: part.path,
		isDirectory: false,
		size: part.bytes.length,
		storage: { type: "member", source: new MhtmlMember(part.bytes) },
	}));
};

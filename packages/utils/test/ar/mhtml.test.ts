import { describe, expect, test } from "bun:test";
import { TextDecoder } from "node:util";
import {
	ArchiveError,
	archiveFormatFromPath,
	DEFAULT_ARCHIVE_LIMITS,
	formatReaderFor,
	memoryByteSource,
	parseArchivePathCandidates,
	parseMhtml,
} from "../../src/ar";

function leaf(headers: string, body: string | Uint8Array): Buffer {
	return Buffer.concat([Buffer.from(`${headers}\r\n\r\n`), typeof body === "string" ? Buffer.from(body) : body]);
}

function multipart(boundary: string, children: Uint8Array[], extra = ""): Buffer {
	return Buffer.concat([
		Buffer.from(
			`MIME-Version: 1.0\r\nContent-Type: multipart/related;\r\n\tboundary="${boundary}"${extra}\r\n\r\nMIME preamble\r\n`,
		),
		...children.flatMap(child => [Buffer.from(`--${boundary}\r\n`), child, Buffer.from("\r\n")]),
		Buffer.from(`--${boundary}--\r\nMIME epilogue`),
	]);
}

const main = leaf(
	"Content-Type: text/html; charset=UTF-8\r\nContent-ID: <main>\r\nContent-Location: https://example.test/",
	'<html><template shadowrootmode="open"><p>Shadow text</p></template><iframe src="cid:frame"></iframe></html>',
);

describe("MHTML archives", () => {
	test("retains Chromium shadow DOM, iframes and every media byte without selecting the last HTML frame", async () => {
		const image = Buffer.from([0, 255, 128, 13, 10, 45, 45, 98, 111, 117, 110, 100, 97, 114, 121, 88, 13, 10, 7]);
		const archive = multipart("boundary", [
			main,
			leaf(
				"Content-Type: text/html\r\nContent-ID: <frame>\r\nContent-Location: https://example.test/frame",
				"<html>Frame body</html>",
			),
			leaf(
				"Content-Type: image/png\r\nContent-Transfer-Encoding: binary\r\nContent-Location: ../../index.html",
				image,
			),
			leaf(
				"Content-Type: image/png\r\nContent-Transfer-Encoding: base64\r\nContent-Location: ../../index.html",
				` \r\n\t${image.toString("base64")}\r\n `,
			),
		]);
		const original = Buffer.from(archive);
		const document = parseMhtml(archive);
		expect(document.mainDocumentPath).toBe("index.html");
		expect(document.parts.map(part => part.path)).toEqual([
			"index.html",
			"parts/2.html",
			"parts/3.png",
			"parts/4.png",
		]);
		expect(new TextDecoder().decode(document.parts[0].bytes)).toContain('<template shadowrootmode="open">');
		expect(new TextDecoder().decode(document.parts[1].bytes)).toBe("<html>Frame body</html>");
		expect(document.parts[2].bytes).toEqual(image);
		expect(document.parts[3].bytes).toEqual(image);
		expect(archive).toEqual(original);
		const entries = await formatReaderFor("mhtml")(memoryByteSource(archive), { limits: DEFAULT_ARCHIVE_LIMITS });
		const media = entries.find(entry => entry.path === "parts/3.png")!;
		if (media.storage?.type !== "member") throw new Error("Missing media member");
		expect(await media.storage.source.read(media.size, media.path)).toEqual(image);
		expect(archiveFormatFromPath("capture.MHT")).toBe("mhtml");
		expect(parseArchivePathCandidates("capture.mhtml:parts/3.png")).toEqual([
			{ archivePath: "capture.mhtml", subPath: "parts/3.png" },
		]);
	});

	test("decodes quoted-printable octets and preserves UTF-8 and Windows-1252 charset attribution", () => {
		const archive = multipart("qp;quoted", [
			leaf(
				'Content-Type: text/html;\r\n charset="utf-8"\r\nContent-Transfer-Encoding: quoted-printable',
				"<p>caf=C3=A9 =\r\n=E2=82=AC</p>",
			),
			leaf(
				'Content-Type: text/html; charset="windows-1252"\r\nContent-Transfer-Encoding: quoted-printable',
				"<p>=93caf=E9=94 =80</p>",
			),
		]);
		const { parts } = parseMhtml(archive);
		expect(new TextDecoder(parts[0].charset).decode(parts[0].bytes)).toBe("<p>café €</p>");
		expect(new TextDecoder(parts[1].charset).decode(parts[1].bytes)).toBe("<p>“café” €</p>");
		const padded = parseMhtml(
			leaf(
				"Content-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable",
				"one \t\r\ntwo= \t\r\nthree=20",
			),
		);
		expect(new TextDecoder().decode(padded.parts[0].bytes)).toBe("one\r\ntwothree ");
	});

	test("recovers Chromium HTML meta charset when MIME omits it without changing retained bytes", () => {
		const html = Buffer.from(
			'<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"></head><body>Net asset value: \x8042</body></html>',
			"latin1",
		);
		const archive = multipart("chrome", [
			leaf(
				"Content-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable",
				html.toString("latin1").replaceAll("=", "=3D").replace("\x80", "=80"),
			),
		]);
		const original = Buffer.from(archive);
		const part = parseMhtml(archive).parts[0];
		expect(new TextDecoder(part.charset).decode(part.bytes)).toContain("Net asset value: €42");
		expect(part.bytes).toEqual(new Uint8Array(html));
		expect(archive).toEqual(original);
	});

	test("uses BOM before MIME charset and valid MIME charset before conflicting HTML meta", () => {
		const html = '<meta charset="windows-1252"><p>€42</p>';
		const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(html)]);
		const bomPart = parseMhtml(leaf("Content-Type: text/html; charset=windows-1252", bom)).parts[0];
		expect(new TextDecoder(bomPart.charset).decode(bomPart.bytes)).toBe(html);
		const mimePart = parseMhtml(leaf("Content-Type: text/html; charset=utf-8", html)).parts[0];
		expect(new TextDecoder(mimePart.charset).decode(mimePart.bytes)).toBe(html);
	});

	test("ignores commented metadata and invalid MIME labels while recognizing HTML charset attributes", () => {
		const html = Buffer.from('<!-- <meta charset="utf-8"> --><meta charset="windows-1252"><p>\x8042</p>', "latin1");
		const part = parseMhtml(leaf("Content-Type: text/html; charset=not-an-encoding", html)).parts[0];
		expect(new TextDecoder(part.charset).decode(part.bytes)).toContain("<p>€42</p>");
	});

	test("keeps UTF-8 decoding for HTML without any encoding declaration", () => {
		const html = "<p>€42 日本語</p>";
		const part = parseMhtml(leaf("Content-Type: text/html", html)).parts[0];
		expect(new TextDecoder(part.charset).decode(part.bytes)).toBe(html);
	});

	test("selects nested related starts and source locations instead of earlier unrelated HTML", () => {
		const frame = leaf("Content-Type: text/html\r\nContent-ID: <frame>", "frame");
		const nested = multipart("inner", [frame, main], '; start="<main>"');
		const outerChild = Buffer.concat([Buffer.from("Content-ID: <nested>\r\n"), nested]);
		const archive = multipart("outer", [frame, outerChild], '; start="<nested>"');
		const { parts } = parseMhtml(archive);
		expect(parts.map(part => part.path)).toEqual(["parts/1.html", "parts/2.html", "index.html"]);
		expect(parts[2].contentId).toBe("<main>");
		const located = Buffer.concat([
			Buffer.from("Snapshot-Content-Location: https://example.test/\r\n"),
			multipart("loc", [frame, main]),
		]);
		expect(parseMhtml(located).parts[1].path).toBe("index.html");
	});

	test("recognizes only complete delimiter lines and preserves binary CRLF bytes", () => {
		const payload = Buffer.from("a\r\n--edge-not-a-boundary\r\n--edge--not-closing\r\n\x00\xff\r\n", "latin1");
		const archive = multipart("edge", [
			main,
			leaf("Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary", payload),
		]);
		expect(parseMhtml(archive).parts[1].bytes).toEqual(payload);
	});

	test("rejects invalid transfer encodings, truncated framing and ambiguous roots", () => {
		for (const [encoding, body] of [
			["base64", "aGVsbG8"],
			["base64", "Zg=A"],
			["base64", "Zh=="],
			["quoted-printable", "broken="],
			["quoted-printable", "=G0"],
			["x-unknown", "data"],
		]) {
			expect(() =>
				parseMhtml(
					multipart("bad", [leaf(`Content-Type: text/html\r\nContent-Transfer-Encoding: ${encoding}`, body)]),
				),
			).toThrow(ArchiveError);
		}
		const valid = multipart("end", [main]);
		expect(() => parseMhtml(valid.subarray(0, valid.indexOf("--end--")))).toThrow(ArchiveError);
		expect(() => parseMhtml(multipart("start", [main], '; start="<missing>"'))).toThrow(ArchiveError);
		expect(() => parseMhtml(Buffer.from('Content-Type: multipart/related; boundary="unterminated\r\n\r\n'))).toThrow(
			ArchiveError,
		);
		expect(() => parseMhtml(Buffer.from("Content-Type: text/html\r\n"))).toThrow(ArchiveError);
		expect(() => parseMhtml(leaf("Content-Type: text/html\r\nContent-Type: text/plain", "body"))).toThrow(
			ArchiveError,
		);
	});

	test("enforces member, entry, metadata, path, archive and nesting limits", () => {
		const archive = multipart("limits", [
			main,
			leaf("Content-Type: image/png\r\nContent-Transfer-Encoding: base64", "AAAA"),
		]);
		for (const limits of [
			{ maxMemberSize: 2 },
			{ maxEntries: 1 },
			{ maxIndexSize: 10 },
			{ maxPathBytes: 3 },
			{ maxInMemorySize: archive.length - 1 },
		]) {
			expect(() => parseMhtml(archive, limits)).toThrow(ArchiveError);
		}
		expect(parseMhtml(multipart("one", [main]), { maxEntries: 1 }).parts[0].path).toBe("index.html");
		let nested = main;
		for (let index = 0; index < 66; index++) nested = multipart(`depth${index}`, [nested]);
		expect(() => parseMhtml(nested)).toThrow("nesting");
	});
});

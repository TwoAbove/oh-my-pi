import { describe, expect, it, spyOn } from "bun:test";
import { extractReadableFromHtml, MAX_HOST_READABLE_HTML_BYTES } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import type { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import * as linkedom from "linkedom";

function cmuxTabWithSnapshot(html: string, url: string): CmuxTab {
	const client = {
		request: async (method: string) => {
			if (method !== "browser.snapshot") throw new Error(`Unexpected cmux request: ${method}`);
			return { page: { html, url } };
		},
	} as unknown as CmuxSocketClient;
	return new CmuxTab({ client, surfaceId: "readable-test", url });
}

describe("browser readable extraction", () => {
	it("extracts markdown content from article-style pages", async () => {
		const html = `<!doctype html>
			<html>
				<head><title>Docs</title></head>
				<body>
					<article>
						<h1>Responses API</h1>
						<p>The Responses API stores output only when you opt in.</p>
					</article>
				</body>
			</html>`;

		const result = await extractReadableFromHtml(html, "https://example.com/docs", "markdown");

		expect(result).not.toBeNull();
		expect(result?.title).toBe("Docs");
		expect(result?.markdown).toContain("Responses API");
		expect(result?.markdown).toContain("stores output only when you opt in");
	});

	it("extracts docs-style main content", async () => {
		const html = `<!doctype html>
			<html>
				<head><title>Reference</title></head>
				<body>
					<div class="app-shell">
						<nav>Navigation</nav>
						<main data-pagefind-body>
							<section>
								<h1>Apps SDK</h1>
								<p>Build once, run in many places.</p>
							</section>
						</main>
					</div>
				</body>
			</html>`;

		const result = await extractReadableFromHtml(html, "https://developers.openai.com/apps-sdk/reference", "text");

		expect(result).not.toBeNull();
		expect(result?.title).toBe("Reference");
		expect(result?.text).toContain("Apps SDK");
		expect(result?.text).toContain("Build once, run in many places");
	});

	it("preserves readable content beyond the old inline limit", async () => {
		const body = `${"full rendered page content ".repeat(24_000)}ENDZZSENTINEL`;
		const result = await cmuxTabWithSnapshot(
			`<!doctype html><html><head><title>Large page</title></head><body><article><h1>Large page</h1><p>${body}</p></article></body></html>`,
			"https://example.com/large",
		).extract("markdown");

		expect(result).toContain("ENDZZSENTINEL");
		expect(Buffer.byteLength(result, "utf-8")).toBeGreaterThan(500_000);
	});

	it("rejects oversized host extraction before invoking HTML parsing", async () => {
		const html = "x".repeat(MAX_HOST_READABLE_HTML_BYTES + 1);
		const parseSpy = spyOn(linkedom, "parseHTML");
		try {
			await expect(cmuxTabWithSnapshot(html, "https://example.com/oversized").extract()).rejects.toThrow(
				`exceeds the ${MAX_HOST_READABLE_HTML_BYTES}-byte limit`,
			);
			expect(parseSpy).not.toHaveBeenCalled();
		} finally {
			parseSpy.mockRestore();
		}
	});
});

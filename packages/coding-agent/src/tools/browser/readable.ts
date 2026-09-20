import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";

/**
 * Synchronous host parsing cannot observe an abort signal and materializes multiple DOMs.
 * Match the existing 5 MiB CLI text ceiling while retaining pages well beyond the old 500 KiB inline limit.
 */
export const MAX_HOST_READABLE_HTML_BYTES = 5 * 1024 * 1024;

export type ReadableFormat = "text" | "markdown";

export interface ReadableResult {
	url: string;
	title?: string;
	byline?: string;
	excerpt?: string;
	contentLength: number;
	text?: string;
	markdown?: string;
}

/** Trim to non-empty string or undefined. */
function normalize(text: string | null | undefined): string | undefined {
	const trimmed = text?.trim();
	return trimmed || undefined;
}

/** Extract readable content from rendered HTML with Defuddle. */
export async function extractReadableFromHtml(
	html: string,
	url: string,
	format: ReadableFormat,
	maxInputBytes?: number,
): Promise<ReadableResult | null> {
	if (maxInputBytes !== undefined) {
		const inputBytes = Buffer.byteLength(html, "utf-8");
		if (inputBytes > maxInputBytes) {
			throw new ToolError(
				`Cannot extract rendered HTML in the host process: ${inputBytes} bytes exceeds the ${maxInputBytes}-byte limit`,
			);
		}
	}
	const { document } = parseHTML(html);
	const extracted = await Defuddle(document as Parameters<typeof Defuddle>[0], url, {
		separateMarkdown: true,
		useAsync: false,
		// Preserve source content rather than pruning by heuristic scores, selectors, or patterns.
		removePartialSelectors: false,
		removeLowScoring: false,
		removeContentPatterns: false,
	});
	const contentDocument = parseHTML(`<html><body>${extracted.content}</body></html>`).document;
	const text = normalize(contentDocument.body?.textContent ?? contentDocument.textContent);
	const markdown = normalize(extracted.contentMarkdown);
	const content = format === "markdown" ? markdown : text;
	if (!content) return null;

	return {
		url,
		title: normalize(extracted.title),
		byline: normalize(extracted.author),
		excerpt: normalize(extracted.description),
		contentLength: content.length,
		text,
		markdown,
	};
}

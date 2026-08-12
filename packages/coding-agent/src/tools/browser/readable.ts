import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";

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
): Promise<ReadableResult | null> {
	const { document } = parseHTML(html);
	const extracted = await Defuddle(document as Parameters<typeof Defuddle>[0], url, {
		separateMarkdown: true,
		useAsync: false,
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
		text: format === "text" ? text : undefined,
		markdown: format === "markdown" ? markdown : undefined,
	};
}

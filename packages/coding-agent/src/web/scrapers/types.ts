/**
 * Shared types and utilities for web-fetch handlers
 */
import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { scheduler } from "node:timers/promises";
import { ptree } from "@oh-my-pi/pi-utils";
import type TurndownService from "@oh-my-pi/pi-utils/turndown";

import type { AgentStorage } from "../../session/agent-storage";
import { ToolAbortError, throwIfAborted } from "../../tools/tool-errors";

export { formatNumber } from "@oh-my-pi/pi-utils";

export interface RenderResult {
	url: string;
	finalUrl: string;
	contentType: string;
	method: string;
	content: string;
	fetchedAt: string;
	truncated: boolean;
	notes: string[];
}

export type SpecialHandler = (
	url: string,
	timeout: number,
	signal?: AbortSignal,
	storage?: AgentStorage | null,
) => Promise<RenderResult | null>;

export const MAX_BYTES = 50 * 1024 * 1024;

const USER_AGENTS = [
	"curl/8.0",
	"Mozilla/5.0 (compatible; TextBot/1.0)",
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
];

function isBotBlocked(status: number, content: string): boolean {
	if (status === 403 || status === 503) {
		const lower = content.toLowerCase();
		return (
			lower.includes("cloudflare") ||
			lower.includes("captcha") ||
			lower.includes("challenge") ||
			lower.includes("blocked") ||
			lower.includes("access denied") ||
			lower.includes("bot detection")
		);
	}
	return false;
}

/**
 * Clean rendered output; presentation limits belong at the tool boundary.
 */
export function finalizeOutput(content: string): { content: string; truncated: boolean } {
	const cleaned = content.replace(/\n{3,}/g, "\n\n").trim();
	return {
		content: cleaned,
		truncated: false,
	};
}

export interface LoadPageOptions {
	timeout?: number;
	headers?: Record<string, string>;
	method?: string;
	body?: string;
	maxBytes?: number;
	signal?: AbortSignal;
	/**
	 * Return true to skip reading the response body for this content type
	 * (lowercased mime, no params). The caller is expected to re-fetch the
	 * payload as binary; this avoids streaming + decoding huge binaries twice.
	 */
	skipBodyForContentType?: (contentType: string) => boolean;
}

export interface LoadPageResult {
	content: string;
	contentType: string;
	finalUrl: string;
	ok: boolean;
	status?: number;
	/** True when acquisition exceeded maxBytes; ok is false and content is empty. */
	truncated?: boolean;
	/** Acquisition failure cause when ok is false. */
	error?: string;
	/** True when the body read was skipped via skipBodyForContentType. */
	bodySkipped?: boolean;
}

const RETRY_AFTER_MAX_MS = 10_000;

/** Parse a Retry-After header (seconds or HTTP-date) into a bounded delay. */
function parseRetryAfterMs(value: string | null): number {
	if (!value) return 1_000;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, RETRY_AFTER_MAX_MS);
	const date = Date.parse(value);
	if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), RETRY_AFTER_MAX_MS);
	return 1_000;
}

function charsetFromContentType(header: string): string | undefined {
	return /charset\s*=\s*"?([\w-]+)"?/i.exec(header)?.[1];
}

/**
 * Decode a response body honoring the declared charset (Content-Type header,
 * then a cheap <meta charset> sniff), falling back to UTF-8.
 */
function decodeBody(bytes: Buffer, contentTypeHeader: string): string {
	let label = charsetFromContentType(contentTypeHeader);
	if (!label) {
		// All charsets we can decode are ASCII-compatible in the prefix, so a
		// latin1 view of the first 2KB is enough to find a <meta charset>.
		label = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString("latin1"))?.[1];
	}
	if (label && !/^utf-?8$/i.test(label)) {
		try {
			// Bun.Encoding's union is narrower than the runtime, which accepts
			// WHATWG labels (shift_jis, euc-kr, gbk, big5, …); unknowns throw here.
			return new TextDecoder(label as Bun.Encoding).decode(bytes);
		} catch {
			// Unknown/unsupported label — fall back to UTF-8.
		}
	}
	return bytes.toString("utf-8");
}

export interface DownloadPageOptions {
	timeout?: number;
	signal?: AbortSignal;
	headers?: Record<string, string>;
	validateUrl?: (url: string) => Promise<void>;
	maxRedirects?: number;
}

export interface HttpAttempt {
	url: string;
	finalUrl?: string;
	userAgent: string;
	status?: number;
	statusText?: string;
	headers?: Record<string, string>;
	/** Complete response error body, encoded without charset loss. */
	body?: { encoding: "base64"; data: string };
	error?: string;
}

export interface DownloadedPage {
	requestUrl: string;
	finalUrl: string;
	contentType: string;
	rawContentType: string;
	acquiredAt: string;
	status: number;
	headers: Record<string, string>;
	attempts: HttpAttempt[];
}

export class PageDownloadError extends Error {
	constructor(
		message: string,
		public readonly attempts: HttpAttempt[],
	) {
		super(message);
		this.name = "PageDownloadError";
	}
}

class TransportFailure extends Error {}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function safeHeaders(headers: Headers): Record<string, string> {
	return Object.fromEntries(
		[...headers].filter(([name]) => !/authorization|cookie|token|secret|api[-_]?key|credential/i.test(name)),
	);
}

/** Read errors are transport failures; consumers' decode/storage/policy errors are not. */
async function consumeBody(
	response: Response,
	signal: AbortSignal,
	consume: (chunk: Uint8Array) => Promise<boolean>,
): Promise<void> {
	const reader = response.body?.getReader();
	if (!reader) return;
	const cancel = () => {
		void reader.cancel(signal.reason).catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		while (true) {
			if (signal.aborted) throw new TransportFailure(errorMessage(signal.reason));
			const chunk = await reader.read().catch(error => {
				throw new TransportFailure(errorMessage(error));
			});
			if (signal.aborted) throw new TransportFailure(errorMessage(signal.reason));
			if (chunk.done) break;
			if (!(await consume(chunk.value))) break;
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

async function readBody(response: Response, signal: AbortSignal, maxBytes = Infinity) {
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	await consumeBody(response, signal, async chunk => {
		chunks.push(chunk);
		size += chunk.length;
		truncated = size > maxBytes;
		return !truncated;
	});
	return { bytes: Buffer.concat(chunks, size), truncated };
}

interface Acquired<T> {
	response: Response;
	finalUrl: string;
	value: T;
}

/**
 * The native request policy. Capture supplies a streaming sink; read supplies
 * its charset-decoding consumer with an explicit hard acquisition limit.
 */
async function acquirePage<T>(
	url: string,
	options: LoadPageOptions & DownloadPageOptions,
	attempts: HttpAttempt[] | undefined,
	consume: (response: Response, signal: AbortSignal) => Promise<{ value: T; blocked: boolean }>,
): Promise<Acquired<T>> {
	const { timeout = 20, headers = {}, signal, method = "GET", body } = options;
	const manual = options.validateUrl !== undefined || options.maxRedirects !== undefined;
	const maxRedirects = options.maxRedirects ?? 5;
	if (!Number.isInteger(maxRedirects) || maxRedirects < 0)
		throw new Error("maxRedirects must be a nonnegative integer");
	let retried429 = false;
	for (let ua = 0; ua < USER_AGENTS.length; ua++) {
		throwIfAborted(signal);
		const requestSignal = ptree.combineSignals(signal, timeout * 1000) ?? new AbortController().signal;
		const requestHeaders = new Headers({
			"User-Agent": USER_AGENTS[ua],
			Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			"Accept-Language": "en-US,en;q=0.5",
			"Accept-Encoding": "identity",
			...headers,
		});
		let target = url;
		let record: HttpAttempt | undefined;
		try {
			for (let redirects = 0; ; redirects++) {
				record = { url: target, userAgent: requestHeaders.get("user-agent") ?? "" };
				attempts?.push(record);
				// Policy rejection deliberately remains outside transport classification.
				await options.validateUrl?.(target);
				throwIfAborted(signal);
				let response: Response;
				try {
					response = await fetch(target, {
						signal: requestSignal,
						method,
						body,
						headers: requestHeaders,
						redirect: manual ? "manual" : "follow",
					});
				} catch (error) {
					throw new TransportFailure(errorMessage(error));
				}
				const finalUrl = response.url || target;
				Object.assign(record, {
					finalUrl,
					status: response.status,
					statusText: response.statusText,
					headers: safeHeaders(response.headers),
				});
				let errorBytes: Buffer | undefined;
				if (attempts && !response.ok) {
					errorBytes = (await readBody(response, requestSignal)).bytes;
					record.body = { encoding: "base64", data: errorBytes.toString("base64") };
				}
				if (manual && [301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
					void response.body?.cancel().catch(() => {});
					if (redirects >= maxRedirects) throw new Error(`Redirect limit exceeded (${maxRedirects})`);
					const next = new URL(response.headers.get("location")!, target).href;
					if (new URL(next).origin !== new URL(target).origin) {
						// Headers iteration is live; snapshot before deleting adjacent credential fields.
						const headerNames = [...requestHeaders.keys()];
						for (const name of headerNames) {
							if (/authorization|cookie|token|secret|api[-_]?key|credential/i.test(name))
								requestHeaders.delete(name);
						}
					}
					target = next;
					continue;
				}
				if (response.status === 429 && !retried429) {
					retried429 = true;
					void response.body?.cancel().catch(() => {});
					try {
						await scheduler.wait(parseRetryAfterMs(response.headers.get("retry-after")), { signal });
					} catch {
						throw new ToolAbortError();
					}
					ua--;
					break;
				}
				if (errorBytes) {
					if (
						isBotBlocked(response.status, decodeBody(errorBytes, response.headers.get("content-type") ?? "")) &&
						ua < USER_AGENTS.length - 1
					)
						break;
					throw new Error(`HTTP ${response.status} ${response.statusText}`);
				}
				const consumed = await consume(response, requestSignal);
				throwIfAborted(signal);
				if (consumed.blocked && ua < USER_AGENTS.length - 1) break;
				return { response, finalUrl, value: consumed.value };
			}
		} catch (error) {
			if (record) record.error = errorMessage(error);
			throwIfAborted(signal);
			if (!(error instanceof TransportFailure) || ua === USER_AGENTS.length - 1) throw error;
		}
	}
	throw new Error("HTTP acquisition exhausted");
}

/** Fetch a page with the native text-render size limit and charset policy. */
export async function loadPage(url: string, options: LoadPageOptions = {}): Promise<LoadPageResult> {
	try {
		const result = await acquirePage<LoadPageResult>(url, options, undefined, async (response, signal) => {
			const rawContentType = response.headers.get("content-type") ?? "";
			const contentType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
			const base = { contentType, finalUrl: response.url, status: response.status };
			if (response.ok && options.skipBodyForContentType?.(contentType)) {
				void response.body?.cancel().catch(() => {});
				return { value: { ...base, content: "", ok: true, bodySkipped: true }, blocked: false };
			}
			if (!response.body) return { value: { ...base, content: "", ok: false }, blocked: false };
			const { bytes, truncated } = await readBody(response, signal, options.maxBytes ?? MAX_BYTES);
			if (truncated) {
				return {
					value: {
						...base,
						content: "",
						ok: false,
						truncated: true,
						error: `Response body exceeded the acquisition limit (${options.maxBytes ?? MAX_BYTES} bytes); no partial content returned`,
					},
					blocked: false,
				};
			}
			const content = decodeBody(bytes, rawContentType);
			return {
				value: { ...base, content, ok: response.ok, truncated },
				blocked: isBotBlocked(response.status, content),
			};
		});
		return result.value;
	} catch (error) {
		throwIfAborted(options.signal);
		return { content: "", contentType: "", finalUrl: url, ok: false, error: errorMessage(error) };
	}
}

/** Persist complete fetch response bytes, never decoded or capped for rendering. */
export async function downloadPage(
	url: string,
	destination: string,
	options: DownloadPageOptions = {},
): Promise<DownloadedPage> {
	const attempts: HttpAttempt[] = [];
	const temporary = `${destination}.${randomUUID()}.partial`;
	try {
		const result = await acquirePage(url, options, attempts, async (response, signal) => {
			const file = await open(temporary, "w", 0o600);
			try {
				await consumeBody(response, signal, async chunk => {
					await file.writeFile(chunk);
					return true;
				});
				if (signal.aborted) throw new TransportFailure(errorMessage(signal.reason));
			} finally {
				await file.close();
			}
			return { value: undefined, blocked: false };
		});
		throwIfAborted(options.signal);
		await rename(temporary, destination);
		const rawContentType = result.response.headers.get("content-type") ?? "";
		return {
			requestUrl: url,
			finalUrl: result.finalUrl,
			contentType: rawContentType.split(";")[0]?.trim().toLowerCase() ?? "",
			rawContentType,
			acquiredAt: new Date().toISOString(),
			status: result.response.status,
			headers: safeHeaders(result.response.headers),
			attempts,
		};
	} catch (error) {
		throw new PageDownloadError(errorMessage(error), attempts);
	} finally {
		await unlink(temporary).catch(error => {
			if (error.code !== "ENOENT") throw new PageDownloadError(errorMessage(error), attempts);
		});
	}
}

/** Module-level Turndown instance — built lazily on first use. */
let turndownPromise: Promise<TurndownService> | undefined;

function getTurndown(): Promise<TurndownService> {
	turndownPromise ||= initTurndown();
	return turndownPromise;
}

async function initTurndown(): Promise<TurndownService> {
	// Lazy import keeps turndown/turndown-plugin-gfm off the startup graph.
	const { createTurndown } = await import("../../utils/turndown");
	return createTurndown();
}

/**
 * Convert HTML to markdown using Turndown with GFM support.
 * Strips script/style tags before conversion.
 */
export async function htmlToBasicMarkdown(html: string): Promise<string> {
	const cleaned = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
	const turndown = await getTurndown();
	return turndown.turndown(cleaned).trim();
}

/**
 * Build a RenderResult from markdown content. Calls finalizeOutput internally.
 */
export function buildResult(
	md: string,
	opts: { url: string; finalUrl?: string; method: string; fetchedAt: string; notes?: string[]; contentType?: string },
): RenderResult {
	const output = finalizeOutput(md);
	return {
		url: opts.url,
		finalUrl: opts.finalUrl ?? opts.url,
		contentType: opts.contentType ?? "text/markdown",
		method: opts.method,
		content: output.content,
		fetchedAt: opts.fetchedAt,
		truncated: output.truncated,
		notes: opts.notes ?? [],
	};
}

/**
 * Format a date value as YYYY-MM-DD. Returns empty string on invalid input.
 */
export function formatIsoDate(value?: string | number | Date): string {
	if (value == null) return "";
	if (typeof value === "string") {
		const datePrefix = value.match(/^\d{4}-\d{2}-\d{2}/);
		if (datePrefix) return datePrefix[0];
	}
	try {
		return new Date(value).toISOString().split("T")[0];
	} catch {
		return "";
	}
}

/**
 * Decode common HTML entities.
 */
export function decodeHtmlEntities(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;/g, "'")
		.replace(/&#x27;/g, "'")
		.replace(/&#x2F;/g, "/")
		.replace(/&nbsp;/g, " ");
}

/**
 * Format seconds into HH:MM:SS or MM:SS.
 */
export function formatMediaDuration(totalSeconds: number): string {
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const secs = Math.floor(totalSeconds % 60);
	if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
	return `${minutes}:${String(secs).padStart(2, "0")}`;
}

/**
 * Extract localized text, preferring en-US/en.
 */
export type LocalizedText = string | Record<string, string | null> | null | undefined;

export function getLocalizedText(value: LocalizedText, defaultLocale?: string): string | undefined {
	if (value == null) return undefined;
	if (typeof value === "string") return value;
	if (defaultLocale && value[defaultLocale]) return value[defaultLocale];
	return (
		value["en-US"] ?? value.en_US ?? value.en ?? Object.values(value).find(v => typeof v === "string") ?? undefined
	);
}

/**
 * Check if content looks like HTML by inspecting the leading tag.
 */
export function looksLikeHtml(content: string): boolean {
	const trimmed = content.trim().toLowerCase();
	return (
		trimmed.startsWith("<!doctype") ||
		trimmed.startsWith("<html") ||
		trimmed.startsWith("<head") ||
		trimmed.startsWith("<body")
	);
}

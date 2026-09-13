import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { EvalPreludeContext, EvalPreludeDefinition } from "../eval/preludes";
import type { ToolSession } from "../sdk";
import { enforceInlineByteCap } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { resolveCmuxKind } from "./browser/cmux/rpc";
import { resolveSpawnArgs } from "./browser/attach";
import {
	acquireBrowser,
	browserKey,
	type BrowserHandle,
	type BrowserKind,
	type BrowserKindTag,
	holdBrowser,
	releaseBrowser,
} from "./browser/registry";
import { ensureChromiumExecutable } from "./browser/launch";
import { resolveRelayKind } from "./browser/relay/kind";
import type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";
import type { ScreenshotResult } from "./browser/tab-protocol";
import type { OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";
import {
	type AcquireTabResult,
	acquireTab,
	cancelIdleCloseForOwner,
	dropHeadlessTabs,
	getTab,
	listManagedTabs,
	type ManagedBrowserTabSnapshot,
	releaseAllTabs,
	releaseIdleTabsForOwner,
	releaseTab,
	runInTab,
} from "./browser/tab-supervisor";
import { renderTabCall } from "./browser/tab-call";
import { resolveBrowserView } from "./browser/view";
import type { BrowserViewReference, ResolvedBrowserView } from "./browser/view-types";
import { resolveToCwd } from "./path-utils";
import { renderCallChain, renderFunctionRun } from "./run-code";
import { ToolAbortError, throwIfAborted } from "./tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

export type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";

/** First-use boundary for the generated Playwright ARIA evaluator bundle. */
export function buildAriaSnapshotScript(selector: string | undefined, options: AriaSnapshotOptions = {}): string {
	return require("./browser/aria/aria-snapshot").buildAriaSnapshotScript(selector, options);
}

/** First-use boundary for ARIA-ref parsing; keeps evaluator construction out of tool registration. */
export function parseAriaRefSelector(selector: string): string | null {
	return require("./browser/aria/aria-snapshot").parseAriaRefSelector(selector);
}

export { cmuxSnapshotToObservation, mapWaitUntil, resolveCmuxKind, serializeEval } from "./browser/cmux/rpc";
export { CmuxSocketClient } from "./browser/cmux/socket-client";
export {
	extractReadableFromHtml,
	MAX_HOST_READABLE_HTML_BYTES,
	type ReadableFormat,
	type ReadableResult,
} from "./browser/readable";
export { DEFAULT_RELAY_URL, type RelayKind, resolveRelayKind } from "./browser/relay/kind";
export type { Observation, ObservationEntry } from "./browser/tab-protocol";
export type { ManagedBrowserTabSnapshot } from "./browser/tab-supervisor";
export type {
	BrowserViewFile,
	BrowserViewManifest,
	BrowserViewReference,
	ResolvedBrowserView,
} from "./browser/view-types";

export interface ExtensionBrowserOpenOptions {
	name: string;
	url?: string;
	timeout?: number;
	wait_until?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
}

export interface ExtensionBrowserRunOptions {
	code?: string;
	fn?: string;
	args?: unknown[];
	timeout?: number;
}

/** Session-bound access to isolated OMP-owned tabs, never attached user browsers. */
export interface ExtensionBrowser {
	list(): readonly ManagedBrowserTabSnapshot[];
	open(options: ExtensionBrowserOpenOptions): Promise<{ name: string; url: string; created: boolean }>;
	run<T = unknown>(name: string, options: ExtensionBrowserRunOptions): Promise<T>;
	close(name: string): Promise<void>;
	/** Resolve a retained view even after its browser tab has closed. */
	resolveView(reference: string): Promise<ResolvedBrowserView>;
}

export function createExtensionBrowser(
	session: ToolSession,
	context: { signal?: AbortSignal; toolCallId: string },
): ExtensionBrowser {
	const checkEnabled = (): void => {
		if (!session.settings.get("browser.enabled")) throw new ToolError("Browser capability is disabled");
	};
	const requireManaged = (name: string): void => {
		checkEnabled();
		const tab = getTab(name);
		if (!tab || tab.browser.kind.kind !== "headless" || tab.state === "dead") {
			throw new ToolError(`Tab ${JSON.stringify(name)} is not an isolated managed browser tab`);
		}
	};
	return {
		resolveView: reference => resolveBrowserView(session, reference, context.signal),
		list() {
			checkEnabled();
			return listManagedTabs();
		},
		async open({ name, url, timeout, wait_until }) {
			checkEnabled();
			const result = await invokeBrowser(
				session,
				{
					action: "open",
					name,
					...(url === undefined ? {} : { url }),
					...(timeout === undefined ? {} : { timeout }),
					...(wait_until === undefined ? {} : { wait_until }),
				},
				{ session, ...context },
				true,
			);
			const details = result.details as BrowserPreludeDetails;
			return { name, url: details.url!, created: details.created! };
		},
		async run<T>(name: string, { code, fn, args, timeout }: ExtensionBrowserRunOptions): Promise<T> {
			requireManaged(name);
			const result = await invokeBrowser(
				session,
				{
					action: "run",
					name,
					...(code === undefined ? {} : { code }),
					...(fn === undefined ? {} : { fn }),
					...(args === undefined ? {} : { args }),
					...(timeout === undefined ? {} : { timeout }),
				},
				{ session, ...context },
				true,
			);
			return (result.details as BrowserPreludeDetails).value as T;
		},
		async close(name) {
			checkEnabled();
			const tab = getTab(name);
			if (tab && tab.browser.kind.kind !== "headless") {
				throw new ToolError(`Tab ${JSON.stringify(name)} is not an isolated managed browser tab`);
			}
			if (tab?.state === "dead") return;
			// Cleanup must survive cancellation of the custom tool that acquired the tab.
			await invokeBrowser(
				session,
				{ action: "close", name, timeout: 5 },
				{ session, toolCallId: context.toolCallId, signal: AbortSignal.timeout(5_000) },
				true,
			);
		},
	};
}

const DEFAULT_TAB_NAME = "main";
const BROWSER_RUN_SCOPE: readonly string[] = ["tab", "page", "browser", "wait", "assert"];

const appSchema = type({
	"path?": type("string").describe("binary path to spawn"),
	"cdp_url?": type("string").describe("existing cdp endpoint"),
	"relay?": type("boolean").describe("drive the user's own tabs via the omp browser relay"),
	"args?": type("string[]").describe("extra cli args"),
	"target?": type("string").describe("substring to pick a window"),
});

const tabCallStepSchema = type({
	method: "string",
	args: "unknown[]",
});

const browserSchema = type({
	action: type("'open' | 'close' | 'run' | 'call'").describe("operation"),
	"name?": type("string").describe("tab id (default 'main')"),
	"url?": type("string").describe("url to open"),
	"app?": appSchema,
	"viewport?": {
		width: "number",
		height: "number",
		"scale?": "number",
	},
	"wait_until?": type("'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2'").describe(
		"navigation wait condition",
	),
	"dialogs?": type("'accept' | 'dismiss'").describe("auto-handle dialogs"),
	"code?": type("string").describe("js body to run in tab"),
	"fn?": type("string").describe("serialized JavaScript function to run in tab"),
	"args?": type("unknown[]").describe("arguments passed to a serialized function"),
	"chain?": tabCallStepSchema.array(),
	"timeout?": type("number").describe("timeout in seconds"),
	"all?": type("boolean").describe("release every managed tab"),
	"kill?": type("boolean").describe("also kill spawned-app browsers"),
	"persist?": type("boolean").describe("keep tab live across turn settle and idle close"),
});

type BrowserParams = typeof browserSchema.infer;

interface BrowserPreludeDetails {
	meta?: OutputMeta;
	action: "open" | "close" | "run" | "call";
	name: string;
	url?: string;
	created?: boolean;
	browser?: BrowserKindTag;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	screenshots?: ScreenshotResult[];
	views?: BrowserViewReference[];
	value?: unknown;
}

function resolveBrowserKind(params: BrowserParams, session: ToolSession): BrowserKind {
	const app = params.app;
	if (app?.cdp_url) {
		return { kind: "connected", cdpUrl: app.cdp_url.replace(/\/+$/, "") };
	}
	if (app?.path) {
		const exe = resolveToCwd(app.path, session.cwd);
		return { kind: "spawned", path: exe, args: resolveSpawnArgs(exe, app.args, session.cwd) };
	}
	const relayUrl = session.settings.get("browser.relayUrl");
	// Explicit app.relay wins over every setting; PI_BROWSER_RELAY stays the
	// final kill switch (a relay that is down would otherwise brick the tool).
	if (app?.relay) {
		const relayKind = resolveRelayKind({ settingEnabled: true, url: relayUrl });
		if (relayKind) return relayKind;
	}
	// Relay before cdpUrl among settings: enabling the opt-out-by-default relay
	// is a deliberate mode selection, while cdpUrl is a standing fallback
	// endpoint. A configured endpoint is a default, not an override: explicit
	// app options win.
	if (app?.relay !== false) {
		const relayKind = resolveRelayKind({
			settingEnabled: session.settings.get("browser.relay"),
			url: relayUrl,
		});
		if (relayKind) return relayKind;
	}
	const configuredCdpUrl = session.settings.get("browser.cdpUrl")?.trim();
	if (configuredCdpUrl) {
		return { kind: "connected", cdpUrl: configuredCdpUrl.replace(/\/+$/, "") };
	}
	const cmuxKind = resolveCmuxKind({
		settingEnabled: session.settings.get("browser.cmux"),
	});
	if (cmuxKind) {
		return cmuxKind;
	}
	const headless = session.settings.get("browser.headless");
	return { kind: "headless", headless };
}

/** Create the enabled-only browser host prelude for one tool session. */
export function createBrowserPrelude(session: ToolSession): EvalPreludeDefinition {
	// Eval-first-use boundary: source/declaration assets stay unloaded until a
	// JavaScript or Python kernel actually asks for its enabled preludes.
	const { createBrowserPreludeDefinition } = require("./browser/prelude-definition");
	return createBrowserPreludeDefinition(session, {
		invoke: (parameters: unknown, context: EvalPreludeContext) => invokeBrowser(session, parameters, context),
		status: describeBrowserCall,
	});
}

/** Status-tree line for a completed browser call: `open main https://…`, `main.id(5).click()`, `close all`. */
function describeBrowserCall(parameters: unknown, result: AgentToolResult<unknown>): string | undefined {
	const parsed = browserSchema(parameters);
	if (parsed instanceof type.errors) return undefined;
	const name = parsed.name ?? DEFAULT_TAB_NAME;
	switch (parsed.action) {
		case "open": {
			const url = isRecord(result.details) ? result.details.url : undefined;
			return typeof url === "string" && url.length > 0 ? `open ${name} ${url}` : `open ${name}`;
		}
		case "close":
			return parsed.all ? "close all" : `close ${name}`;
		case "run":
			return `${name}.run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
		case "call":
			return `${name}.${renderCallChain(parsed.chain ?? [])}`;
	}
}

/** Drop headless tabs so a browser mode change applies to the next open. */
export async function restartBrowserForModeChange(): Promise<void> {
	await dropHeadlessTabs();
}

/**
 * Best-effort idle-close sweep for the calling session's owned headless
 * tabs. Never throws — callers detach it (`void`) so a slow reap cannot
 * delay the open it follows.
 */
function sweepIdleOwnedTabs(session: ToolSession): Promise<number> {
	const ownerId = session.getSessionId?.() ?? undefined;
	if (!ownerId) return Promise.resolve(0);
	const idleSec = session.settings.get("browser.idleCloseSec");
	if (!(idleSec > 0)) {
		cancelIdleCloseForOwner(ownerId);
		return Promise.resolve(0);
	}
	return releaseIdleTabsForOwner(ownerId, { idleMs: idleSec * 1000 }).catch((error: unknown) => {
		logger.debug("Browser idle-close sweep failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	});
}

async function invokeBrowser(
	session: ToolSession,
	parameters: unknown,
	context: EvalPreludeContext,
	isolatedManaged = false,
): Promise<AgentToolResult<unknown>> {
	const parsed = browserSchema(parameters);
	if (parsed instanceof type.errors) {
		throw new ToolError(`browser received invalid arguments: ${parsed.summary}`);
	}

	try {
		throwIfAborted(context.signal);
		const timeoutSeconds = clampTimeout("browser", parsed.timeout, session.settings.get("tools.maxTimeout"));
		const timeoutMs = timeoutSeconds * 1000;
		const name = parsed.name ?? DEFAULT_TAB_NAME;
		const details: BrowserPreludeDetails = { action: parsed.action, name };

		switch (parsed.action) {
			case "open":
				return await openBrowser(session, name, parsed, details, timeoutMs, context.signal, isolatedManaged);
			case "close":
				return await closeBrowser(name, parsed, details, timeoutMs, context.signal);
			case "run":
			case "call":
				return await runBrowser(
					session,
					name,
					parsed,
					details,
					timeoutMs,
					context.signal,
					isolatedManaged,
					context.context?.outputMode,
				);
		}
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		if (error instanceof Error && error.name === "AbortError") {
			throw new ToolAbortError();
		}
		throw error;
	}
}

async function openBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
	isolatedManaged = false,
): Promise<AgentToolResult<unknown>> {
	const kind: BrowserKind = isolatedManaged
		? { kind: "headless", headless: session.settings.get("browser.headless") }
		: resolveBrowserKind(params, session);
	details.browser = kind.kind;

	// If a tab with this name already exists on a different browser kind, fail fast — caller must close first.
	const existing = getTab(name);
	if (existing && browserKey(existing.browser.kind) !== browserKey(kind)) {
		throw new ToolError(
			`Tab ${JSON.stringify(name)} is bound to a different browser (${describeKind(existing.browser.kind)}). Close it first.`,
		);
	}

	// First browser use may have to download Chrome for Testing (~180 MB).
	// That is a one-time install, not part of the open, so it runs before the
	// deadline below starts: charged against the 30s default it timed out on
	// connections where installation alone exceeds that budget.
	// The download promise is module-cached, so a caller abort here leaves it
	// finishing in the background and the next open picks up the result.
	if (kind.kind === "headless") await untilAborted(signal, () => ensureChromiumExecutable());

	// The requested timeout must cover the *entire* open — browser
	// acquisition (CDP discovery/connect), queued tab acquisition, worker
	// creation, and navigation — not only `acquireTab`. Compose one deadline
	// from the caller signal and `params.timeout` and thread it through both
	// stages so a stalled acquisition rejects at the requested boundary.
	// Capture the deadline start as well: `acquireTab` counts its
	// worker-init time against this same budget via `deadlineStartMs`
	// instead of restarting the clock after acquisition.
	const deadlineStart = performance.now();
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const openSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	try {
		const browser = await untilAborted(openSignal, () =>
			acquireBrowser(kind, {
				cwd: session.cwd,
				viewport: params.viewport
					? {
							width: params.viewport.width,
							height: params.viewport.height,
							deviceScaleFactor: params.viewport.scale,
						}
					: undefined,
				signal: openSignal,
			}),
		);

		// Hold one open-acquisition lease across the whole tab acquisition.
		// A freshly-created browser sits in the registry at refCount 0 until a
		// tab takes a hold; without this lease an abort/timeout mid-acquisition
		// (or a sibling open of a different tab name on the same browser that
		// fails) could dispose it out from under this operation. The lease is
		// released exactly once — the success and failure paths are mutually
		// exclusive — transferring ownership to the published tab on success or
		// rolling the fresh browser back on failure.
		holdBrowser(browser);
		let result: AcquireTabResult;
		try {
			result = await untilAborted(openSignal, () =>
				acquireTab(name, browser, {
					url: params.url,
					waitUntil: params.wait_until,
					viewport: params.viewport
						? {
								width: params.viewport.width,
								height: params.viewport.height,
								deviceScaleFactor: params.viewport.scale,
							}
						: undefined,
					target: params.app?.target,
					timeoutMs,
					deadlineStartMs: deadlineStart,
					dialogs: params.dialogs,
					signal: openSignal,
					ownerSessionId: session.getSessionId?.() ?? undefined,
					retainViews: kind.kind === "headless" && session.settings.get("browser.retainViews"),
					// Omitted stays undefined: creation defaults it to false
					// while reuse by the owner leaves a set value alone.
					persist: params.persist,
				}),
			);
		} catch (error) {
			await releaseBrowser(browser, {
				kill: "subprocess" in browser && browser.subprocess !== undefined,
			});
			throw error;
		}
		await releaseBrowser(browser, { kill: false });
		// Opportunistic idle-close sweep for long turns that rarely settle:
		// close owned tabs idle past the timeout. Detached by design (same
		// as the orphan-target sweep on attach) — failures only log. Freeze
		// is deliberately NOT done here: freezing a sibling with an
		// in-flight run would stall it mid-execution, while turn_end is
		// race-free by construction (all tool results are paired).
		void sweepIdleOwnedTabs(session);

		const tab = result.tab;
		const url = tab.info.url;
		const title = tab.info.title ?? "";
		details.url = url;
		details.created = result.created;
		details.viewport = tab.info.viewport;
		const verb = result.created ? "Opened" : "Reused";
		const lines = [
			`${verb} tab ${JSON.stringify(name)} on ${describeBrowser(browser)}`,
			`URL: ${url}`,
			title ? `Title: ${title}` : null,
		].filter((line): line is string => typeof line === "string");
		return toolResult(details).text(lines.join("\n")).done();
	} catch (error) {
		// Caller cancellation stays a ToolAbortError; the requested timeout
		// becomes a timeout ToolError; anything else passes through unchanged.
		if (signal?.aborted) throw error instanceof ToolAbortError ? error : new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Browser open timed out after ${timeoutMs}ms`);
		throw error;
	}
}

async function closeBrowser(
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const kill = !!params.kill;
	if (params.all) {
		const count = await untilAborted(signal, () => releaseAllTabs({ kill, timeoutMs }));
		const text = `Released ${count} managed tab${count === 1 ? "" : "s"}`;
		return toolResult(details).text(text).done();
	}
	const closed = await untilAborted(signal, () => releaseTab(name, { kill, timeoutMs }));
	const text = closed ? `Released managed tab ${JSON.stringify(name)}` : `No tab named ${JSON.stringify(name)}`;
	return toolResult(details).text(text).done();
}

function resolveBrowserRunCode(params: BrowserParams): string {
	if (params.action === "call") return renderTabCall(params.chain ?? []);
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	if ((code === undefined || code.length === 0) === (fn === undefined || fn.length === 0)) {
		throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	}
	if (fn !== undefined && fn.length > 0) {
		return renderFunctionRun(fn, BROWSER_RUN_SCOPE, params.args ?? []);
	}
	return code ?? "";
}

async function runBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
	structuredOnly = false,
	outputMode?: NonNullable<EvalPreludeContext["context"]>["outputMode"],
): Promise<AgentToolResult<unknown>> {
	const tab = getTab(name);
	const directExtraction =
		params.action === "call" && params.chain?.length === 1 && params.chain[0].method === "extract";
	const retainedExtraction = directExtraction && tab?.retainViews && outputMode !== "programmatic";
	const generatedCode = resolveBrowserRunCode(params);
	const code = retainedExtraction
		? `${generatedCode.replace(/^return /, "")}\nreturn await tab.view();`
		: generatedCode;
	if (tab) {
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;
	}

	const { displays, returnValue, screenshots, views } = await runInTab(name, {
		code,
		timeoutMs,
		signal,
		session,
	});

	if (screenshots.length) details.screenshots = screenshots;
	if (views?.length) details.views = views;

	if (returnValue !== undefined) details.value = returnValue;
	if (structuredOnly) return toolResult(details).done();
	// Direct extraction keeps the complete document out of Eval's inline output.
	// The inner tab API remains available for code that needs to process the text.
	if (directExtraction && !retainedExtraction) {
		if (typeof returnValue !== "string") {
			throw new ToolError("Browser extraction returned no readable content.");
		}
		if (outputMode !== "programmatic") {
			const artifactId = await persistBrowserOutputArtifact(session, returnValue, "browser-extract");
			details.value = {
				artifact: `artifact://${artifactId}`,
				characters: returnValue.length,
				bytes: Buffer.byteLength(returnValue, "utf-8"),
			};
		}
	}
	const content = [...displays];
	const textOnly = content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
	// Final defense at the host-result boundary: a single run can display
	// tens of KB (large JSON returns, dumped observations). Cap the combined
	// text inline; the full text stays recoverable via the artifact footer
	// when allocation succeeds.
	const cappedText =
		outputMode === "programmatic"
			? textOnly
			: await enforceInlineByteCap(textOnly, {
					saveArtifact: full => persistBrowserOutputArtifact(session, full),
				});
	const nonText = content.filter(part => part.type !== "text");
	if (cappedText.length === 0) return toolResult(details).content(nonText).done();
	return toolResult(details)
		.content([...nonText, { type: "text", text: cappedText }])
		.done();
}

/** Persist complete browser output before returning any reduced inline representation. */
export async function persistBrowserOutputArtifact(
	session: ToolSession,
	fullText: string,
	toolType = "browser-original",
): Promise<string> {
	const alloc = await session.allocateOutputArtifact?.(toolType);
	if (!alloc?.path || !alloc.id) {
		throw new ToolError("Browser artifact storage is unavailable; refusing to truncate output.");
	}
	await Bun.write(alloc.path, fullText);
	return alloc.id;
}

function describeBrowser(handle: BrowserHandle): string {
	if (!("browser" in handle)) {
		return `cmux browser (${handle.kind.surface ?? "split"})`;
	}
	switch (handle.kind.kind) {
		case "headless":
			return `headless browser (${handle.kind.headless ? "hidden" : "visible"}${handle.sharedDaemon ? ", shared" : ""})`;
		case "spawned":
			return `spawned ${handle.kind.path} (pid ${handle.pid ?? "?"})`;
		case "connected":
			return `connected ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
		case "relay":
			return `relay ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
	}
}

function describeKind(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `headless ${kind.headless ? "hidden" : "visible"}`;
		case "spawned":
			return `spawned:${kind.path}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "relay":
			return `relay:${kind.cdpUrl}`;
		case "cmux":
			return `cmux:${kind.surface ?? "split"}`;
	}
}

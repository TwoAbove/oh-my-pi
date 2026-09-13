import type { Server } from "bun";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { downloadPage, loadPage, PageDownloadError } from "../../src/web/scrapers/types";

const nativeFetch = globalThis.fetch;
const directories: string[] = [];
const servers: Server<undefined>[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) server.stop(true);
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function destination() {
	const directory = await mkdtemp(join(tmpdir(), "download-page-"));
	directories.push(directory);
	return join(directory, "original.bin");
}

function serve(handler: (request: Request) => Response | Promise<Response>) {
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
	servers.push(server);
	return server.url.href;
}

describe("shared native acquisition", () => {
	test("rejects bodies beyond the acquisition limit instead of returning partial success", async () => {
		const url = serve(() => new Response("12345", { headers: { "Content-Type": "text/plain" } }));
		const exact = await loadPage(url, { maxBytes: 5 });
		expect(exact.ok).toBe(true);
		expect(exact.content).toBe("12345");
		const oversized = await loadPage(url, { maxBytes: 4 });
		expect(oversized.ok).toBe(false);
		expect(oversized.content).toBe("");
		expect(oversized.finalUrl).toBe(url);
		expect(oversized.error).toContain("acquisition limit (4 bytes)");
	});

	test("streams multi-chunk binary bytes losslessly and records validated redirects", async () => {
		const chunks = [new Uint8Array([0, 255, 254, 128]), new Uint8Array([13, 10, 0, 193])];
		const url = serve(request => {
			if (new URL(request.url).pathname === "/")
				return new Response(null, { status: 302, headers: { Location: "/file" } });
			let index = 0;
			return new Response(
				new ReadableStream({
					pull(controller) {
						const chunk = chunks[index++];
						if (chunk) controller.enqueue(chunk);
						else controller.close();
					},
				}),
				{
					headers: {
						"Content-Type": "application/octet-stream; charset=windows-1252",
						"Set-Cookie": "private=secret",
					},
				},
			);
		});
		const validated: string[] = [];
		const path = await destination();
		const result = await downloadPage(url, path, {
			validateUrl: async target => {
				validated.push(target);
			},
		});
		expect(await readFile(path)).toEqual(Buffer.concat(chunks));
		expect(validated).toEqual([url, `${url}file`]);
		expect(result.requestUrl).toBe(url);
		expect(result.finalUrl).toBe(`${url}file`);
		expect(result.contentType).toBe("application/octet-stream");
		expect(result.rawContentType).toBe("application/octet-stream; charset=windows-1252");
		expect(result.headers["set-cookie"]).toBeUndefined();
		expect(result.attempts[1]?.headers?.["set-cookie"]).toBeUndefined();
	});

	test("rejects redirect destinations before requesting them and does not retry policy errors", async () => {
		const requested: string[] = [];
		const url = serve(request => {
			requested.push(new URL(request.url).pathname);
			return new Response("redirect body", { status: 302, headers: { Location: "/unsafe" } });
		});
		const path = await destination();
		let failure: unknown;
		try {
			await downloadPage(url, path, {
				validateUrl: async target => {
					if (target.endsWith("/unsafe")) throw new Error("unsafe destination");
				},
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(PageDownloadError);
		expect((failure as Error).message).toBe("unsafe destination");
		expect(requested).toEqual(["/"]);
		expect(await stat(path).catch(() => null)).toBeNull();
	});

	test("incomplete response streams never publish a destination", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new Uint8Array([255, 0, 128]));
							},
							pull(controller) {
								controller.error(new Error("connection interrupted"));
							},
						}),
					),
				{ preconnect: nativeFetch.preconnect },
			),
		);
		const path = await destination();
		try {
			await expect(downloadPage("https://example.com/file", path)).rejects.toThrow("connection interrupted");
			expect(await stat(path).catch(() => null)).toBeNull();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("abort interrupts a pending streamed body without retrying or publishing", async () => {
		const controller = new AbortController();
		let started!: () => void;
		const firstChunk = new Promise<void>(resolve => {
			started = resolve;
		});
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () =>
					new Response(
						new ReadableStream({
							start(stream) {
								stream.enqueue(new Uint8Array([1, 2, 255]));
								started();
							},
						}),
					),
				{ preconnect: nativeFetch.preconnect },
			),
		);
		const path = await destination();
		try {
			const result = downloadPage("https://example.com/file", path, { signal: controller.signal });
			await firstChunk;
			controller.abort();
			await expect(result).rejects.toBeInstanceOf(PageDownloadError);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(await stat(path).catch(() => null)).toBeNull();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("native text retains bot rotation, ordinary error handling, 429 same-UA retry and charset decoding", async () => {
		const seen = new Map<string, string[]>();
		const url = serve(request => {
			const path = new URL(request.url).pathname;
			const agents = seen.get(path) ?? [];
			agents.push(request.headers.get("user-agent") ?? "");
			seen.set(path, agents);
			if (path === "/ordinary") return new Response("forbidden", { status: 403 });
			if (agents.length === 1 && path === "/bot") return new Response("Cloudflare challenge", { status: 403 });
			if (agents.length === 1 && path === "/rate")
				return new Response("slow down", { status: 429, headers: { "Retry-After": "0" } });
			return new Response(new Uint8Array([99, 97, 102, 233]), {
				headers: { "Content-Type": "text/plain; charset=windows-1252" },
			});
		});
		expect((await loadPage(`${url}ordinary`)).ok).toBe(false);
		expect(seen.get("/ordinary")).toHaveLength(1);
		expect((await loadPage(`${url}bot`)).content).toBe("café");
		expect(seen.get("/bot")?.[0]).not.toBe(seen.get("/bot")?.[1]);
		expect((await loadPage(`${url}rate`)).content).toBe("café");
		expect(seen.get("/rate")).toEqual(["curl/8.0", "curl/8.0"]);
	});

	test("download diagnostics retain complete non-UTF8 error bodies and retry policy", async () => {
		const payload = Buffer.concat([
			Buffer.from("ordinary failure"),
			Buffer.from([255, 0, 128]),
			Buffer.alloc(100_000, 65),
		]);
		const url = serve(
			() =>
				new Response(payload, {
					status: 403,
					headers: { "X-Api-Key": "secret", "Content-Type": "application/octet-stream" },
				}),
		);
		const path = await destination();
		try {
			await downloadPage(url, path);
			throw new Error("download unexpectedly succeeded");
		} catch (error) {
			expect(error).toBeInstanceOf(PageDownloadError);
			const attempts = (error as PageDownloadError).attempts;
			expect(attempts).toHaveLength(1);
			expect(Buffer.from(attempts[0]!.body!.data, "base64")).toEqual(payload);
			expect(attempts[0]!.headers!["x-api-key"]).toBeUndefined();
		}
	});
});

test("download shares bot rotation and same-UA 429 retry while retaining rejected bodies", async () => {
	const agents: string[] = [];
	const url = serve(request => {
		agents.push(request.headers.get("user-agent") ?? "");
		if (agents.length === 1) return new Response("Cloudflare challenge", { status: 403 });
		if (agents.length === 2) return new Response("rate limit", { status: 429, headers: { "Retry-After": "0" } });
		return new Response(new Uint8Array([255, 128, 0]));
	});
	const path = await destination();
	const result = await downloadPage(url, path);
	expect(await readFile(path)).toEqual(Buffer.from([255, 128, 0]));
	expect(agents).toEqual([
		"curl/8.0",
		"Mozilla/5.0 (compatible; TextBot/1.0)",
		"Mozilla/5.0 (compatible; TextBot/1.0)",
	]);
	expect(result.attempts.map(attempt => attempt.status)).toEqual([403, 429, 200]);
	expect(Buffer.from(result.attempts[1]!.body!.data, "base64").toString()).toBe("rate limit");
	expect(await readdir(dirname(path))).toEqual(["original.bin"]);
});

test("caller headers remain compatible for text and complete binary acquisition", async () => {
	const url = serve(request => {
		if (request.headers.get("user-agent") !== "custom-client" || request.headers.get("accept") !== "text/plain") {
			return new Response("wrong negotiation", { status: 400 });
		}
		return new Response("abcdefgh");
	});
	const result = await loadPage(url, {
		headers: { "User-Agent": "custom-client", Accept: "text/plain" },
	});
	expect(result.ok).toBe(true);
	expect(result.content).toBe("abcdefgh");
	const path = await destination();
	await downloadPage(url, path, { headers: { "User-Agent": "custom-client", Accept: "text/plain" } });
	expect(await readFile(path, "utf8")).toBe("abcdefgh");
});

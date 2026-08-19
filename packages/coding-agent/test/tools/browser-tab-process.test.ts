import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { getTabsMapForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

function makeSession(): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "browser.headless": true }),
	};
}

function createBrowserHost() {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown) =>
		prelude.invoke(parameters, { session, toolCallId: "browser-tab-process-test" });
}

async function waitForCondition(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for browser lifecycle condition");
		await Bun.sleep(10);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tab process", () => {
	it("runs each Puppeteer tab in a child process", async () => {
		const invokeBrowser = createBrowserHost();
		const name = `process-tab-${process.pid}`;

		try {
			await invokeBrowser({
				action: "open",
				name,
				url: "data:text/html,<script>globalThis.__ompMainWorld = 42</script>",
			});
			const tabSession = getTabsMapForTest().get(name);
			if (tabSession?.backend !== "worker") throw new Error("Browser tab was not created");
			expect(tabSession.worker.mode).toBe("process");

			const result = await invokeBrowser({
				action: "run",
				name,
				code: "return await tab.evaluate(() => globalThis.__ompMainWorld);",
			});
			expect(result.details).toMatchObject({ value: 42 });
		} finally {
			await invokeBrowser({ action: "close", name, kill: true });
		}
		expect(getTabsMapForTest().has(name)).toBe(false);
	}, 30_000);

	it("contains a clean child exit and permits a fresh tab", async () => {
		const invokeBrowser = createBrowserHost();
		const name = `process-exit-${process.pid}`;

		try {
			await invokeBrowser({
				action: "open",
				name,
				timeout: 45,
				url: "data:text/html,<h1>before crash</h1>",
			});
			const crash = invokeBrowser({
				action: "run",
				name,
				timeout: 10,
				code: `
					if (!Bun.argv.includes("__omp_worker_tab_process")) {
						throw new Error("Browser tab runtime is not process-isolated");
					}
					process.exit(0);
				`,
			});
			await expect(crash).rejects.toThrow("browser tab worker exited with code 0");

			await waitForCondition(() => !getTabsMapForTest().has(name));
			await invokeBrowser({
				action: "open",
				name,
				timeout: 45,
				url: "data:text/html,<h1>after crash</h1>",
			});
			const followup = await invokeBrowser({
				action: "run",
				name,
				code: "return await tab.evaluate(() => document.querySelector('h1')?.textContent);",
			});
			expect(followup.details).toMatchObject({ value: "after crash" });
		} finally {
			await invokeBrowser({ action: "close", name, kill: true });
		}
	}, 120_000);

	it("returns completed work when cleanup fails and recycles the tab", async () => {
		const invokeBrowser = createBrowserHost();
		const name = `cleanup-recovery-${process.pid}`;
		const url = "data:text/html,<title>cleanup recovery</title>";

		try {
			await invokeBrowser({ action: "open", name, url });
			const result = await invokeBrowser({
				action: "run",
				name,
				code: `
					await page.setRequestInterception(true);
					page.setRequestInterception = async () => {
						throw new Error("simulated cleanup failure");
					};
					return "completed";
				`,
			});
			expect(result.details).toMatchObject({ value: "completed" });

			const followup = await invokeBrowser({
				action: "run",
				name,
				code: "return tab.url();",
			});
			expect(followup.details).toMatchObject({ value: url });
		} finally {
			await invokeBrowser({ action: "close", name, kill: true });
		}
	}, 30_000);
});

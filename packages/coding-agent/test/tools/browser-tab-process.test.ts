import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { BrowserTool } from "@oh-my-pi/pi-coding-agent/tools/browser";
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

async function waitForCondition(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for browser lifecycle condition");
		await Bun.sleep(10);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tab process", () => {
	it("runs each Puppeteer tab in a child process", async () => {
		const tool = new BrowserTool(makeSession());
		const name = `process-tab-${process.pid}`;

		try {
			await tool.execute("open", {
				action: "open",
				name,
				url: "data:text/html,<script>globalThis.__ompMainWorld = 42</script>",
			});
			const tabSession = getTabsMapForTest().get(name);
			if (tabSession?.backend !== "worker") throw new Error("Browser tab was not created");
			expect(tabSession.worker.mode).toBe("process");

			const result = await tool.execute("run", {
				action: "run",
				name,
				code: "return await tab.evaluate(() => globalThis.__ompMainWorld);",
			});
			expect(result.content).toEqual([{ type: "text", text: "42" }]);
		} finally {
			await tool.execute("close", { action: "close", name, kill: true });
		}
		expect(getTabsMapForTest().has(name)).toBe(false);
	}, 30_000);

	it("contains a clean child exit and permits a fresh tab", async () => {
		const tool = new BrowserTool(makeSession());
		const name = `process-exit-${process.pid}`;

		try {
			await tool.execute("open", {
				action: "open",
				name,
				timeout: 45,
				url: "data:text/html,<h1>before crash</h1>",
			});
			const crash = tool.execute("run", {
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
			await tool.execute("reopen", {
				action: "open",
				name,
				timeout: 45,
				url: "data:text/html,<h1>after crash</h1>",
			});
			const followup = await tool.execute("followup", {
				action: "run",
				name,
				code: "return await tab.evaluate(() => document.querySelector('h1')?.textContent);",
			});
			expect(followup.content).toEqual([{ type: "text", text: "after crash" }]);
		} finally {
			await tool.execute("close", { action: "close", name, kill: true });
		}
	}, 120_000);

	it("contains malformed IPC and permits a fresh tab", async () => {
		const tool = new BrowserTool(makeSession());
		const name = `malformed-ipc-${process.pid}`;

		try {
			await tool.execute("open", {
				action: "open",
				name,
				url: "data:text/html,<h1>before malformed IPC</h1>",
			});
			const malformed = tool.execute("run", {
				action: "run",
				name,
				timeout: 1,
				code: `
					const { writeSync } = await import("node:fs");
					writeSync(3, Buffer.from([2, 4, 0, 0, 0, 0xde, 0xad, 0xbe, 0xef]));
					return "unreachable";
				`,
			});
			await expect(malformed).rejects.toThrow(
				/Browser (?:code execution hung past grace; tab killed|tab process crashed)/,
			);

			await waitForCondition(() => !getTabsMapForTest().has(name));
			await tool.execute("reopen", {
				action: "open",
				name,
				url: "data:text/html,<h1>after malformed IPC</h1>",
			});
			const followup = await tool.execute("followup", {
				action: "run",
				name,
				code: "return await tab.evaluate(() => document.querySelector('h1')?.textContent);",
			});
			expect(followup.content).toEqual([{ type: "text", text: "after malformed IPC" }]);
		} finally {
			await tool.execute("close", { action: "close", name, kill: true });
		}
	}, 90_000);

	it("returns completed work when cleanup fails and recycles the tab", async () => {
		const tool = new BrowserTool(makeSession());
		const name = `cleanup-recovery-${process.pid}`;
		const url = "data:text/html,<title>cleanup recovery</title>";

		try {
			await tool.execute("open", { action: "open", name, url });
			const result = await tool.execute("run", {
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
			expect(result.content).toEqual([{ type: "text", text: "completed" }]);

			const followup = await tool.execute("run", {
				action: "run",
				name,
				code: "return tab.url();",
			});
			expect(followup.content).toEqual([{ type: "text", text: url }]);
		} finally {
			await tool.execute("close", { action: "close", name, kill: true });
		}
	}, 30_000);
});

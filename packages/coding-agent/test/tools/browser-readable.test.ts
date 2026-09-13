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
		expect(result?.text).toContain("stores output only when you opt in");
		expect(result?.contentLength).toBe(result?.markdown?.length);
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
		expect(result?.markdown).toContain("Build once, run in many places");
		expect(result?.contentLength).toBe(result?.text?.length);
	});

	it("preserves a dated valuation paragraph between section headings", async () => {
		const valuation = "Net asset value: $338.50. Valuation date: September 11, 2026.";
		const html = `<!doctype html><html>
			<head><title>Fund report</title><meta name="author" content="Research team"></head>
			<body><article>
				<h1>Fund report</h1>
				<p>This report describes the portfolio valuation and its largest holdings.</p>
				<h2>Valuation</h2>
				<p>${valuation}</p>
				<h2>Holdings</h2>
				<table><thead><tr><th>Asset</th><th>Weight</th></tr></thead>
					<tbody><tr><td>Cash</td><td>12%</td></tr></tbody></table>
			</article></body></html>`;

		const result = await extractReadableFromHtml(html, "https://example.com/report", "markdown");

		expect(result?.markdown).toContain(valuation);
		expect(result?.text).toContain(valuation);
		expect(result?.markdown).toMatch(/\|\s*Asset\s*\|\s*Weight\s*\|/);
		expect(result?.markdown).toMatch(/\|\s*Cash\s*\|\s*12%\s*\|/);
	});

	it("preserves dated prose adjacent to the title", async () => {
		const announcement = "The museum opens its new sculpture garden on September 11, 2026.";
		const html = `<!doctype html><html>
			<head><title>Museum expansion</title><meta name="author" content="Museum staff"></head>
			<body><article>
				<h1>Museum expansion</h1>
				<p>${announcement}</p>
				<p>Published: September 10, 2026</p>
				<h2>Visitor information</h2>
				<p>The garden connects the main gallery to an outdoor space for public exhibitions.</p>
			</article></body></html>`;

		const result = await extractReadableFromHtml(html, "https://example.com/museum", "text");

		expect(result?.text).toContain(announcement);
		expect(result?.markdown).toContain(announcement);
	});

	it("preserves widget dates and six-column holdings with their corresponding values", async () => {
		const html = `<!doctype html><html>
			<head><title>BWET fund data</title></head>
			<body><main>
				<h1>BWET fund data</h1>
				<h2>Fund Overview</h2>
				<p>The Breakwave Tanker Shipping ETF (BWET) is an exchange-traded fund (ETF) designed to reflect the daily price movements of indices that track the future cost of transporting crude oil. BWET offers investors unlevered exposure to oil tanker futures without the need for a futures account.</p>
				<ul>
					<li>The first and only freight futures exchange-traded product exclusively focused on crude oil tanker freight rates.</li>
					<li>Strives to profit from increases in oil freight futures beyond what is already priced in the market.</li>
					<li>A pure play exposure to crude oil tanker shipping, an instrumental part of the global energy commodity market, uncorrelated to other major assets.</li>
				</ul>
				<h2>Holdings</h2>
				<div class="data-as-of-widget loaded" data-fund="BWET" data-type="holdings">
					<span class="data-as-of-label">Data as of</span>
					<span class="data-as-of-date">09/14/2026</span>
				</div>
				<div class="amplify-top-holdings-table">
					<div class="amplify-top-holdings-table__wrapper">
						<table class="amplify-top-holdings-table__table">
							<thead><tr>
								<th class="col-name">Name</th><th class="col-ticker">Ticker</th>
								<th class="col-weight">Market Value (%)</th><th class="col-cusip">CUSIP</th>
								<th class="col-shares">Lots</th><th class="col-value">Market Value ($)</th>
							</tr></thead>
							<tbody><tr>
								<td class="col-name">TD3C FFA 270kt Middle East Gulf to China USD/MT M Oct 26</td>
								<td class="col-ticker">DD3CM V26 INDEX</td>
								<td class="col-weight">25.24%</td><td class="col-cusip">DD3CM V26</td>
								<td class="col-shares">357</td><td class="col-value">$72,014,040</td>
							</tr></tbody>
						</table>
					</div>
				</div>
				<h2>Daily NAV</h2>
				<div class="data-as-of-widget loaded" data-fund="BWET" data-type="daily">
					<span class="data-as-of-label">Data as of</span>
					<span class="data-as-of-date">09/11/2026</span>
				</div>
				<div class="amplify-previous-day-price-table" data-fund="BWET" data-mode="nav">
					<table class="fund-info-table">
						<thead><tr><th colspan="2"><strong>Previous Day's NAV</strong></th></tr></thead>
						<tbody><tr><td><strong>Net Asset Value:</strong></td><td>$722.07</td></tr></tbody>
					</table>
				</div>
				<h2>Important Risk Information</h2>
				<p>The Fund invests solely in Freight Futures. Such concentration may result in a high degree of volatility in the net asset value of the Fund under specific market conditions and over time. Futures are speculative, and the value of the Shares of the Fund relates directly to the value of, and realized profit or loss from, the Freight Futures and other assets held by the Fund, and fluctuations in price could materially affect the Fund’s shares.</p>
				<p>Investments in freight futures typically fluctuate in value with changes in spot charter rates. Charter rates for tanker vessels are volatile and although they have increased from historically low levels, there is no guarantee that shipping rates for crude and refined products will remain at such elevated levels. The Fund will not take defensive positions to protect against declining freight rates, which could cause a decline to the value of the Fund’s shares.</p>
			</main></body></html>`;

		const result = await extractReadableFromHtml(html, "https://example.com/fund", "markdown");

		expect(result?.markdown).toMatch(
			/\|\s*Name\s*\|\s*Ticker\s*\|\s*Market Value \(%\)\s*\|\s*CUSIP\s*\|\s*Lots\s*\|\s*Market Value \(\$\)\s*\|/,
		);
		expect(result?.markdown).toMatch(
			/\|\s*TD3C FFA 270kt Middle East Gulf to China USD\/MT M Oct 26\s*\|\s*DD3CM V26 INDEX\s*\|\s*25\.24%\s*\|\s*DD3CM V26\s*\|\s*357\s*\|\s*\$72,014,040\s*\|/,
		);
		expect(result?.text).toMatch(
			/TD3C FFA 270kt Middle East Gulf to China USD\/MT M Oct 26\s*DD3CM V26 INDEX\s*25\.24%\s*DD3CM V26\s*357\s*\$72,014,040/,
		);
		for (const content of [result?.markdown, result?.text]) {
			expect(content).toMatch(/Holdings\s*Data as of\s*09\/14\/2026[\s\S]*DD3CM V26 INDEX[\s\S]*\$72,014,040/);
			expect(content).toMatch(/Daily NAV\s*Data as of\s*09\/11\/2026[\s\S]*Net Asset Value:[\s\S]*\$722\.07/);
		}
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

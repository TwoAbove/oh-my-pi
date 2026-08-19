import { describe, expect, it } from "bun:test";
import { buildAnthropicCompat } from "../src/compat/anthropic";
import type { ModelSpec } from "../src/types";

function spec(id: string, supportsNativeCompaction?: boolean): ModelSpec<"anthropic-messages"> {
	return {
		api: "anthropic-messages",
		id,
		name: id,
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8192,
		contextWindow: 200_000,
		...(supportsNativeCompaction === undefined ? {} : { compat: { supportsNativeCompaction } }),
	};
}

const supportedIds = [
	"claude-fable-5",
	"claude-mythos-5",
	"claude-mythos-preview",
	"claude-opus-5",
	"claude-opus-4-8",
	"claude-opus-4-7",
	"claude-opus-4-6",
	"claude-sonnet-5",
	"claude-sonnet-4-6",
];

describe("Anthropic native compaction capability", () => {
	it("enables only the exact supported model ids", () => {
		for (const id of supportedIds) {
			expect(buildAnthropicCompat(spec(id)).supportsNativeCompaction).toBe(true);
		}
		for (const id of [
			"claude-sonnet-4-5",
			"anthropic/claude-sonnet-4-6",
			"claude-sonnet-4-6-20260812",
			"CLAUDE-SONNET-4-6",
		]) {
			expect(buildAnthropicCompat(spec(id)).supportsNativeCompaction).toBe(false);
		}
	});

	it("honors sparse compat overrides", () => {
		expect(buildAnthropicCompat(spec("claude-sonnet-4-6", false)).supportsNativeCompaction).toBe(false);
		expect(buildAnthropicCompat(spec("custom-claude", true)).supportsNativeCompaction).toBe(true);
	});
});

import { describe, expect, it } from "bun:test";
import { resolveModelPolicy } from "../src/compat/resolve";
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
			expect(resolveModelPolicy(spec(id)).compat.supportsNativeCompaction).toBe(true);
		}
		for (const id of [
			"claude-sonnet-4-5",
			"anthropic/claude-sonnet-4-6",
			"claude-sonnet-4-6-20260812",
			"CLAUDE-SONNET-4-6",
		]) {
			expect(resolveModelPolicy(spec(id)).compat.supportsNativeCompaction).toBe(false);
		}
	});

	it("honors sparse compat overrides", () => {
		expect(resolveModelPolicy(spec("claude-sonnet-4-6", false)).compat.supportsNativeCompaction).toBe(false);
		expect(resolveModelPolicy(spec("custom-claude", true)).compat.supportsNativeCompaction).toBe(true);
	});
});

import type { Model, ProviderPayload } from "@oh-my-pi/pi-ai";
import { resolveAnthropicBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";

export const ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY = "anthropicNativeCompaction";
export const ANTHROPIC_NATIVE_COMPACTION_TRIGGER_TOKENS = 50_000;

export interface AnthropicNativeCompactionPreserveData {
	provider: string;
	model: string;
	content: string;
	encryptedContent: string | null;
}

function supportsAnthropicNativeCompaction(model: Model): boolean {
	if (model.api !== "anthropic-messages") return false;
	const anthropicModel = model as Model<"anthropic-messages">;
	return (
		anthropicModel.compat.supportsNativeCompaction &&
		anthropicModel.compat.supportsContextManagement !== false &&
		isOfficialAnthropicApiUrl(resolveAnthropicBaseUrl(anthropicModel))
	);
}

export function shouldUseAnthropicNativeCompaction(candidate: Model, activeModel: Model = candidate): boolean {
	return (
		supportsAnthropicNativeCompaction(candidate) &&
		supportsAnthropicNativeCompaction(activeModel) &&
		candidate.provider === activeModel.provider &&
		candidate.id === activeModel.id
	);
}

export function getPreservedAnthropicNativeCompactionData(
	preserveData: Record<string, unknown> | undefined,
): AnthropicNativeCompactionPreserveData | undefined {
	const candidate = preserveData?.[ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY];
	if (!candidate || typeof candidate !== "object") return undefined;
	const { provider, model, content, encryptedContent } = candidate as Record<string, unknown>;
	if (typeof provider !== "string" || provider.length === 0) return undefined;
	if (typeof model !== "string" || model.length === 0) return undefined;
	if (typeof content !== "string" || content.trim().length === 0) return undefined;
	if (encryptedContent !== null && typeof encryptedContent !== "string") return undefined;
	return { provider, model, content, encryptedContent };
}

export function getAnthropicNativeCompactionPayloadData(
	payload: ProviderPayload | undefined,
): AnthropicNativeCompactionPreserveData | undefined {
	if (
		payload?.type !== "anthropicCompactionHistory" ||
		typeof payload.provider !== "string" ||
		payload.provider.length === 0 ||
		typeof payload.model !== "string" ||
		payload.model.length === 0 ||
		typeof payload.content !== "string" ||
		payload.content.trim().length === 0 ||
		(payload.encryptedContent !== null && typeof payload.encryptedContent !== "string")
	) {
		return undefined;
	}
	return {
		provider: payload.provider,
		model: payload.model,
		content: payload.content,
		encryptedContent: payload.encryptedContent,
	};
}

export function anthropicNativeCompactionPayload(data: AnthropicNativeCompactionPreserveData): ProviderPayload {
	return {
		type: "anthropicCompactionHistory",
		provider: data.provider,
		model: data.model,
		content: data.content,
		encryptedContent: data.encryptedContent,
	};
}

export function withAnthropicNativeCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
	data: AnthropicNativeCompactionPreserveData | undefined,
): Record<string, unknown> | undefined {
	if (data) {
		return { ...(preserveData ?? {}), [ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY]: data };
	}
	if (!preserveData || !(ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY in preserveData)) return preserveData;
	const { [ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY]: _removed, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

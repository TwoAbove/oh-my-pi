import { afterEach } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./agent-session-setup";

const authStorages: AuthStorage[] = [];

afterEach(() => {
	for (const storage of authStorages) storage.close();
	authStorages.length = 0;
});

type TestToolContext = AgentToolContext & { settings: Settings };

export function createTestToolContext(overrides: Partial<AgentToolContext> = {}): TestToolContext {
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(authStorage),
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort() {},
		...overrides,
		settings: overrides.settings ?? Settings.isolated(),
	};
}

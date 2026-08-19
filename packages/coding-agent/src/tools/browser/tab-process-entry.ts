import type { Transport, WorkerInbound, WorkerOutbound } from "./tab-protocol";
import { WorkerCore } from "./tab-worker";

/** Start one browser tab runtime inside a subprocess IPC transport. */
export function startTabProcess(transport: {
	send(message: WorkerOutbound): void;
	onMessage(handler: (message: WorkerInbound) => void): () => void;
}): void {
	const processTransport: Transport = {
		send: message => transport.send(message as WorkerOutbound),
		onMessage: handler => transport.onMessage(message => handler(message)),
		// The parent owns process lifetime and kills the subprocess after the
		// WorkerCore `closed` acknowledgement has crossed IPC.
		close: () => {},
	};
	new WorkerCore(processTransport, true);
}

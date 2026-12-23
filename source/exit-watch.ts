// When the agent of a pane has ended, however often it was started there.

import type {TerminalStatusEvent} from './program-status.ts';
import {terminalFront, type TerminalFront} from './process-tree.ts';

const CHECK_AFTER_MS = 250;

export type ExitWatchDeps = {
	/** The pane's first process: the launch wrapper, then the login shell it becomes. */
	pid(): number;
	/**
	 * An agent started again by hand has ended. The pane's monitor takes it as
	 * the wrapper's mark, and passes that on to `event` as any other.
	 */
	onExit(): void;
	timers: {after(ms: number, run: () => void): () => void};
	front?: (pid: number) => Promise<TerminalFront | undefined>;
};

/**
 * The launch wrapper marks the end of the agent it ran (OSC 133;A), then
 * becomes the login shell. An agent started from that shell ends without a
 * mark, but it had a process group of its own in front, so the shell being in
 * front again is its end. The shell takes the terminal back before it draws
 * its prompt, so checking a moment after output misses no exit and leaves a
 * quiet pane alone.
 *
 * The pane's process in front is not always the shell at its prompt. A shell
 * without job control (`set +m`) stays in front of the agent it runs, and an
 * agent started with `exec` replaces the shell. So it only counts while it
 * runs what it ran behind another group.
 */
export class ExitWatch {
	/** The agent ended, and nothing has reported since. */
	atShell = false;
	private wrapperDone = false;
	/** What the pane's process ran while another group was in front. */
	private shell: string | undefined;
	private stopped = false;
	private cancelCheck: (() => void) | undefined;

	constructor(private readonly deps: ExitWatchDeps) {}

	event(type: TerminalStatusEvent['type']): void {
		if (type === 'prompt') {
			this.atShell = true;
			this.wrapperDone = true;
		} else if (type === 'report' && this.atShell) {
			this.atShell = false;
			// Now, while an agent that ends at once is still in front.
			void this.check();
		}
	}

	/** The pane printed something, and its events are in. */
	output(): void {
		if (!this.wrapperDone || this.atShell || this.stopped || this.cancelCheck)
			return;
		this.cancelCheck = this.deps.timers.after(CHECK_AFTER_MS, () => {
			this.cancelCheck = undefined;
			void this.check();
		});
	}

	stop(): void {
		this.stopped = true;
		this.cancelCheck?.();
	}

	private async check(): Promise<void> {
		const pid = this.deps.pid();
		const front = await (this.deps.front ?? terminalFront)(pid);
		if (!front) return;
		if (front.group !== pid) this.shell = front.program;
		else if (front.program === this.shell && !this.atShell && !this.stopped)
			this.deps.onExit();
	}
}

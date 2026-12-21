// The TUI's side of the automations child: started while the config has
// automations, started again when it ends, and let go when the TUI quits by
// closing its stdin, so it ends its scripts before it exits.

import {createLogger} from './logger.ts';
import {
	parseAutomationEvent,
	type AutomationEvent,
} from './automation-events.ts';
import type {PappardelleConfig} from './config.ts';
import {listPartnerAgents} from './partner-agents.ts';
import {restartBackoff} from './restart-backoff.ts';
import {selfLaunchArgs} from './runtime.ts';
import {processFailure, startProcess, textChunks} from './subprocess.ts';

const log = createLogger('automations');

const RESPAWN = {initialMs: 5000, maxMs: 60_000, resetAfterMs: 60_000};

export type AutomationsChild = {
	/** Closes its stdin and lets it end on its own; never waits for it. */
	stop(): void;
};

export function hasAutomations(config: PappardelleConfig | null): boolean {
	return listPartnerAgents(config).some(
		agent => (agent.automations?.length ?? 0) > 0,
	);
}

export function keepAutomationsChild(options: {
	cwd: string;
	onEvent: (event: AutomationEvent) => void;
}): AutomationsChild {
	let stopped = false;
	let child: Bun.Subprocess<'pipe', 'pipe', 'ignore'> | null = null;
	const backoff = restartBackoff(RESPAWN);

	const follow = async (output: ReadableStream<Uint8Array>) => {
		let partial = '';
		for await (const chunk of textChunks(output)) {
			const lines = (partial + chunk).split('\n');
			partial = lines.pop()!;
			for (const line of lines) {
				if (stopped || !line.trim()) continue;
				const event = parseAutomationEvent(line);
				if (event) options.onEvent(event);
				else log.warn(`Ignored a line from the automations child: ${line}`);
			}
		}
	};

	const again = (started: number, why: string) => {
		if (stopped) return;
		const wait = backoff.delay(Date.now() - started);
		log.warn(`Automations ${why}; starting them again in ${wait / 1000}s`);
		setTimeout(() => {
			if (!stopped) start();
		}, wait).unref();
	};

	const start = () => {
		const started = Date.now();
		const launched = startProcess(
			process.execPath,
			[...selfLaunchArgs(), 'tui', 'automations'],
			{cwd: options.cwd, stdin: 'pipe', stdout: 'pipe'},
		);
		if (launched.kind !== 'started') {
			again(started, `could not start: ${processFailure(launched)}`);
			return;
		}

		const next = launched.process;
		child = next;
		void Promise.all([
			next.exited,
			follow(next.stdout).catch(() => undefined),
		]).then(() => {
			if (child === next) child = null;
			again(started, `ended (${next.signalCode ?? next.exitCode})`);
		});
	};

	start();
	return {
		stop() {
			stopped = true;
			if (!child) return;
			void child.stdin.end();
			child.unref();
		},
	};
}

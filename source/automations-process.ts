// The TUI's side of the automations child: started while the config has
// automations, started again when it ends, and let go when the TUI quits by
// closing its stdin, so it ends its scripts before it exits.

import {LineReader} from './line-socket.ts';
import {createLogger} from './logger.ts';
import {
	parseAutomationEvent,
	type AutomationEvent,
} from './automation-events.ts';
import type {PappardelleConfig} from './config.ts';
import {listPartnerAgents} from './partner-agents.ts';
import {restartBackoff} from './restart-backoff.ts';
import {selfLaunchArgs} from './runtime.ts';
import {processFailure, startProcess} from './subprocess.ts';

const log = createLogger('automations');

const RESPAWN = {initialMs: 5000, maxMs: 60_000, resetAfterMs: 60_000};

type OutputReader = ReadableStreamDefaultReader<Uint8Array>;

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
	let child: {
		process: Bun.Subprocess<'pipe', 'pipe', 'ignore'>;
		output: OutputReader;
	} | null = null;
	const backoff = restartBackoff(RESPAWN);

	const raised = new Set<string>();

	const onLine = (line: string) => {
		if (stopped || !line.trim()) return;
		const event = parseAutomationEvent(line);
		if (!event) {
			log.warn(`Ignored a line from the automations child: ${line}`);
			return;
		}

		if (event.kind === 'raise') raised.add(event.line);
		if (event.kind === 'dismiss') raised.delete(event.line);
		options.onEvent(event);
	};

	const follow = async (reader: OutputReader) => {
		const lines = new LineReader();
		const decoder = new TextDecoder();
		for (;;) {
			const {done, value} = await reader.read();
			if (done) return;
			for (const line of lines.feed(decoder.decode(value, {stream: true})))
				onLine(line);
		}
	};

	// The next child knows nothing of the lines this one raised.
	const dismissRaised = () => {
		for (const line of raised) options.onEvent({kind: 'dismiss', line});
		raised.clear();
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
		const output = next.stdout.getReader();
		child = {process: next, output};
		void Promise.all([next.exited, follow(output).catch(() => undefined)]).then(
			() => {
				child = null;
				if (!stopped) dismissRaised();
				again(started, `ended (${next.signalCode ?? next.exitCode})`);
			},
		);
	};

	start();
	return {
		stop() {
			stopped = true;
			if (!child) return;
			void child.process.stdin.end();
			child.process.unref();
			// A read still waiting would hold the TUI up until the child has ended.
			void child.output.cancel();
		},
	};
}

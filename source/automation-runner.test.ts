import {expect, test} from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {
	AutomationRunner,
	cutOutput,
	failureText,
	scriptEnv,
	type AutomationOutput,
	type ScriptSpec,
} from './automation-runner.ts';
import type {PappardelleConfig} from './config.ts';
import {RAN_MARKER} from './partner-agents.ts';
import type {AutomationConfig} from './partner-automations.ts';
import type {ProcessOutcome} from './subprocess.ts';

const MINUTE = 60_000;
// A Monday, 10:00 local.
const START = new Date('2026-12-21T10:00:00').getTime();

const config = (automations: Record<string, AutomationConfig[]>) =>
	({
		agents: Object.fromEntries(
			Object.entries(automations).map(([name, list]) => [
				name,
				{automations: list},
			]),
		),
	}) as unknown as PappardelleConfig;

const ABORTED: ProcessOutcome = {
	kind: 'signaled',
	signal: 'SIGTERM',
	stdout: '',
	stderr: '',
};

type Pending = {
	spec: ScriptSpec;
	timeoutMs: number;
	signal: AbortSignal;
	finish: (outcome: ProcessOutcome) => void;
};

type Stream = {
	spec: ScriptSpec;
	line: (text: string) => void;
	end: (end: ProcessOutcome) => void;
	stopped: boolean;
};

function harness(lastRun?: number) {
	const home = tempDir('automation-runner-');
	let now = START;
	const runs: Pending[] = [];
	const streams: Stream[] = [];
	const outputs: AutomationOutput[] = [];
	const rail = new Set<string>();
	const last = new Map<string, number>();
	const failures = new Map<string, string>();
	if (lastRun !== undefined) last.set('reviewer/poll', lastRun);
	const runner = new AutomationRunner({
		repoName: 'repo',
		mainRoot: '/main',
		now: () => now,
		baseEnv: {PATH: '/bin', TMUX: '/tmp/tmux,1,0', PAPPARDELLE_SPACE: 'STA-1'},
		home,
		async runScheduled(spec, timeoutMs, signal) {
			return new Promise(resolve => {
				runs.push({spec, timeoutMs, signal, finish: resolve});
			});
		},
		startLongLived(spec, onLine) {
			let end!: (value: ProcessOutcome) => void;
			const stream: Stream = {
				spec,
				line: onLine,
				end: value => end(value),
				stopped: false,
			};
			streams.push(stream);
			const ended = new Promise<ProcessOutcome>(resolve => {
				end = resolve;
			});
			return {
				ended,
				async stop() {
					stream.stopped = true;
					end(ABORTED);
				},
			};
		},
		output: output => outputs.push(output),
		raise: line => rail.add(line),
		dismiss: line => rail.delete(line),
		lastRuns: {
			get: key => last.get(key),
			set(key, at) {
				last.set(key, at);
			},
		},
		failures: {
			entries: () => [...failures],
			set(key, why) {
				failures.set(key, why);
			},
			delete(key) {
				failures.delete(key);
			},
		},
	});
	/** Waits for `done`, then gives what should not happen a moment to. */
	const settle = async (done?: () => boolean) => {
		if (done) await until(done, {what: done.toString()});
		for (let i = 0; i < 5; i++) await Bun.sleep(1);
	};

	/** A script starts only after reads and writes of its state folder. */
	const started = (count: {runs?: number; streams?: number}) => () =>
		runs.length >= (count.runs ?? 0) && streams.length >= (count.streams ?? 0);

	return {
		home,
		runner,
		runs,
		streams,
		outputs,
		rail,
		last,
		failures,
		settle,
		started,
		async advance(ms: number, done?: () => boolean) {
			await settle();
			now += ms;
			runner.tick();
			await settle(done);
		},
	};
}

const exited = (code: number, stdout = '', stderr = ''): ProcessOutcome => ({
	kind: 'exited',
	code,
	stdout,
	stderr,
});

const poll: AutomationConfig = {
	name: 'poll',
	run: 'scripts/poll.py',
	every: '5m',
};

test('a scheduled automation runs at once, then every interval, and skips a run while the last goes on', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [poll]}));
	await h.settle(h.started({runs: 1}));
	expect(h.runs).toHaveLength(1);
	expect(h.runs[0]!.spec.cwd).toBe('/main');
	expect(h.runs[0]!.timeoutMs).toBe(5 * MINUTE);
	expect(h.last.get('reviewer/poll')).toBe(START);

	await h.advance(5 * MINUTE);
	expect(h.runs).toHaveLength(1);

	h.runs[0]!.finish(exited(0));
	await h.advance(5 * MINUTE, h.started({runs: 2}));
	expect(h.runs).toHaveLength(2);
});

test('a run waits out what is left of its interval from the last run before a restart', async () => {
	const h = harness(START - MINUTE);
	h.runner.reconcile(config({reviewer: [poll]}));
	await h.settle();
	expect(h.runs).toHaveLength(0);
	await h.advance(4 * MINUTE - 1000);
	expect(h.runs).toHaveLength(0);
	await h.advance(1000, h.started({runs: 1}));
	expect(h.runs).toHaveLength(1);
});

test('outside its window a run waits for the window to open', async () => {
	const h = harness();
	h.runner.reconcile(
		config({reviewer: [{...poll, when: 'weekdays 11:00-12:00'}]}),
	);
	await h.settle();
	expect(h.runs).toHaveLength(0);
	await h.advance(59 * MINUTE);
	expect(h.runs).toHaveLength(0);
	await h.advance(MINUTE, h.started({runs: 1}));
	expect(h.runs).toHaveLength(1);
});

test('what a run prints is its output, nothing is sent for silence, and a long print is cut', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [poll]}));
	await h.settle(h.started({runs: 1}));
	h.runs[0]!.finish(exited(0, '  2 new comments on !42\n'));
	await h.advance(5 * MINUTE, h.started({runs: 2}));
	h.runs[1]!.finish(exited(0, '\n  \n'));
	await h.settle();
	expect(h.outputs).toEqual([
		{partner: 'reviewer', automation: 'poll', text: '2 new comments on !42'},
	]);
	expect(cutOutput('x'.repeat(20), 8)).toBe('xxxxxxxx\n[cut: 12 more bytes]');
});

test('a failed run shows on the rail until a run succeeds', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [poll]}));
	await h.settle(h.started({runs: 1}));
	h.runs[0]!.finish(exited(2, '', 'glab: 401 Unauthorized\n'));
	await h.settle();
	expect([...h.rail]).toEqual([
		'reviewer: automation poll failed (exit 2): glab: 401 Unauthorized',
	]);
	await h.advance(5 * MINUTE, h.started({runs: 2}));
	h.runs[1]!.finish({
		kind: 'timed-out',
		timeoutMs: 300_000,
		stdout: '',
		stderr: '',
	});
	await h.settle();
	expect([...h.rail]).toEqual([
		'reviewer: automation poll failed (timed out after 300s)',
	]);
	await h.advance(5 * MINUTE, h.started({runs: 3}));
	h.runs[2]!.finish(exited(0));
	await h.settle();
	expect(h.rail.size).toBe(0);
	expect(h.outputs).toEqual([]);
});

test('a failure is one plain line, whatever the script drew on its terminal', () => {
	const failed = (stderr: string) => failureText(exited(1, '', stderr));
	expect(failed('fatal: \u001B[1;31mlost\u001B[0m\n')).toBe(
		'exit 1: fatal: lost',
	);
	expect(failed('10%\r50%\rconnection\tlost\r\n\u001B[0m\n')).toBe(
		'exit 1: connection lost',
	);
	expect(failed('\n')).toBe('exit 1');
});

test('why a run failed is recorded until a run does well, whichever TUI it failed under', async () => {
	const h = harness();
	const inbox: AutomationConfig = {name: 'inbox', run: 'tail -F x'};
	h.failures.set('reviewer/poll', 'exit 1');
	h.failures.set('reviewer/inbox', 'exit 1');
	h.runner.reconcile(config({reviewer: [poll, inbox]}));
	await h.settle(h.started({runs: 1, streams: 1}));
	h.runs[0]!.finish(exited(0));
	await h.advance(MINUTE);
	expect(h.failures.size).toBe(0);

	h.streams[0]!.end(exited(1));
	await h.settle();
	expect(h.failures.size).toBe(0);
	await h.advance(1000, h.started({streams: 2}));
	h.streams[1]!.end(exited(3, '', 'boom\n'));
	await h.advance(4 * MINUTE, h.started({runs: 2}));
	h.runs[1]!.finish(exited(2, '', 'glab: 401 Unauthorized\n'));
	await h.settle();
	expect(Object.fromEntries(h.failures)).toEqual({
		'reviewer/poll': 'exit 2: glab: 401 Unauthorized',
		'reviewer/inbox': 'exit 3: boom',
	});
});

test('an edit or a removal drops a failure, and quitting keeps it', async () => {
	const h = harness();
	h.failures.set('reviewer/removed-while-no-tui-ran', 'exit 1');
	h.runner.reconcile(
		config({
			reviewer: [poll, {...poll, name: 'gone'}, {...poll, name: 'same'}],
		}),
	);
	await h.settle(h.started({runs: 3}));
	expect(h.failures.size).toBe(0);
	for (const run of h.runs) run.finish(exited(2));
	await h.settle();
	expect(h.failures.size).toBe(3);
	h.runner.reconcile(
		config({
			reviewer: [
				{...poll, every: '10m'},
				{...poll, name: 'same'},
			],
		}),
	);
	await h.settle();
	expect([...h.failures.keys()]).toEqual(['reviewer/same']);
	await h.runner.stop();
	expect([...h.failures.keys()]).toEqual(['reviewer/same']);
});

test('a script is on its first run until one has done well, and again once its state folder is deleted', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [poll]}));
	const firstRun = (index: number) =>
		h.runs[index]!.spec.env['PAPPARDELLE_AUTOMATION_FIRST_RUN'];
	await h.settle(h.started({runs: 1}));
	h.runs[0]!.finish(exited(1));
	await h.advance(5 * MINUTE, h.started({runs: 2}));
	const stateDir = h.runs[1]!.spec.env['PAPPARDELLE_AUTOMATION_STATE_DIR']!;
	h.runs[1]!.finish(exited(0));
	await h.settle(() => fs.existsSync(path.join(stateDir, RAN_MARKER)));
	await h.advance(5 * MINUTE, h.started({runs: 3}));
	h.runs[2]!.finish(exited(0));
	fs.rmSync(stateDir, {recursive: true});
	await h.advance(5 * MINUTE, h.started({runs: 4}));
	expect([0, 1, 2, 3].map(index => firstRun(index))).toEqual([
		'1',
		'1',
		undefined,
		'1',
	]);
});

test('a long-lived script is on its first run until it has stayed up for a minute', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [{name: 'inbox', run: 'tail -F x'}]}));
	const firstRun = (index: number) =>
		h.streams[index]!.spec.env['PAPPARDELLE_AUTOMATION_FIRST_RUN'];
	await h.settle(h.started({streams: 1}));
	h.streams[0]!.end(exited(0));
	await h.advance(1000, h.started({streams: 2}));
	await h.advance(MINUTE, () =>
		fs.existsSync(
			path.join(
				h.streams[1]!.spec.env['PAPPARDELLE_AUTOMATION_STATE_DIR']!,
				RAN_MARKER,
			),
		),
	);
	h.streams[1]!.end(exited(1));
	await h.advance(1000, h.started({streams: 3}));
	expect([0, 1, 2].map(index => firstRun(index))).toEqual([
		'1',
		'1',
		undefined,
	]);
});

test('lines that match ignore are not sent, and one that leaves nothing sends nothing', async () => {
	const h = harness();
	const ignore = ['^atlantis: ', '\\bskip\\b', '^done$'];
	h.runner.reconcile(
		config({
			reviewer: [
				{...poll, ignore},
				{name: 'inbox', run: 'tail -F x', ignore},
			],
		}),
	);
	await h.settle(h.started({runs: 1, streams: 1}));
	h.runs[0]!.finish(
		exited(0, 'atlantis: plan\ndone\r\nnew MR !42\nplease skip\n'),
	);
	await h.settle();
	h.streams[0]!.line('atlantis: apply');
	h.streams[0]!.line('ann: atlantis: is down');
	await h.advance(5 * MINUTE, h.started({runs: 2}));
	h.runs[1]!.finish(exited(0, 'atlantis: plan\n'));
	await h.settle();
	expect(h.outputs.map(output => output.text)).toEqual([
		'new MR !42',
		'ann: atlantis: is down',
	]);
});

test('a changed ignore starts the automation again with it', async () => {
	const h = harness();
	const inbox: AutomationConfig = {name: 'inbox', run: 'tail -F x'};
	h.runner.reconcile(config({reviewer: [{...inbox, ignore: ['a']}]}));
	await h.settle(h.started({streams: 1}));
	h.runner.reconcile(config({reviewer: [{...inbox, ignore: ['b']}]}));
	await h.settle(h.started({streams: 2}));
	expect(h.streams).toHaveLength(2);
	h.streams[1]!.line('a');
	h.streams[1]!.line('b');
	expect(h.outputs.map(output => output.text)).toEqual(['a']);
});

test('a long-lived automation sends each line, and one that keeps ending restarts slower and shows on the rail', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [{name: 'inbox', run: 'tail -F x'}]}));
	await h.settle(h.started({streams: 1}));
	expect(h.streams).toHaveLength(1);
	h.streams[0]!.line('first');
	h.streams[0]!.line('   ');
	h.streams[0]!.line('second');
	expect(h.outputs.map(output => output.text)).toEqual(['first', 'second']);

	h.streams[0]!.end(exited(0));
	await h.settle();
	expect([...h.rail]).toEqual([
		'reviewer: automation inbox keeps ending (exit 0)',
	]);
	await h.advance(999);
	expect(h.streams).toHaveLength(1);
	await h.advance(1, h.started({streams: 2}));
	expect(h.streams).toHaveLength(2);

	h.streams[1]!.end(exited(1, '', 'boom\n'));
	await h.advance(1000);
	expect(h.streams).toHaveLength(2);
	await h.advance(1000, h.started({streams: 3}));
	expect(h.streams).toHaveLength(3);

	// A run that lasted is healthy: the line goes and the next wait is short.
	await h.advance(2 * MINUTE);
	h.streams[2]!.end(exited(1));
	await h.settle();
	expect(h.rail.size).toBe(0);
	await h.advance(1000, h.started({streams: 4}));
	expect(h.streams).toHaveLength(4);
});

test('reconcile stops what was removed, restarts what changed and leaves the rest', async () => {
	const h = harness();
	const inbox: AutomationConfig = {name: 'inbox', run: 'tail -F x'};
	h.runner.reconcile(
		config({reviewer: [poll, inbox], bot: [{name: 'feed', run: 'feed'}]}),
	);
	await h.settle(h.started({runs: 1, streams: 2}));
	expect(h.streams).toHaveLength(2);
	expect(h.runs).toHaveLength(1);

	h.runner.reconcile(config({reviewer: [{...poll, every: '10m'}, inbox]}));
	await h.settle();
	const feed = h.streams.find(stream => stream.spec.partner === 'bot')!;
	expect(feed.stopped).toBe(true);
	expect(h.runs[0]!.signal.aborted).toBe(true);
	// The replacement waits for the run it replaces to end.
	await h.advance(10 * MINUTE);
	expect(h.runs).toHaveLength(1);
	h.runs[0]!.finish(ABORTED);
	await h.settle(h.started({runs: 2}));
	expect(h.runs).toHaveLength(2);
	expect(h.runs[1]!.timeoutMs).toBe(10 * MINUTE);
	expect(
		h.streams.find(stream => stream.spec.automation.name === 'inbox')!.stopped,
	).toBe(false);
});

test('stop ends every script and resolves once they have ended', async () => {
	const h = harness();
	h.runner.reconcile(
		config({reviewer: [poll, {name: 'inbox', run: 'tail -F x'}]}),
	);
	await h.settle(h.started({runs: 1, streams: 1}));
	let stopped = false;
	const stopping = h.runner.stop().then(() => {
		stopped = true;
	});
	await h.settle();
	expect(h.streams[0]!.stopped).toBe(true);
	expect(h.runs[0]!.signal.aborted).toBe(true);
	expect(stopped).toBe(false);
	h.runs[0]!.finish(ABORTED);
	await stopping;
	await h.advance(5 * MINUTE);
	expect(h.runs).toHaveLength(1);
	expect(h.streams).toHaveLength(1);
});

test('a long-lived automation that runs well again leaves the rail while it runs', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [{name: 'inbox', run: 'tail -F x'}]}));
	await h.settle(h.started({streams: 1}));
	h.streams[0]!.end(exited(1, '', 'x'.repeat(5000)));
	await h.settle();
	expect([...h.rail].map(line => line.length < 300)).toEqual([true]);
	await h.advance(1000, h.started({streams: 2}));
	expect(h.streams).toHaveLength(2);
	await h.advance(MINUTE - 1);
	expect(h.rail.size).toBe(1);
	await h.advance(1);
	expect(h.rail.size).toBe(0);
});

test('a long-lived automation whose state folder cannot be made shows on the rail and is tried again', async () => {
	const h = harness();
	const blocker = path.join(h.home, '.pappardelle');
	fs.writeFileSync(blocker, '');
	h.runner.reconcile(config({reviewer: [{name: 'inbox', run: 'tail -F x'}]}));
	await h.settle(() => h.rail.size === 1);
	expect(h.streams).toHaveLength(0);
	expect(h.rail.size).toBe(1);
	fs.rmSync(blocker);
	await h.advance(1000, h.started({streams: 1}));
	expect(h.streams).toHaveLength(1);
});

test('a script runs as no space, with its partner, name and state folder', () => {
	expect(
		scriptEnv(
			{
				PATH: '/bin',
				TMUX: 't',
				TMUX_PANE: '%1',
				REX_BLOCK: 'b',
				PAPPARDELLE_SPACE: 'STA-1',
				PAPPARDELLE_REPO: 'r',
				PAPPARDELLE_AUTOMATION_FIRST_RUN: '1',
			},
			{
				partner: 'reviewer',
				automation: 'poll',
				stateDir: '/s',
				firstRun: false,
			},
		),
	).toEqual({
		PATH: '/bin',
		PAPPARDELLE_PARTNER: 'reviewer',
		PAPPARDELLE_AUTOMATION: 'poll',
		PAPPARDELLE_AUTOMATION_STATE_DIR: '/s',
		PYTHONUNBUFFERED: '1',
	});
});

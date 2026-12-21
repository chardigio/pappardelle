import {afterEach, expect, test} from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	AutomationRunner,
	cutOutput,
	scriptEnv,
	type AutomationOutput,
	type LongLivedEnd,
	type ScriptSpec,
} from './automation-runner.ts';
import type {PappardelleConfig} from './config.ts';
import type {AutomationConfig} from './partner-automations.ts';
import type {ProcessOutcome} from './subprocess.ts';

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0))
		fs.rmSync(home, {recursive: true, force: true});
});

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

type Pending = {
	spec: ScriptSpec;
	timeoutMs: number;
	signal: AbortSignal;
	finish: (outcome: ProcessOutcome) => void;
};

type Stream = {
	spec: ScriptSpec;
	line: (text: string) => void;
	end: (end: LongLivedEnd) => void;
	stopped: boolean;
};

function harness(lastRun?: number) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-runner-'));
	homes.push(home);
	let now = START;
	const runs: Pending[] = [];
	const streams: Stream[] = [];
	const outputs: AutomationOutput[] = [];
	const rail = new Set<string>();
	const last = new Map<string, number>();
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
			let end!: (value: LongLivedEnd) => void;
			const stream: Stream = {
				spec,
				line: onLine,
				end: value => end(value),
				stopped: false,
			};
			streams.push(stream);
			const ended = new Promise<LongLivedEnd>(resolve => {
				end = resolve;
			});
			return {
				ended,
				async stop() {
					stream.stopped = true;
					end({
						outcome: {
							kind: 'signaled',
							signal: 'SIGTERM',
							stdout: '',
							stderr: '',
						},
						stderrTail: '',
					});
				},
			};
		},
		output: output => outputs.push(output),
		raise: line => rail.add(line),
		dismiss: line => rail.delete(line),
		lastRuns: {
			get: (partner, name) => last.get(`${partner}/${name}`),
			set(partner, name, at) {
				last.set(`${partner}/${name}`, at);
			},
		},
	});
	const settle = async () => {
		for (let i = 0; i < 5; i++) await Bun.sleep(1);
	};

	return {
		runner,
		runs,
		streams,
		outputs,
		rail,
		last,
		settle,
		async advance(ms: number) {
			await settle();
			now += ms;
			runner.tick();
			await settle();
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
	await h.settle();
	expect(h.runs).toHaveLength(1);
	expect(h.runs[0]!.spec.cwd).toBe('/main');
	expect(h.runs[0]!.timeoutMs).toBe(5 * MINUTE);
	expect(h.last.get('reviewer/poll')).toBe(START);

	await h.advance(5 * MINUTE);
	expect(h.runs).toHaveLength(1);

	h.runs[0]!.finish(exited(0));
	await h.advance(5 * MINUTE);
	expect(h.runs).toHaveLength(2);
});

test('a run waits out what is left of its interval from the last run before a restart', async () => {
	const h = harness(START - MINUTE);
	h.runner.reconcile(config({reviewer: [poll]}));
	await h.settle();
	expect(h.runs).toHaveLength(0);
	await h.advance(4 * MINUTE - 1000);
	expect(h.runs).toHaveLength(0);
	await h.advance(1000);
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
	await h.advance(MINUTE);
	expect(h.runs).toHaveLength(1);
});

test('what a run prints is its output, nothing is sent for silence, and a long print is cut', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [poll]}));
	await h.settle();
	h.runs[0]!.finish(exited(0, '  2 new comments on !42\n'));
	await h.advance(5 * MINUTE);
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
	await h.settle();
	h.runs[0]!.finish(exited(2, '', 'glab: 401 Unauthorized\n'));
	await h.settle();
	expect([...h.rail]).toEqual([
		'reviewer: automation poll failed (exit 2): glab: 401 Unauthorized',
	]);
	await h.advance(5 * MINUTE);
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
	await h.advance(5 * MINUTE);
	h.runs[2]!.finish(exited(0));
	await h.settle();
	expect(h.rail.size).toBe(0);
	expect(h.outputs).toEqual([]);
});

test('a long-lived automation sends each line, and one that keeps ending restarts slower and shows on the rail', async () => {
	const h = harness();
	h.runner.reconcile(config({reviewer: [{name: 'inbox', run: 'tail -F x'}]}));
	await h.settle();
	expect(h.streams).toHaveLength(1);
	h.streams[0]!.line('first');
	h.streams[0]!.line('   ');
	h.streams[0]!.line('second');
	expect(h.outputs.map(output => output.text)).toEqual(['first', 'second']);

	h.streams[0]!.end({outcome: exited(0), stderrTail: ''});
	await h.settle();
	expect([...h.rail]).toEqual([
		'reviewer: automation inbox keeps ending (exit 0)',
	]);
	await h.advance(999);
	expect(h.streams).toHaveLength(1);
	await h.advance(1);
	expect(h.streams).toHaveLength(2);

	h.streams[1]!.end({outcome: exited(1), stderrTail: 'boom\n'});
	await h.advance(1000);
	expect(h.streams).toHaveLength(2);
	await h.advance(1000);
	expect(h.streams).toHaveLength(3);

	// A run that lasted is healthy: the line goes and the next wait is short.
	await h.advance(2 * MINUTE);
	h.streams[2]!.end({outcome: exited(1), stderrTail: ''});
	await h.settle();
	expect(h.rail.size).toBe(0);
	await h.advance(1000);
	expect(h.streams).toHaveLength(4);
});

test('reconcile stops what was removed, restarts what changed and leaves the rest', async () => {
	const h = harness();
	const inbox: AutomationConfig = {name: 'inbox', run: 'tail -F x'};
	h.runner.reconcile(
		config({reviewer: [poll, inbox], bot: [{name: 'feed', run: 'feed'}]}),
	);
	await h.settle();
	expect(h.streams).toHaveLength(2);
	expect(h.runs).toHaveLength(1);

	h.runner.reconcile(config({reviewer: [{...poll, every: '10m'}, inbox]}));
	await h.settle();
	const feed = h.streams.find(stream => stream.spec.partner === 'bot')!;
	expect(feed.stopped).toBe(true);
	expect(h.runs[0]!.signal.aborted).toBe(true);
	expect(
		h.streams.find(stream => stream.spec.automation.name === 'inbox')!.stopped,
	).toBe(false);
	// The changed one keeps its last run, so it waits out its new interval.
	expect(h.runs).toHaveLength(1);
	await h.advance(10 * MINUTE);
	expect(h.runs).toHaveLength(2);
	expect(h.runs[1]!.timeoutMs).toBe(10 * MINUTE);
});

test('stop ends every script and resolves once they have ended', async () => {
	const h = harness();
	h.runner.reconcile(
		config({reviewer: [poll, {name: 'inbox', run: 'tail -F x'}]}),
	);
	await h.settle();
	await h.runner.stop();
	expect(h.streams[0]!.stopped).toBe(true);
	expect(h.runs[0]!.signal.aborted).toBe(true);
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
			},
			{
				repoName: 'repo',
				partner: 'reviewer',
				automation: 'poll',
				stateDir: '/s',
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

import {expect, test} from 'bun:test';
import {
	buildResumeReport,
	OWNER_EXIT_GRACE_MS,
	verifyResumeReport,
} from '../program-resume.ts';
import type {ProcessInfo} from '../process-tree.ts';
import {resumeRelay} from './resume-relay.ts';

const NOW = 1_800_000_000_000;
const SECONDS = NOW / 1000;
const REX_TOKEN = 'rex-token-rex-token-rex-token';
const AGENT_TOKEN = 'agent-token-agent-token-agent';
const FILTER = 100;
const SHELL = 101;
const AGENT = 102;
const uid = process.getuid!();

function setup() {
	const processes = new Map<number, ProcessInfo>(
		[
			[FILTER, 1],
			[SHELL, FILTER],
			[AGENT, SHELL],
			[103, AGENT],
			[200, 1],
		].map(([pid, ppid]) => [pid!, {pid: pid!, ppid: ppid!, uid, started: 't'}]),
	);
	const timers: Array<{at: number; run: () => void}> = [];
	const written: string[] = [];
	const relay = resumeRelay({
		rexToken: REX_TOKEN,
		token: AGENT_TOKEN,
		pid: FILTER,
		childPid: SHELL,
		uid,
		inspector: {
			processes: () => processes,
			cwd: async () => '/from-os',
			session: () => undefined,
		},
		timers: {
			after(ms, run) {
				timers.push({at: ms, run});
				return () => {};
			},
		},
		now: () => NOW,
		write(sequence) {
			written.push(sequence);
		},
	});
	return {processes, timers, written, relay};
}

const PREFIX = '\u001B]7577;';
const body = (sequence: string) => {
	expect(sequence.startsWith(PREFIX) && sequence.endsWith('\u001B\\')).toBe(
		true,
	);
	return sequence.slice(PREFIX.length, -2);
};

const report = (pid: number, argv: string[], token = AGENT_TOKEN) =>
	body(buildResumeReport({pid, time: SECONDS, argv, cwd: '/work'}, token));

const toRex = (sequence: string) =>
	verifyResumeReport(body(sequence), REX_TOKEN, SECONDS);

test("the agent's report reaches Rex as the filter's own, signed with Rex's token", () => {
	const {relay} = setup();
	const out = relay.report(report(AGENT, ['claude', '--resume', 'abc']));
	expect(toRex(out)).toEqual({
		type: 'set',
		pid: FILTER,
		time: SECONDS,
		argv: ['claude', '--resume', 'abc'],
		cwd: '/work',
	});
});

test("a report signed with any token but the agent's, or from outside the agent's terminal, reaches Rex as nothing", () => {
	const {relay} = setup();
	expect(relay.report(report(AGENT, ['claude'], REX_TOKEN))).toBe('');
	expect(relay.report(report(200, ['claude']))).toBe('');
});

test("a program the agent runs doesn't replace the agent's record at Rex", () => {
	const {relay} = setup();
	relay.report(report(AGENT, ['claude', '--resume', 'abc']));
	expect(relay.report(report(103, ['vim']))).toBe('');
});

test('what the filter reported is cleared at Rex once the agent exits', () => {
	const {processes, timers, written, relay} = setup();
	relay.report(report(AGENT, ['claude', '--resume', 'abc']));
	processes.delete(AGENT);
	relay.checkOwners();
	expect(timers.map(timer => timer.at)).toEqual([OWNER_EXIT_GRACE_MS]);
	timers[0]!.run();
	expect(written.map(sequence => toRex(sequence))).toEqual([
		{type: 'clear', pid: FILTER, time: SECONDS},
	]);
});

test("an agent's report without a directory reaches Rex once the OS has said where the agent is", async () => {
	const {written, relay} = setup();
	const withoutDirectory = body(
		buildResumeReport(
			{pid: AGENT, time: SECONDS, argv: ['claude']},
			AGENT_TOKEN,
		),
	);
	expect(relay.report(withoutDirectory)).toBe('');
	await Bun.sleep(0);
	expect(written.map(sequence => toRex(sequence))).toEqual([
		{
			type: 'set',
			pid: FILTER,
			time: SECONDS,
			argv: ['claude'],
			cwd: '/from-os',
		},
	]);
});

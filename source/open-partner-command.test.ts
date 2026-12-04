import {test, expect} from 'bun:test';
import {
	runOpenPartnerCommand,
	type OpenPartnerDeps,
} from './open-partner-command.ts';
import type {PartnerAgent} from './partner-agents.ts';

function deps(
	overrides: Partial<OpenPartnerDeps> = {},
): OpenPartnerDeps & {lines: string[]; errors: string[]; starts: boolean[]} {
	const lines: string[] = [];
	const errors: string[] = [];
	const starts: boolean[] = [];
	return {
		running: async () => false,
		async start(fresh) {
			starts.push(fresh);
			return true;
		},
		waitForAgent: async () => true,
		now: () => 1000,
		print: line => lines.push(line),
		printError: line => errors.push(line),
		...overrides,
		lines,
		errors,
		starts,
	};
}

const trotbot: PartnerAgent = {
	name: 'trotbot',
	attach: {socket: 'trotbot', session: 'bot'},
};
const reviewer: PartnerAgent = {name: 'reviewer', agent_profile: 'codex'};

test('an attach partner is never started: running is fine, down says where it runs', async () => {
	const up = deps({running: async () => true});
	expect(await runOpenPartnerCommand(trotbot, {wait: true}, up)).toBe(0);
	expect(up.starts).toEqual([]);

	const down = deps();
	expect(await runOpenPartnerCommand(trotbot, {wait: true}, down)).toBe(1);
	expect(down.starts).toEqual([]);
	expect(down.errors[0]!).toMatch(/tmux -L trotbot, session bot/);
	expect(down.errors[0]!).toMatch(/never starts it/);
});

test('a running launched partner is left as it is', async () => {
	const d = deps({running: async () => true});
	expect(await runOpenPartnerCommand(reviewer, {wait: true}, d)).toBe(0);
	expect(d.starts).toEqual([]);
	expect(d.lines).toEqual(['Partner agent reviewer is running']);
});

test('a launched partner that is down starts on its own conversation, fresh only on --no-resume', async () => {
	const resumed = deps();
	expect(await runOpenPartnerCommand(reviewer, {wait: false}, resumed)).toBe(0);
	expect(resumed.starts).toEqual([false]);

	const fresh = deps();
	expect(
		await runOpenPartnerCommand(reviewer, {resume: false, wait: false}, fresh),
	).toBe(0);
	expect(fresh.starts).toEqual([true]);
});

test('--wait fails with 3 when the started partner is not confirmed, and start failures fail', async () => {
	const since: number[] = [];
	const unconfirmed = deps({
		async waitForAgent(from) {
			since.push(from);
			return false;
		},
	});
	expect(await runOpenPartnerCommand(reviewer, {wait: true}, unconfirmed)).toBe(
		3,
	);
	expect(since).toEqual([1000]);
	expect(unconfirmed.errors[0]!).toMatch(/not confirmed/);

	const failed = deps({start: async () => false});
	expect(await runOpenPartnerCommand(reviewer, {wait: true}, failed)).toBe(1);
	expect(failed.errors).toEqual(['Could not start partner agent reviewer']);
});

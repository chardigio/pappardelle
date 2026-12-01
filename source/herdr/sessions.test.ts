import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	connection,
	terminalCore,
	type FakeTerminal,
} from '../../test/helpers/fake-terminal-core.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {companionLaunch} from '../agent-launch.ts';
import type {StartPolicy} from '../backend-port.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {tearDownSpace} from '../space-utils.ts';
import {
	cleanupOrphanedHerdrTerminals,
	consumePendingAgentCommand,
	ensureHerdrCompanionSession,
	killHerdrSpaceSessions,
} from './sessions.ts';
import {SPACE_LABEL, terminalLabels, terminalName} from './terminals.ts';

function spaceTerminal(
	key: string,
	state: FakeTerminal['state'],
	kind: 'agent' | 'companion' = 'companion',
): Omit<FakeTerminal, 'address'> {
	const session = sessionNamesFor(key, 'r')[kind];
	return {
		name: terminalName(session),
		cwd: '/',
		state,
		labels: terminalLabels(session, kind, 'r', key),
	};
}

function plainShell(cwd: string): StartPolicy {
	return {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: companionLaunch({repo: 'r', key: 'K-1'}, cwd, '', {
				backend: 'herdr',
				mainRepoRoot: () => undefined,
				worktreePath: () => null,
			}),
		}),
	};
}

test('ensure removes a finished terminal before it runs a new one', async () => {
	const {terminals, core} = await terminalCore([
		spaceTerminal('K-1', 'finished'),
	]);

	expect(
		await ensureHerdrCompanionSession(
			{repo: 'r', key: 'K-1'},
			plainShell(tempDir('cwd-')),
			core,
		),
	).toEqual({kind: 'started'});

	expect(terminals.map(t => t.state)).toEqual(['live']);
});

test('ensure keeps a live terminal rather than running a second', async () => {
	const {terminals, core} = await terminalCore([spaceTerminal('K-1', 'live')]);

	expect(
		await ensureHerdrCompanionSession(
			{repo: 'r', key: 'K-1'},
			plainShell(tempDir('cwd-')),
			core,
		),
	).toEqual({kind: 'running'});

	expect(terminals.map(t => t.address)).toEqual(['t1']);
});

test('a registered space does not protect another whose key ends with it', async () => {
	const {terminals, core} = await terminalCore([
		spaceTerminal('A-1', 'live', 'agent'),
		spaceTerminal('STA-1', 'live', 'agent'),
	]);

	expect(
		await cleanupOrphanedHerdrTerminals('r', new Set(['A-1']), core),
	).toEqual({kind: 'done', changed: 1});
	expect(terminals.map(t => t.labels[SPACE_LABEL])).toEqual(['A-1']);
});

test('a space whose terminals the core could not be asked about stays open', async () => {
	const core = connection(path.join(tempDir('hcdown-'), 'core.sock'));
	let removed = false;

	const result = await tearDownSpace('K-1', {
		async markClosing() {},
		async reopen() {},
		killSpaceSessions: async key => killHerdrSpaceSessions(key, 'r', core),
		removeSpace() {
			removed = true;
		},
		onKillFailure() {},
	});

	expect(result).toEqual({outcome: 'kill-failed'});
	expect(removed).toBe(false);
});

test('consumePendingAgentCommand returns the recorded command once', () => {
	const home = tempDir('pending-');
	const dir = path.join(home, '.pappardelle/repos/r/pending-agent');
	fs.mkdirSync(dir, {recursive: true});
	fs.writeFileSync(path.join(dir, 'K-1.cmd'), 'claude K-1');
	expect(consumePendingAgentCommand('r', 'K-1', home)).toBe('claude K-1');
	expect(consumePendingAgentCommand('r', 'K-1', home)).toBe(null);
});

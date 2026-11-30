import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {startFakeCore} from '../../test/helpers/fake-hc.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {companionLaunch, type StartPolicy} from '../agent-launch.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {tearDownSpace} from '../space-utils.ts';
import {CoreConnection} from './client.ts';
import {succeeded} from './failure.ts';
import {
	cleanupOrphanedHerdrTerminals,
	consumePendingAgentCommand,
	ensureHerdrCompanionSession,
	killHerdrSpaceSessions,
} from './sessions.ts';
import {SPACE_LABEL, terminalLabels, terminalName} from './terminals.ts';

type FakeTerminal = {
	address: string;
	name: string;
	cwd: string;
	state: 'live' | 'finished';
	labels: Record<string, string>;
};

/**
 * A core that keeps terminals the way hc does: a live terminal holds its name,
 * a finished one keeps its record but not its name, a name resolves to the
 * newest terminal, and `rm` refuses a live one.
 */
async function terminalCore(seed: Array<Omit<FakeTerminal, 'address'>> = []) {
	const terminals: FakeTerminal[] = [];
	let next = 1;
	const add = (terminal: Omit<FakeTerminal, 'address'>) => {
		const added = {...terminal, address: `t${next++}`};
		terminals.push(added);
		return added;
	};

	for (const terminal of seed) add(terminal);
	const byRef = (ref: unknown) =>
		terminals.findLast(t => t.address === ref || t.name === ref);
	const notFound = {error: {kind: 'not_found', message: 'no such terminal'}};

	const socket = path.join(tempDir('hcs-'), 'core.sock');
	await startFakeCore(socket, (method, params) => {
		switch (method) {
			case 'terminal.run': {
				const name = String(params['name']);
				if (terminals.some(t => t.name === name && t.state === 'live')) {
					return {error: {kind: 'name_taken', message: name}};
				}

				return {
					result: add({
						name,
						cwd: String(params['cwd']),
						state: 'live',
						labels: params['labels'] as Record<string, string>,
					}),
				};
			}

			case 'terminal.get': {
				return byRef(params['terminal'])
					? {result: byRef(params['terminal'])}
					: notFound;
			}

			case 'terminal.list': {
				const labels = params['labels'] as Record<string, string>;
				return {
					result: {
						terminals: terminals.filter(
							t =>
								(params['all'] === true || t.state === 'live') &&
								Object.entries(labels).every(([k, v]) => t.labels[k] === v),
						),
					},
				};
			}

			case 'terminal.kill': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				terminal.state = 'finished';
				return {result: terminal};
			}

			case 'terminal.rm': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				if (terminal.state === 'live') {
					return {error: {kind: 'live', message: terminal.address}};
				}

				terminals.splice(terminals.indexOf(terminal), 1);
				return {result: {removed: terminal.address}};
			}

			default: {
				return {error: {kind: 'unknown_method', message: method}};
			}
		}
	});

	return {terminals, core: connection(socket)};
}

function connection(socket: string): CoreConnection {
	const core = new CoreConnection({
		socket,
		start: async () => succeeded(undefined),
	});
	teardown(() => {
		core.close();
	});
	return core;
}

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
	).toBe(true);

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
	).toBe(true);

	expect(terminals.map(t => t.address)).toEqual(['t1']);
});

test('a registered space does not protect another whose key ends with it', async () => {
	const {terminals, core} = await terminalCore([
		spaceTerminal('A-1', 'live', 'agent'),
		spaceTerminal('STA-1', 'live', 'agent'),
	]);

	expect(await cleanupOrphanedHerdrTerminals('r', new Set(['A-1']), core)).toBe(
		1,
	);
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

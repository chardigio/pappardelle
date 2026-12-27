import {expect, test} from 'bun:test';
import type {AgentFacts} from './backend-port.ts';
import {keysToBringBack} from './restored-spaces.ts';
import {newSpaceIdentity} from './space-identity.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';

const identity = (key: string, worktreePath: string) =>
	newSpaceIdentity({repo: 'app', key, worktreePath, socket: 'inner'});
const identities = [
	identity(MAIN_WORKTREE_KEY, '/app'),
	identity('bot', '/app'),
	identity('ops', '/app'),
	identity('STA-1', '/w/STA-1'),
];
const takenDown = identities.map(({key}) => key);

const agent = (atShell: boolean, currentCommand: string): AgentFacts => ({
	reported: {
		info: {status: 'idle'},
		authoritative: true,
		exited: false,
		atShell,
		generation: 'g',
		updatedAt: 0,
		sessionsInTurn: [],
	},
	cwd: null,
	currentCommand,
	exited: false,
	startedAtMs: 0,
	pid: null,
});

test('a partner agent that was stopped stays stopped, and a space comes back either way', () => {
	const stopped = agent(true, 'bash');
	expect(
		keysToBringBack(takenDown, identities, {
			kind: 'agents',
			facts: new Map([
				['bot', agent(false, 'claude')],
				['ops', stopped],
				['STA-1', stopped],
			]),
		}),
	).toEqual([MAIN_WORKTREE_KEY, 'bot', 'STA-1']);
	// Only its companion was up.
	expect(
		keysToBringBack(['bot', 'STA-1'], identities, {
			kind: 'agents',
			facts: new Map(),
		}),
	).toEqual(['STA-1']);
});

test('a partner whose agent a shell script runs is not taken for a stopped one', () => {
	expect(
		keysToBringBack(['bot'], identities, {
			kind: 'agents',
			facts: new Map([['bot', agent(false, 'bash')]]),
		}),
	).toEqual(['bot']);
});

test('a partner comes back when it cannot be told whether it ran', () => {
	expect(
		keysToBringBack(['bot'], identities, {
			kind: 'unavailable',
			reason: 'no server',
		}),
	).toEqual(['bot']);
});

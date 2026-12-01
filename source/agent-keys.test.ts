import path from 'node:path';
import {test, expect} from 'bun:test';
import {startIsolatedCore} from '../test/helpers/isolated-hc.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {TEST_REAL_HC} from '../test/helpers/test-run-env.ts';
import {untilValue} from '../test/helpers/wait.ts';
import {
	keyName,
	NAMED_KEYS,
	parseAgentKeys,
	type AgentKey,
	type NamedKey,
} from './agent-keys.ts';
import {herdrRuntime} from './herdr/runtime.ts';
import {sessionNamesFor} from './space-identity.ts';
import {killTerminal, readScreen, runTerminal} from './herdr/terminals.ts';
import {hcKeyName} from './herdr/agent-input.ts';

const parsed = (...names: string[]) => parseAgentKeys(names);

test('the key names people type today parse to keys', () => {
	expect(
		parsed(
			'Escape',
			'S-Tab',
			'BTab',
			'C-c',
			'M-x',
			'F5',
			'PageUp',
			'q',
			'G',
			':',
			'?',
		),
	).toStrictEqual({
		kind: 'keys',
		keys: [
			{kind: 'named', name: 'Escape'},
			{kind: 'named', name: 'S-Tab'},
			{kind: 'named', name: 'BTab'},
			{kind: 'ctrl', letter: 'c'},
			{kind: 'alt', char: 'x'},
			{kind: 'fn', n: 5},
			{kind: 'named', name: 'PageUp'},
			{kind: 'char', char: 'q'},
			{kind: 'char', char: 'G'},
			{kind: 'char', char: ':'},
			{kind: 'char', char: '?'},
		],
	});
});

test('key names read as tmux reads them, without regard to case', () => {
	expect(parsed('enter', 'ESCAPE', 'c-C', 'f12')).toStrictEqual({
		kind: 'keys',
		keys: [
			{kind: 'named', name: 'Enter'},
			{kind: 'named', name: 'Escape'},
			{kind: 'ctrl', letter: 'c'},
			{kind: 'fn', n: 12},
		],
	});
});

test('a name that is no key is rejected with the names that are', () => {
	for (const name of ['Esc', 'C-1', 'F13', 'M-', 'hello', '\u0007']) {
		const result = parsed('Escape', name);
		expect(result.kind, name).toBe('invalid');
		if (result.kind === 'invalid') {
			expect(result.name).toBe(name);
			expect(result.hint).toContain('Escape');
			expect(result.hint).toContain('C-<letter>');
		}
	}
});

test('every key prints back as the name it was parsed from', () => {
	const names = ['Escape', 'C-c', 'M-x', 'F5', 'q', ...NAMED_KEYS];
	const result = parsed(...names);
	expect(
		result.kind === 'keys' && result.keys.map(key => keyName(key)),
	).toStrictEqual(names);
});

// What hc's keys reach a program as, from an isolated core.
const NAMED_BYTES: Record<NamedKey, string> = {
	Enter: '\r',
	Escape: '\u001B',
	Tab: '\t',
	'S-Tab': '\u001B[Z',
	BTab: '\u001B[Z',
	Up: '\u001B[A',
	Down: '\u001B[B',
	Left: '\u001B[D',
	Right: '\u001B[C',
	Home: '\u001B[H',
	End: '\u001B[F',
	PageUp: '\u001B[5~',
	PageDown: '\u001B[6~',
	Delete: '\u001B[3~',
	Insert: '\u001B[2~',
	BSpace: '\u007F',
	Space: ' ',
};
const FN_BYTES = [
	'\u001BOP',
	'\u001BOQ',
	'\u001BOR',
	'\u001BOS',
	'\u001B[15~',
	'\u001B[17~',
	'\u001B[18~',
	'\u001B[19~',
	'\u001B[20~',
	'\u001B[21~',
	'\u001B[23~',
	'\u001B[24~',
];
const PRINTABLE = Array.from({length: 95}, (_, index) =>
	String.fromCodePoint(32 + index),
);

function bytesOf(key: AgentKey): string {
	switch (key.kind) {
		case 'named': {
			return NAMED_BYTES[key.name];
		}

		case 'ctrl': {
			return String.fromCodePoint(key.letter.codePointAt(0)! - 96);
		}

		case 'alt': {
			return `\u001B${key.char}`;
		}

		case 'fn': {
			return FN_BYTES[key.n - 1]!;
		}

		case 'char': {
			return key.char;
		}
	}
}

test.skipIf(!process.env[TEST_REAL_HC])(
	'every key the hc map types reaches the program as its bytes, and hc rejects the characters the map leaves out',
	async () => {
		const {core} = await startIsolatedCore();
		const space = {repo: 'r', key: 'K-1'};
		const sessionName = sessionNamesFor(space.key, space.repo).agent;
		const started = await runTerminal(
			{
				sessionName,
				spaceKey: space.key,
				kind: 'agent',
				repoName: space.repo,
				argv: [
					'python3',
					path.resolve(import.meta.dirname, '../test/fixtures/e2e/keyecho.py'),
				],
				cwd: tempDir('keyecho-'),
			},
			core,
		);
		if (!started.ok) throw new Error(started.failure.kind);
		const {address} = started.value;
		const lines = async () => {
			const read = await readScreen(address, 2000, core);
			return read.ok ? read.value.split('\n').filter(Boolean) : [];
		};

		await untilValue(lines, seen => seen.includes('READY'), {
			timeoutMs: 10_000,
		});
		const runtime = herdrRuntime({
			core,
			address: {socket: '', session: '', stateHome: ''},
			terminalId: null,
			launch: {backend: 'herdr', mainRepoRoot: () => undefined},
			events: () => core,
		});
		const all = parseAgentKeys([
			...NAMED_KEYS,
			...Array.from(
				{length: 26},
				(_, index) => `C-${String.fromCodePoint(97 + index)}`,
			),
			'M-x',
			'M-.',
			'M-1',
			'M-X',
			'M-?',
			...Array.from({length: 12}, (_, index) => `F${index + 1}`),
			...PRINTABLE,
		]);
		if (all.kind !== 'keys') throw new Error(all.hint);
		for (const key of all.keys) {
			const {length: before} = await lines();
			const pressed = await runtime.press(space, [key]);
			if (!runtime.canPress(key)) {
				expect(pressed, keyName(key)).toStrictEqual({kind: 'unsupported', key});
				continue;
			}

			expect(pressed.kind, keyName(key)).toBe('sent');
			const seen = await untilValue(lines, now => now.length > before, {
				what: `the bytes of ${keyName(key)}`,
				timeoutMs: 5000,
			});
			expect(seen.at(-1), keyName(key)).toBe(
				[...bytesOf(key)]
					.map(char => char.codePointAt(0)!.toString(16).padStart(2, '0'))
					.join(''),
			);
		}

		// A character the map would type as itself is one hc takes by that name.
		for (const char of PRINTABLE.filter(each => !/[A-Z ]/.test(each))) {
			const raw = await core.call('terminal.keys', {
				terminal: address,
				keys: [char],
			});
			expect(raw.ok, char).toBe(hcKeyName({kind: 'char', char}) === char);
		}

		expect(await killTerminal(sessionName, core)).toEqual({kind: 'killed'});
	},
	120_000,
);

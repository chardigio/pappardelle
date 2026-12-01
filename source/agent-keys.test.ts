import path from 'node:path';
import {test, expect} from 'bun:test';
import {startIsolatedCore} from '../test/helpers/isolated-hc.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {TEST_REAL_HC} from '../test/helpers/test-run-env.ts';
import {untilValue} from '../test/helpers/wait.ts';
import {
	char,
	keyName,
	named,
	NAMED_KEYS,
	NO_MODIFIERS,
	parseAgentKeys,
	type AgentKey,
	type Modifiers,
	type NamedKey,
} from './agent-keys.ts';
import {herdrRuntime} from './herdr/runtime.ts';
import {sessionNamesFor} from './space-identity.ts';
import {killTerminal, readScreen, runTerminal} from './herdr/terminals.ts';
import {hcKeyName} from './herdr/agent-input.ts';

const parsed = (...names: string[]) => parseAgentKeys(names);
const mods = (...held: Array<'ctrl' | 'alt' | 'shift'>): Modifiers => ({
	ctrl: held.includes('ctrl'),
	alt: held.includes('alt'),
	shift: held.includes('shift'),
});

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
			named('Escape'),
			named('Tab', mods('shift')),
			named('BTab'),
			char('c', mods('ctrl')),
			char('x', mods('alt')),
			{kind: 'fn', n: 5, mods: NO_MODIFIERS},
			named('PageUp'),
			char('q'),
			char('G'),
			char(':'),
			char('?'),
		],
	});
});

test('every key name tmux send-keys took parses: modifiers on any key, and its aliases', () => {
	expect(
		parsed(
			'M-Enter',
			'C-Left',
			'S-Up',
			'C-Space',
			'C-]',
			'C-M-x',
			'M-S-Up',
			'^c',
			'S-F5',
			'C--',
			'C-1',
			'NPage',
			'PgDn',
			'PPage',
			'PgUp',
			'DC',
			'IC',
			'KP7',
			'KPEnter',
			'KP/',
		),
	).toStrictEqual({
		kind: 'keys',
		keys: [
			named('Enter', mods('alt')),
			named('Left', mods('ctrl')),
			named('Up', mods('shift')),
			named('Space', mods('ctrl')),
			char(']', mods('ctrl')),
			char('x', mods('ctrl', 'alt')),
			named('Up', mods('alt', 'shift')),
			char('c', mods('ctrl')),
			{kind: 'fn', n: 5, mods: mods('shift')},
			char('-', mods('ctrl')),
			char('1', mods('ctrl')),
			named('PageDown'),
			named('PageDown'),
			named('PageUp'),
			named('PageUp'),
			named('Delete'),
			named('Insert'),
			named('KP7'),
			named('KPEnter'),
			named('KP/'),
		],
	});
});

test('key names read as tmux reads them, without regard to case', () => {
	expect(
		parsed('enter', 'ESCAPE', 'c-C', 'f12', 'm-s-up', 'npage'),
	).toStrictEqual({
		kind: 'keys',
		keys: [
			named('Enter'),
			named('Escape'),
			char('c', mods('ctrl')),
			{kind: 'fn', n: 12, mods: NO_MODIFIERS},
			named('Up', mods('alt', 'shift')),
			named('PageDown'),
		],
	});
});

test('a name that is no key is rejected with the names that are', () => {
	for (const name of [
		'Esc',
		'F13',
		'M-',
		'C-',
		'X-a',
		'hello',
		'C-hello',
		'\u0007',
	]) {
		const result = parsed('Escape', name);
		expect(result.kind, name).toBe('invalid');
		if (result.kind === 'invalid') {
			expect(result.name).toBe(name);
			expect(result.hint).toContain('Escape');
			expect(result.hint).toContain('M-');
		}
	}
});

test('every key prints back as the name tmux knows it by', () => {
	const names = [
		'Escape',
		'S-Tab',
		'C-c',
		'M-x',
		'C-M-S-Up',
		'F5',
		'q',
		...NAMED_KEYS,
	];
	const result = parsed(...names);
	expect(
		result.kind === 'keys' && result.keys.map(key => keyName(key)),
	).toStrictEqual(names);
	const aliases = parsed('PgDn', 'm-c-x', 'S-m-Up', '^c');
	expect(
		aliases.kind === 'keys' && aliases.keys.map(key => keyName(key)),
	).toStrictEqual(['PageDown', 'C-M-x', 'M-S-Up', 'C-c']);
});

test('hc is asked for the modified keys it types as tmux does, and for none it would type differently', () => {
	const hcNames = (...names: string[]) => {
		const result = parsed(...names);
		return result.kind === 'keys' ? result.keys.map(key => hcKeyName(key)) : [];
	};

	expect(
		hcNames(
			'M-Enter',
			'C-Left',
			'C-M-S-Up',
			'S-Tab',
			'C-S-Tab',
			'C-Space',
			'C-@',
			'C-[',
			'C-i',
			'M-C-m',
			'C-]',
			'C-\\',
			'S-F5',
			'S-a',
			'A',
			'M-BSpace',
		),
	).toStrictEqual([
		'alt+enter',
		'ctrl+left',
		'ctrl+alt+shift+up',
		'shift+tab',
		'ctrl+shift+tab',
		'ctrl+space',
		'ctrl+space',
		'esc',
		'tab',
		'alt+enter',
		'ctrl+]',
		'ctrl+\\',
		'shift+f5',
		'shift+a',
		'shift+a',
		'alt+backspace',
	]);
	// hc drops shift on these, refuses ctrl with shift on a letter, types ctrl on
	// a digit as the digit, and has no keypad.
	expect(
		hcNames(
			'S-Space',
			'S-BSpace',
			'M-A',
			'M-S-a',
			'C-S-a',
			'C-1',
			'C-.',
			'S-;',
			'KP7',
			'~',
		),
	).toStrictEqual(Array.from({length: 10}, () => null));
});

// What hc's keys reach a program as, from an isolated core.
const NAMED_BYTES: Partial<Record<NamedKey, string>> = {
	Enter: '\r',
	Escape: '\u001B',
	Tab: '\t',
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
// Modified keys, as both hc and tmux (with extended keys on) typed them.
const MODIFIED_BYTES: Record<string, string> = {
	'M-Enter': '\u001B\r',
	'S-Enter': '\u001B[27;2;13~',
	'C-Enter': '\u001B[27;5;13~',
	'S-Tab': '\u001B[Z',
	'M-Tab': '\u001B\t',
	'C-Tab': '\u001B[27;5;9~',
	'C-S-Tab': '\u001B[27;6;9~',
	'M-S-Tab': '\u001B[27;4;9~',
	'M-Escape': '\u001B\u001B',
	'C-Escape': '\u001B[27;5;27~',
	'S-Escape': '\u001B[27;2;27~',
	'C-Left': '\u001B[1;5D',
	'M-Up': '\u001B[1;3A',
	'S-Up': '\u001B[1;2A',
	'C-S-Up': '\u001B[1;6A',
	'M-S-Up': '\u001B[1;4A',
	'C-M-S-Up': '\u001B[1;8A',
	'S-Home': '\u001B[1;2H',
	'S-Delete': '\u001B[3;2~',
	'C-M-Delete': '\u001B[3;7~',
	'S-F5': '\u001B[15;2~',
	'C-F5': '\u001B[15;5~',
	'M-F5': '\u001B[15;3~',
	'C-Space': '\u0000',
	'M-Space': '\u001B ',
	'C-BSpace': '\b',
	'M-BSpace': '\u001B\u007F',
	'C-M-x': '\u001B\u0018',
	'C-]': '\u001D',
	'C-\\': '\u001C',
	'C-/': '\u001F',
	'C-@': '\u0000',
	'C-[': '\u001B',
	'M-C-i': '\u001B\t',
	'S-a': 'A',
};
const PRINTABLE = Array.from({length: 95}, (_, index) =>
	String.fromCodePoint(32 + index),
);

function bytesOf(key: AgentKey): string {
	const modified = MODIFIED_BYTES[keyName(key)];
	if (modified !== undefined) return modified;
	switch (key.kind) {
		case 'named': {
			return NAMED_BYTES[key.name]!;
		}

		case 'fn': {
			return FN_BYTES[key.n - 1]!;
		}

		case 'char': {
			const typed = key.mods.ctrl
				? String.fromCodePoint(key.char.codePointAt(0)! - 96)
				: key.char;
			return key.mods.alt ? `\u001B${typed}` : typed;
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
			...Object.keys(MODIFIED_BYTES),
			'S-Space',
			'M-S-a',
			'C-S-a',
			'C-1',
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
		for (const each of PRINTABLE.filter(char => !/[A-Z ]/.test(char))) {
			const raw = await core.call('terminal.keys', {
				terminal: address,
				keys: [each],
			});
			expect(raw.ok, each).toBe(hcKeyName(char(each)) === each);
		}

		expect(await killTerminal(sessionName, core)).toEqual({kind: 'killed'});
	},
	120_000,
);

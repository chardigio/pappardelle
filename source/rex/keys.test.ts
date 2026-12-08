import {expect, test} from 'bun:test';
import {parseAgentKeys} from '../agent-keys.ts';
import {batchRexKeys, rexKeyStep} from './keys.ts';

function parsed(names: string[]) {
	const res = parseAgentKeys(names);
	if (res.kind !== 'keys')
		throw new Error(`unexpected invalid key: ${res.name}`);
	return res.keys;
}

test('maps named, function, and keypad keys to Rex key specs with modifiers', () => {
	const keys = parsed([
		'Enter',
		'Escape',
		'Tab',
		'BTab',
		'S-Up',
		'M-Enter',
		'C-c',
		'C-M-x',
		'F5',
		'KP0',
		'KPEnter',
		'KP/',
	]);
	expect(keys.map(key => rexKeyStep(key))).toEqual([
		{kind: 'key', spec: 'enter'},
		{kind: 'key', spec: 'escape'},
		{kind: 'key', spec: 'tab'},
		{kind: 'key', spec: 'shift+tab'},
		{kind: 'key', spec: 'shift+up'},
		{kind: 'key', spec: 'alt+enter'},
		{kind: 'key', spec: 'ctrl+c'},
		{kind: 'key', spec: 'ctrl+alt+x'},
		{kind: 'key', spec: 'f5'},
		{kind: 'key', spec: '[Numpad0]'},
		{kind: 'key', spec: '[NumpadEnter]'},
		{kind: 'key', spec: '[NumpadDivide]'},
	]);
});

test('writes exact printable characters including shifted symbols and non-ASCII', () => {
	const keys = parsed(['!', '?', ':', '~', 'G', 'é', 'C-@', 'M-!']);
	expect(keys.map(key => rexKeyStep(key))).toEqual([
		{kind: 'write', data: '!'},
		{kind: 'write', data: '?'},
		{kind: 'write', data: ':'},
		{kind: 'write', data: '~'},
		{kind: 'write', data: 'G'},
		{kind: 'write', data: 'é'},
		{kind: 'write', data: '\u0000'},
		{kind: 'write', data: '\u001B!'},
	]);
});

test('batches adjacent send-key specs and adjacent writes in order', () => {
	const keys = parsed(['h', 'i', '!', 'Enter', 'C-c', 'Escape', 'q']);
	expect(batchRexKeys(keys)).toEqual({
		ok: true,
		batches: [
			{kind: 'write', data: 'hi!'},
			{kind: 'keys', specs: ['enter', 'ctrl+c', 'escape']},
			{kind: 'write', data: 'q'},
		],
	});
});

test('rejects unsupported modifier combinations before typing anything', () => {
	const keys = parsed(['Enter', 'C-!']);
	const batched = batchRexKeys(keys);
	expect(batched.ok).toBe(false);
});

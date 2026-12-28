import {test, expect} from 'bun:test';
import {keysFromStdin} from '../test/helpers/render.ts';
import {typedText} from './key-press.ts';

// Feed terminal bytes through the native parser and React hook, including the
// CSI-u sequences emitted by Kitty-capable terminals and tmux passthrough.
for (const [label, bytes, typed] of [
	['uppercase shortcut', 'K', 'K'],
	['Kitty uppercase shortcut', '\x1b[107;2u', 'K'],
	['Kitty Ctrl+C', '\x1b[99;5u', ''],
	['Ctrl+Q', '\x11', ''],
	['Alt+q', '\x1bq', ''],
	['space', ' ', ' '],
	['Kitty keypad 1', '\x1b[57400u', '1'],
	['Kitty keypad 1 with Num Lock', '\x1b[57400;129u', '1'],
	['Kitty keypad /', '\x1b[57410u', '/'],
	['Kitty Ctrl+keypad 1', '\x1b[57400;5u', ''],
	['Kitty Alt+keypad 1', '\x1b[57400;3u', ''],
	['Kitty keypad Enter', '\x1b[57414u', ''],
	['Kitty Shift+/ with its shifted key', '\x1b[47:63;2u', '?'],
	['Kitty Ctrl+Shift+/', '\x1b[47:63;6u', ''],
	['modifyOtherKeys Shift+k', '\x1b[27;2;107~', 'K'],
] as const) {
	test(`${label} types ${JSON.stringify(typed)}`, async () => {
		const keys = await keysFromStdin(bytes);
		expect(keys.map(key => typedText(key))).toStrictEqual([typed]);
	});
}

for (const [label, bytes, name] of [
	['Enter', '\x1b[57414u', 'return'],
	['Up', '\x1b[57419u', 'up'],
	['Delete', '\x1b[57426u', 'delete'],
] as const) {
	test(`the keypad's ${label} reaches listeners as ${name}`, async () => {
		const keys = await keysFromStdin(bytes);
		expect(keys.map(key => key.name)).toStrictEqual([name]);
	});
}

test('Kitty key releases do not repeat application actions', async () => {
	const keys = await keysFromStdin('\x1b[106;1:1u\x1b[106;1:2u\x1b[106;1:3u');
	expect(keys.map(key => typedText(key))).toStrictEqual(['j', 'j']);
});

// Mapping Pappardelle's `AgentKey`s to Rex input.
//
// `rex send-key` sends structured key events (named keys, function keys,
// numpad keys, and modifier combinations), so programs using Kitty keyboard
// protocol / CSI-u receive exact modifiers (such as Shift+Enter and Shift+Tab).
// Plain printable characters (including shifted symbols like `!`, `?`, `:`, `~`
// and non-ASCII text) and Ctrl+@ (`\0`) are sent via `com.superlogical.terminal.write`,
// which types exact UTF-8 bytes without US-layout remapping.

import type {AgentKey, Modifiers, NamedKey} from '../agent-keys.ts';

const REX_NAMED_KEYS: Record<NamedKey, string> = {
	Enter: 'enter',
	Escape: 'escape',
	Tab: 'tab',
	BTab: 'tab',
	Up: 'up',
	Down: 'down',
	Left: 'left',
	Right: 'right',
	Home: 'home',
	End: 'end',
	PageUp: 'pageup',
	PageDown: 'pagedown',
	Delete: 'delete',
	Insert: 'insert',
	BSpace: 'backspace',
	Space: 'space',
	'KP/': '[NumpadDivide]',
	'KP*': '[NumpadMultiply]',
	'KP-': '[NumpadSubtract]',
	'KP+': '[NumpadAdd]',
	'KP.': '[NumpadDecimal]',
	KPEnter: '[NumpadEnter]',
	KP0: '[Numpad0]',
	KP1: '[Numpad1]',
	KP2: '[Numpad2]',
	KP3: '[Numpad3]',
	KP4: '[Numpad4]',
	KP5: '[Numpad5]',
	KP6: '[Numpad6]',
	KP7: '[Numpad7]',
	KP8: '[Numpad8]',
	KP9: '[Numpad9]',
};

// Keys `rex send-key` accepts with ctrl+ / alt+ modifiers.
const REX_MODIFIED_CHAR = /^[a-z\d',\-./;=[\\\]`]$/;

export type RexKeyStep =
	| {kind: 'key'; spec: string}
	| {kind: 'write'; data: string};

function withMods(name: string, mods: Modifiers): string {
	return [mods.ctrl && 'ctrl', mods.alt && 'alt', mods.shift && 'shift', name]
		.filter(Boolean)
		.join('+');
}

/** Translate one `AgentKey` to a Rex key press or raw write, or null if unsupported. */
export function rexKeyStep(key: AgentKey): RexKeyStep | null {
	const {mods} = key;
	switch (key.kind) {
		case 'named': {
			const name = REX_NAMED_KEYS[key.name];
			const effectiveMods = key.name === 'BTab' ? {...mods, shift: true} : mods;
			return {kind: 'key', spec: withMods(name, effectiveMods)};
		}

		case 'fn': {
			return {kind: 'key', spec: withMods(`f${key.n}`, mods)};
		}

		case 'char': {
			// Plain printable text (no ctrl/alt): write exact UTF-8 bytes so
			// shifted symbols (`!`, `?`, `:`, `~`) and non-ASCII never depend on
			// keyboard layout translation.
			if (!mods.ctrl && !mods.alt) {
				if (mods.shift) {
					if (/^[a-z]$/.test(key.char)) {
						return {kind: 'write', data: key.char.toUpperCase()};
					}

					if (/^[A-Z]$/.test(key.char)) {
						return {kind: 'write', data: key.char};
					}

					return null;
				}

				return {kind: 'write', data: key.char};
			}

			// Ctrl+@ is NUL (0x00), which `rex send-key` does not name.
			if (mods.ctrl && key.char === '@' && !mods.shift) {
				return {kind: 'write', data: mods.alt ? '\u001B\u0000' : '\u0000'};
			}

			// Uppercase letters with ctrl/alt normalize to shift+<lowercase>.
			if (/^[A-Z]$/.test(key.char)) {
				return {
					kind: 'key',
					spec: withMods(key.char.toLowerCase(), {...mods, shift: true}),
				};
			}

			if (REX_MODIFIED_CHAR.test(key.char)) {
				return {kind: 'key', spec: withMods(key.char, mods)};
			}

			// Alt + shifted printable ASCII symbol (e.g. M-!, M-?) via ESC prefix.
			if (
				mods.alt &&
				!mods.ctrl &&
				!mods.shift &&
				/^[\x21-\x7E]$/.test(key.char)
			) {
				return {kind: 'write', data: `\u001B${key.char}`};
			}

			return null;
		}
	}
}

export type RexKeyBatch =
	| {kind: 'keys'; specs: string[]}
	| {kind: 'write'; data: string};

/**
 * Translate a sequence of `AgentKey`s into batched Rex operations, or return
 * the first unsupported key without typing anything.
 */
export function batchRexKeys(
	keys: readonly AgentKey[],
): {ok: true; batches: RexKeyBatch[]} | {ok: false; unsupported: AgentKey} {
	const batches: RexKeyBatch[] = [];
	for (const key of keys) {
		const step = rexKeyStep(key);
		if (!step) return {ok: false, unsupported: key};
		const last = batches.at(-1);
		if (step.kind === 'key') {
			if (last?.kind === 'keys') last.specs.push(step.spec);
			else batches.push({kind: 'keys', specs: [step.spec]});
		} else if (last?.kind === 'write') {
			last.data += step.data;
		} else {
			batches.push({kind: 'write', data: step.data});
		}
	}

	return {ok: true, batches};
}

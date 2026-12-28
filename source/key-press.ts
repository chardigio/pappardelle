import type {KeyEvent} from '@opentui/core';

/** The fields the keymaps read; a KeyEvent satisfies it. */
export type KeyPress = Pick<
	KeyEvent,
	'name' | 'sequence' | 'ctrl' | 'meta' | 'shift'
>;

/** The key's typed text. */
export function typedText({sequence, ctrl, meta, shift}: KeyPress): string {
	// Ctrl+Q is not `q`: a letter held with Ctrl or Alt types nothing, so it
	// reaches no single-letter shortcut. OpenTUI sets meta for Alt and Option.
	if (ctrl || meta) return '';
	// The sequence holds the character of a key that types one, where the name
	// may not: the keypad's 1 is `kp1`, and Shift with / is `/`. Any other key's
	// sequence is a control character or an escape sequence.
	if (!/^\P{Cc}$/u.test(sequence)) return '';
	return shift ? sequence.toUpperCase() : sequence;
}

// Under the kitty keyboard protocol the keypad's keys have names of their own.
const keypadNames: Readonly<Record<string, string>> = {
	kpenter: 'return',
	kpup: 'up',
	kpdown: 'down',
	kpleft: 'left',
	kpright: 'right',
	kppageup: 'pageup',
	kppagedown: 'pagedown',
	kphome: 'home',
	kpend: 'end',
	kpdelete: 'delete',
};

/** `key` under the name of the main keyboard's key that does the same. */
export function mainKeyboardKey<Key extends {name: string}>(key: Key): Key {
	const name = keypadNames[key.name];
	return name === undefined ? key : {...key, name};
}

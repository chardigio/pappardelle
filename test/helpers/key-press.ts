import type {KeyPress} from '../../source/key-press.ts';

/** A key as OpenTUI's parser names it: `press('space')`, `press('g', {shift: true})`. */
export function press(
	name: string,
	modifiers: Partial<Pick<KeyPress, 'ctrl' | 'meta' | 'shift'>> = {},
): KeyPress {
	const character = name === 'space' ? ' ' : name;
	return {
		name,
		sequence: [...character].length === 1 ? character : '',
		ctrl: false,
		meta: false,
		shift: false,
		...modifiers,
	};
}

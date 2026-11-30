import {test, expect} from 'bun:test';
import {wrapForTmux} from './tmux-passthrough.ts';

const ESC = '\u001B';
const command = `${ESC}_Ga=d,d=I,i=7,q=2${ESC}\\`;

test('each tmux layer gets its own passthrough, with escapes doubled', () => {
	expect(wrapForTmux(command, 0)).toBe(command);
	expect(wrapForTmux(command, 1)).toBe(
		`${ESC}Ptmux;${ESC}${ESC}_Ga=d,d=I,i=7,q=2${ESC}${ESC}\\${ESC}\\`,
	);
	expect(wrapForTmux(command, 2)).toBe(
		`${ESC}Ptmux;${ESC}${ESC}Ptmux;${ESC}${ESC}${ESC}${ESC}_Ga=d,d=I,i=7,q=2${ESC}${ESC}${ESC}${ESC}\\${ESC}${ESC}\\${ESC}\\`,
	);
});

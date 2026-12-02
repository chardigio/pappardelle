import {test, expect} from 'bun:test';
import {
	drawsKittyGraphics,
	graphicsEnvironmentArgs,
} from './companion-graphics-env.ts';

const rex = {type: 'rex 0.1.0-preview.21', name: 'xterm-256color'};

test('terminals known to draw Kitty graphics are told apart from the rest', () => {
	expect(drawsKittyGraphics(rex)).toBe(true);
	expect(drawsKittyGraphics({type: '', name: 'xterm-ghostty'})).toBe(true);
	expect(drawsKittyGraphics({type: '', name: 'xterm-kitty'})).toBe(true);
	expect(
		drawsKittyGraphics({type: 'WezTerm 20240203', name: 'xterm-256color'}),
	).toBe(true);
	expect(
		drawsKittyGraphics({type: 'iTerm2 3.5.0', name: 'xterm-256color'}),
	).toBe(false);
	expect(drawsKittyGraphics({type: 'rexx 1.0', name: 'xterm-256color'})).toBe(
		false,
	);
});

test('a local Kitty graphics terminal gets graphics and file frames', () => {
	expect(graphicsEnvironmentArgs(rex, {})).toStrictEqual([
		['set-environment', '-g', 'PIXEL_SKIP_GRAPHICS_CHECK', '1'],
		['set-environment', '-g', 'TERMINAL_BROWSER_FRAMES', 'file'],
		['set-environment', '-g', 'PAPPARDELLE_GRAPHICS_FILES', '1'],
	]);
});

test('over SSH the terminal cannot read our files, so frames go inline', () => {
	for (const env of [
		{SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22'},
		{SSH_TTY: '/dev/ttys001'},
	])
		expect(graphicsEnvironmentArgs(rex, env).slice(1)).toStrictEqual([
			['set-environment', '-gu', 'TERMINAL_BROWSER_FRAMES'],
			['set-environment', '-gu', 'PAPPARDELLE_GRAPHICS_FILES'],
		]);
});

test('another terminal has every switch cleared', () => {
	expect(
		graphicsEnvironmentArgs({type: 'iTerm2 3.5.0', name: 'xterm-256color'}, {}),
	).toStrictEqual([
		['set-environment', '-gu', 'PIXEL_SKIP_GRAPHICS_CHECK'],
		['set-environment', '-gu', 'TERMINAL_BROWSER_FRAMES'],
		['set-environment', '-gu', 'PAPPARDELLE_GRAPHICS_FILES'],
	]);
});

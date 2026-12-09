import {expect, test} from 'bun:test';
import {spawnSync} from 'node:child_process';

const moduleUrl = new URL('piped-stdin.ts', import.meta.url).href;

function readIn(input: string | Uint8Array): unknown {
	const child = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import {readPipedStdin} from ${JSON.stringify(moduleUrl)};
console.log(JSON.stringify(await readPipedStdin()));`,
		],
		{encoding: 'utf8', input},
	);
	return JSON.parse(child.stdout);
}

test('only the final newline of the text on stdin is dropped', () => {
	expect(readIn('first\nsecond\n\n')).toBe('first\nsecond\n');
});

test('a leading byte order mark reaches the caller', () => {
	expect(readIn('\uFEFFtext\n')).toBe('\uFEFFtext');
});

test('bytes that are not UTF-8 reach the caller as replacement characters', () => {
	expect(readIn(Uint8Array.of(0xff, 0xfe, 0x61, 0xe2, 0x82))).toBe(
		'\uFFFD\uFFFDa\uFFFD',
	);
});

import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {readJsonFile} from './json-file.ts';

test('a file that is missing, empty, malformed or a directory reads as undefined', async () => {
	const dir = tempDir('papp-json-file-');
	const file = (name: string, content: string) => {
		fs.writeFileSync(path.join(dir, name), content);
		return path.join(dir, name);
	};

	expect(
		await readJsonFile(file('valid.json', '{"a":[1,null]}')),
	).toStrictEqual({a: [1, null]});
	expect(await readJsonFile(file('null.json', 'null'))).toBe(null);
	expect(await readJsonFile(path.join(dir, 'missing.json'))).toBe(undefined);
	expect(await readJsonFile(file('empty.json', ''))).toBe(undefined);
	expect(await readJsonFile(file('malformed.json', '{nope'))).toBe(undefined);
	expect(await readJsonFile(dir)).toBe(undefined);
});

import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import packageJson from '../package.json';
import {nativeCompileOptions} from '../scripts/build-native.ts';

const pinnedRevision = /^BUN_REVISION=(\w+)$/m.exec(
	fs.readFileSync(path.join(import.meta.dirname, '..', 'install.sh'), 'utf8'),
)![1]!;

test('the pinned canary compiles the executable ahead of time', () => {
	expect(nativeCompileOptions('pappardelle', pinnedRevision).aot).toBe(true);
});

test('another Bun refuses to build the executable and names the canary', () => {
	expect(() =>
		nativeCompileOptions('pappardelle', '38afee6c8a1b2c3d4e5f'),
	).toThrow(packageJson.engines.bun);
});

import {test, expect} from 'bun:test';
import packageJson from '../package.json';
import {nativeCompileOptions} from '../scripts/build-native.ts';

test('another Bun refuses to build the executable and names the pinned one', () => {
	expect(() =>
		nativeCompileOptions('pappardelle', '38afee6c8a1b2c3d4e5f'),
	).toThrow(packageJson.engines.bun);
});

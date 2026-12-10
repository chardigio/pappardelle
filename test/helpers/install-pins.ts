import fs from 'node:fs';
import path from 'node:path';

const installSh = fs.readFileSync(
	path.join(import.meta.dirname, '..', '..', 'install.sh'),
	'utf8',
);

/** The value install.sh pins for the Bun build that compiles Pappardelle. */
export function installShPin(name: 'BUN_VERSION' | 'BUN_REVISION'): string {
	return new RegExp(`^${name}=(\\S+)$`, 'm').exec(installSh)![1]!;
}

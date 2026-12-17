import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {installShPin} from '../test/helpers/install-pins.ts';

const root = path.join(import.meta.dirname, '..');
const pkg = JSON.parse(
	fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
);
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

test('package, the types and the documentation name the Bun canary install.sh pins', () => {
	expect(pkg.engines.node).toBe(undefined);
	const revision = installShPin('BUN_REVISION');
	const version = installShPin('BUN_VERSION');
	expect(pkg.engines.bun).toEndWith(`+${revision.slice(0, 9)}`);
	// The types package names the version Bun is heading for, which can be
	// ahead of the npm one, so only the day of the canary has to match.
	const day = /-canary\.(\d{8})\.\d+$/.exec(version)?.[1];
	expect(day).toBeDefined();
	expect(pkg.overrides['bun-types']).toContain(`-canary.${day}T`);
	expect(read('README.md')).toContain(
		`bun-${encodeURIComponent(pkg.engines.bun.replaceAll('-', '--'))}-`,
	);
	expect(read('source/cli.tsx').startsWith('#!/usr/bin/env bun')).toBe(true);
});

test('no workflow sets up a Bun of its own', () => {
	for (const workflow of fs.readdirSync(path.join(root, '.github/workflows')))
		expect(read(`.github/workflows/${workflow}`)).not.toMatch(
			/oven-sh\/setup-bun|bun-version/,
		);
});

// Packages that only export subpaths are imported by the one Pappardelle uses.
const entryPoints: Record<string, string> = {
	'@modelcontextprotocol/sdk': '@modelcontextprotocol/sdk/server/mcp.js',
};
for (const dep of Object.keys(pkg.dependencies)) {
	test(`runtime dependency ${dep} loads under Bun`, async () => {
		expect(await import(entryPoints[dep] ?? dep)).toBeTruthy();
	});
}

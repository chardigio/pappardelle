import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';

const root = path.join(import.meta.dirname, '..');
const pkg = JSON.parse(
	fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
);
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const installSh = read('install.sh');
const pinned = (name: string) =>
	new RegExp(`^${name}=(\\S+)$`, 'm').exec(installSh)![1]!;

test('package, mise, the types and the documentation name the Bun canary install.sh pins', () => {
	expect(pkg.engines.node).toBe(undefined);
	const revision = pinned('BUN_REVISION');
	const version = pinned('BUN_VERSION');
	expect(pkg.engines.bun).toEndWith(`+${revision.slice(0, 9)}`);
	const mise = read('mise.toml');
	expect(mise).toContain(`version = "${version}"`);
	const platforms = [
		...mise.matchAll(
			/^[\w-]+ = \{ url = "https:\/\/registry\.npmjs\.org\/@oven\/(bun-[\w-]+)\/-\/\1-\{\{version\}\}\.tgz", checksum = "sha256:(\w+)" \}$/gm,
		),
	].map(([, name, sha256]) => [name, sha256]);
	expect(platforms).toHaveLength(4);
	for (const [name, sha256] of platforms)
		expect(installSh).toContain(`${name}) echo ${sha256} ;;`);
	// The types package has a version of its own, dated like the npm one.
	expect(pkg.overrides['bun-types']).toStartWith(
		version.replace(/\.(\d{8})\.\d+$/, '.$1T'),
	);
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

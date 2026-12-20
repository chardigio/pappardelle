import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';

const here = import.meta.dir;
// Runs bootstrap in a fresh Bun process, as the CLI does, in a repo configured
// for beads, and asks which tracker it built.
function bootstrappedTracker(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-repo-'));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-home-'));
	try {
		execFileSync('git', ['init', '-q'], {cwd: root});
		fs.writeFileSync(
			path.join(root, '.pappardelle.yml'),
			'version: 1\nissue_tracker:\n  provider: beads\n',
		);
		const script = [
			`const {bootstrapRepo} = await import(${JSON.stringify(path.join(here, 'repo-bootstrap.ts'))});`,
			`const {fileConfigSource, openConfig} = await import(${JSON.stringify(path.join(here, 'config-repository.ts'))});`,
			`const {readCheckout, requireCheckout} = await import(${JSON.stringify(path.join(here, 'space-target.ts'))});`,
			`const {configPathsOf} = await import(${JSON.stringify(path.join(here, 'config.ts'))});`,
			'const lookup = readCheckout(process.env);',
			'const config = await openConfig(fileConfigSource({paths: configPathsOf(lookup)}));',
			'const {providers} = await bootstrapRepo(config, requireCheckout(lookup));',
			'console.log(providers.tracker.name);',
		].join('\n');
		return execFileSync(
			process.execPath,
			['--input-type=module', '-e', script],
			{
				cwd: root,
				encoding: 'utf8',
				env: {...process.env, HOME: home},
			},
		).trim();
	} finally {
		fs.rmSync(root, {recursive: true, force: true});
		fs.rmSync(home, {recursive: true, force: true});
	}
}

test('bootstrap builds the tracker the repo configures', () => {
	expect(bootstrappedTracker()).toBe('beads');
});

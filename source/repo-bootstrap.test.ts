import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';

const here = import.meta.dir;
const BEADS = 'version: 1\nprofiles: {}\nissue_tracker:\n  provider: beads\n';

// Runs bootstrap in a fresh Bun process, as the CLI does, in a repo with these
// config files, then `body`, and returns what it printed.
function bootstrapped(
	files: Record<string, string>,
	body: readonly string[],
): string {
	const root = tempDir('bootstrap-repo-');
	const home = tempDir('bootstrap-home-');
	execFileSync('git', ['init', '-q'], {cwd: root});
	for (const [name, content] of Object.entries(files))
		fs.writeFileSync(path.join(root, name), content);
	const from = (names: string, file: string) =>
		`const {${names}} = await import(${JSON.stringify(path.join(here, file))});`;
	const script = [
		from('bootstrapRepo', 'repo-bootstrap.ts'),
		from('fileConfigSource, openConfig', 'config-repository.ts'),
		from('readCheckout, requireCheckout', 'space-target.ts'),
		from('configPathsOf', 'config.ts'),
		from('followConfigReports', 'config-report.ts'),
		from('getRecentErrors', 'logger.ts'),
		'const lookup = readCheckout(process.env);',
		'const config = await openConfig(fileConfigSource({paths: configPathsOf(lookup)}));',
		'const {providers} = await bootstrapRepo(config, requireCheckout(lookup));',
		...body,
	].join('\n');
	return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: root,
		encoding: 'utf8',
		env: {...process.env, HOME: home},
	}).trim();
}

test('bootstrap builds the tracker the repo configures', () => {
	expect(
		bootstrapped({'.pappardelle.yml': BEADS}, [
			'console.log(providers.tracker.name);',
		]),
	).toBe('beads');
});

/** The rail's lines at a start on a broken local file, then once it reads `fixed`. */
function linesAroundFix(
	local: string,
	fixed: string,
): {broken: string[]; after: string[]} {
	const out = bootstrapped(
		{'.pappardelle.yml': BEADS, '.pappardelle.local.yml': local},
		[
			'const lines = () => getRecentErrors().map(entry => entry.message);',
			'followConfigReports(config);',
			'const broken = lines();',
			`await Bun.write('.pappardelle.local.yml', ${JSON.stringify(fixed)});`,
			'await config.refresh();',
			'console.log(JSON.stringify({broken, after: lines()}));',
		],
	);
	return JSON.parse(out.split('\n').at(-1)!) as {
		broken: string[];
		after: string[];
	};
}

test('the line about a config file whose tracker settings are ignored goes once the config is fixed', () => {
	const {broken, after} = linesAroundFix('agents: [\n', 'backend: tmux\n');
	expect(broken.join('\n')).toContain("of a config file that can't be used");
	expect(after).toStrictEqual([]);
});

test('a fixed config that names another tracker than the one running says Pappardelle has to restart to use it', () => {
	const jira = 'issue_tracker:\n  provider: jira\n';
	for (const broken of ['agents: [\n', jira]) {
		const {after} = linesAroundFix(
			broken,
			`${jira}  base_url: https://x.test\n`,
		);
		expect(after).toStrictEqual([
			'The tracker and VCS host settings changed since Pappardelle started; restart it to use them',
		]);
	}
});

import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {parse} from 'yaml';
import {parseConfigLayer} from './config.ts';
import {unknownKeys} from './config-keys.ts';

const root = path.join(import.meta.dir, '..');
const unknown = (content: string) =>
	unknownKeys({content, layer: parseConfigLayer('config', content)});

test('a misspelled key is named by its path, at every depth', () => {
	expect(
		unknown(`
bogus_key: 1
sous_chef: {enable: true}
agent_profiles: {codex: {command: codex, modle: x}}
agents:
  bot:
    discription: a bot
    attach: {socket: a, sesion: b}
    automations: [{name: a, run: b}, {name: c, run: d, evry: 5m, ignore: [x]}]
profiles:
  api:
    display_name: API
    keyword: [api]
    links: [{url: u, titel: t}]
`),
	).toStrictEqual([
		'bogus_key',
		'sous_chef.enable',
		'agent_profiles.codex.modle',
		'agents.bot.discription',
		'agents.bot.attach.sesion',
		'agents.bot.automations[1].evry',
		'profiles.api.keyword',
		'profiles.api.links[0].titel',
	]);
});

test("names and variables of the user's own are not keys Pappardelle has to know", () => {
	expect(
		unknown(`
state_colors: {In Review: cyan}
agent_profiles: {mine: {command: claude, env: {ANYTHING: '1'}}}
profiles: {anything: {display_name: A, vars: {IOS_DIR: ios}}}
`),
	).toStrictEqual([]);
});

test('a top-level key that only holds an anchor for other keys is not unknown', () => {
	const shared = `
defaults: &defaults {display_name: Shared}
profiles: {api: {<<: *defaults, team_prefix: API}}
`;
	expect(unknown(shared)).toStrictEqual([]);
	expect(
		unknown(shared.replace('&defaults ', '').replace('<<: *defaults, ', '')),
	).toStrictEqual(['defaults']);
});

test('keys only idow reads, and deprecated ones that still work, are known', () => {
	expect(
		unknown(`
issue_tracker: {provider: jira, default_issue_type: Feature}
experimental: {sqliteState: true}
claude: {model: opus, extra_args: [--x]}
post_worktree_init: [{name: a, run: b}]
profiles: {api: {display_name: A, jira: {issue_type: Bug}, github: {label: a}}}
`),
	).toStrictEqual([]);
});

test('the example config and the documented ones have no unknown key', () => {
	const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
	expect(unknown(read('pappardelle.example.yml'))).toStrictEqual([]);
	// A block may show two versions of a key, and some show only a profile's
	// `links:` or an app's `path:`.
	const documented = [
		...read('pappardelle-config.md').matchAll(/^```yaml\n(.*?)^```$/gms),
	]
		.map(([, block]) => block!)
		.filter(block => !/^(links|path):/m.test(block));
	expect(
		documented.flatMap(content =>
			unknownKeys({
				content,
				layer: parse(content, {merge: true, uniqueKeys: false}) as Record<
					string,
					unknown
				>,
			}),
		),
	).toStrictEqual([]);
});

test('an anchor under a name with a space is not an unknown key', () => {
	expect(
		unknown(`
shared bits: &shared {emoji: A}
other bits: 1
profiles: {api: {<<: *shared}}
`),
	).toStrictEqual(['"other bits"']);
});

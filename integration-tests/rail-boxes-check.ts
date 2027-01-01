import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import App from '../source/app.tsx';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import type {TerminalBackend} from '../source/backend-port.ts';
import {clearRecentErrors, createLogger} from '../source/logger.ts';
import {StatusReporter} from '../source/status-report.ts';
import {
	readCheckout,
	requireCheckout,
	type Checkout,
} from '../source/space-target.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {createStateDaos, type StateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {
	TuiServicesProvider,
	type TuiServices,
} from '../source/tui-services.tsx';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import type {TrackerIssue} from '../source/providers/types.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';
import {planConfigMigrations} from '../source/config-migration.ts';

const harness = new StatusHarness();
let services: TuiServices | undefined;
const originalDirectory = process.cwd();
let daos: StateDaos | undefined;
const frames: Array<{scenario: string; frame: string}> = [];
let view: Awaited<ReturnType<typeof render>> | undefined;
let repo: string | undefined;
let checkout: Checkout | undefined;

const issues = new Map<string, TrackerIssue>();
async function seed(count: number, reviewEvery = 0) {
	issues.clear();
	const keys = Array.from(
		{length: count},
		(_, index) => `fixture-${index + 1}`,
	);
	for (const [index, key] of keys.entries()) {
		const inReview = reviewEvery > 0 && index % reviewEvery === 0;
		issues.set(key, {
			identifier: key,
			title: `Rail fixture ${index + 1}`,
			state: inReview
				? {name: 'In Review', type: 'started', color: 'magenta'}
				: {name: 'In Progress', type: 'started', color: 'blue'},
		});
	}

	const {registry} = daos!;
	for (const key of registry.openSpaces()) await registry.remove(key);
	for (const key of keys) await registry.add(key);
}

/** The tmux backend, with a host that draws the pane borders itself, as Rex does. */
function withNativeBorders(backend: TerminalBackend): TerminalBackend {
	return {
		...backend,
		layout: Object.create(backend.layout, {nativeBorders: {value: true}}),
	};
}

// App sizes the rail from stdout.
async function mount({
	width = 80,
	height = 40,
	nativeBorders = false,
}: {width?: number; height?: number; nativeBorders?: boolean} = {}) {
	view?.unmount();
	Object.defineProperties(process.stdout, {
		columns: {value: width, configurable: true},
		rows: {value: height, configurable: true},
	});
	const backend = createBackend(
		'tmux',
		await processBackendDeps(daos!, {
			settings: await readSettings(process.env),
			config: services!.config,
			checkout: checkout!,
		}),
	);
	view = await render(
		React.createElement(
			TuiServicesProvider,
			{services: services!},
			React.createElement(App, {
				startupMigrationPlan: planConfigMigrations(
					services!.config.current().layers,
				),
				daos: daos!,
				backend: nativeBorders ? withNativeBorders(backend) : backend,
				layout: null,
				isStandalone: false,
				commitSha: 'fixture',
				installedVersion: null,
				statusReporter: new StatusReporter(() => true),
			}),
		),
		{width, height},
	);
	return view;
}

async function expectFrame(
	scenario: string,
	check: (lines: string[]) => boolean,
) {
	const frame = await untilSeen(
		() => view?.lastFrame() ?? '',
		current => check(current.split('\n')),
		scenario,
	);
	frames.push({scenario, frame});
	console.log(`PASS rail boxes: ${scenario}`);
	return frame.split('\n');
}

/**
 * Unmount, and end the agents the TUI started on the test server: a partner
 * row the selection passed, or one a fresh mount selected before main was
 * listed. A start still in flight can outlive one kill, so kill until the
 * server stays down.
 */
async function endAgentSessions() {
	view?.unmount();
	view = undefined;
	let quiet = 0;
	for (let tries = 0; quiet < 3 && tries < 50; tries++) {
		let running = true;
		try {
			await harness.tmux(['list-sessions']);
		} catch {
			running = false;
		}

		if (running) {
			quiet = 0;
			await harness.tmux(['kill-server']).catch(() => undefined);
		} else quiet++;
		await Bun.sleep(200);
	}
}

const topBorder = (lines: string[], title: string) =>
	lines.findIndex(line => line.startsWith(`╭─ ${title}`));

const startsWithRows = (rows: string[]) => (lines: string[]) =>
	rows.every((row, index) => lines[index]?.includes(row));

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	checkout = requireCheckout(readCheckout(process.env));
	repo = checkout.repoName;
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\ndefault_profile: fixture\nlist_view:\n  group_by: status\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\n',
	);
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	daos = createStateDaos({repo, stateDir});
	services = await fileTuiServices(daos.spaceState, checkout);
	const {tracker, vcs} = services.providers;
	tracker.getIssue = async key => issues.get(key) ?? null;
	tracker.getIssueCached = key => issues.get(key) ?? null;
	tracker.getIssues = async keys =>
		new Map(keys.map(key => [key, issues.get(key) ?? null]));
	const polls: Array<Map<string, string>> = [];
	vcs.getBulkRailStatus = async (_keys, worktrees) => {
		polls.push(new Map(worktrees));
		return new Map();
	};

	await seed(3, 3);
	await mount();
	const split = await expectFrame(
		'two boxes: the workspace in the top border, spaces counted in the rail border',
		lines =>
			topBorder(lines, `🍝 ${repo}`) === 0 &&
			lines.some(
				line => line.startsWith('╭─ rail') && line.endsWith(' 3 spaces ─╮'),
			) &&
			lines.some(line => line.includes('fixture-3')),
	);
	// Frame, status row, then the sous-chef row.
	assert.match(split[1]!, /^│\s+│$/, 'status row is reserved above the agents');
	assert.match(split[2]!, /main/, 'agent row follows the status row');
	assert.match(split[3]!, /^╰─+╯$/, 'workspace box closes after the agents');
	assert.equal(topBorder(split, 'rail'), 4, 'rail box sits right below');
	assert.ok(
		split.some(line => line.includes('In Progress (2)')),
		'rail box keeps the group headers',
	);
	assert.ok(!split.some(line => line.startsWith('├')), 'no divider');

	await view!.stdin.write('/');
	await view!.stdin.write('fixture-2');
	const search = await expectFrame(
		'search merges the boxes into one flat list with the match count',
		lines =>
			lines[0]!.endsWith(' 1 match ─╮') &&
			topBorder(lines, 'rail') === -1 &&
			lines.some(line => line.includes('fixture-2')),
	);
	assert.ok(
		!search.some(line => line.includes('In Progress (')),
		'search has no group headers',
	);
	assert.match(search[1]!, /\/ fixture-2/, 'search row leads the box');
	await view!.stdin.write('zzz');
	await expectFrame(
		'no matches: the body says so and the border has no count',
		lines =>
			lines.some(line => line.includes('No matches.')) &&
			/^╭─ 🍝 [^─]*─+╮$/.test(lines[0]!),
	);
	await view!.stdin.write('\u001B');
	await expectFrame(
		'escape restores both boxes',
		lines => topBorder(lines, 'rail') > 0,
	);
	// Regression check: the search row's input takes over typing mid-write.
	await view!.stdin.write('/fixture-2');
	await expectFrame(
		'a search typed in one write keeps each character once',
		lines =>
			/\/ fixture-2 *│$/.test(lines[1]!) && lines[0]!.endsWith(' 1 match ─╮'),
	);
	await view!.stdin.write('\u001B');
	await expectFrame(
		'escape restores both boxes after a one-write search',
		lines => topBorder(lines, 'rail') > 0,
	);
	await view!.stdin.write('/fixture-2\u001B[27u/fixture-3');
	await expectFrame(
		'a search closed and reopened in one write starts empty',
		lines =>
			/\/ fixture-3 *│$/.test(lines[1]!) && lines[0]!.endsWith(' 1 match ─╮'),
	);
	await view!.stdin.write('\u001B');
	await expectFrame(
		'escape restores both boxes after a reopened search',
		lines => topBorder(lines, 'rail') > 0,
	);
	// The keypad's keys under the kitty keyboard protocol: /, 2 and Enter.
	await view!.stdin.write('\u001B[57410u\u001B[57401u');
	await expectFrame('the keypad types a search', lines =>
		/\/ 2 *│$/.test(lines[1]!),
	);
	await view!.stdin.write('\u001B[57414ux');
	await expectFrame("the keypad's Enter selects the match", lines =>
		lines.some(line => line.includes('Close space fixture-2?')),
	);
	await view!.stdin.write('\u001B');
	await expectFrame('the close dialog closes', lines =>
		lines.every(line => !line.includes('Close space')),
	);
	// A dialog opened by a key takes the rest of the write: the second ? closes
	// the help the first one opened.
	await view!.stdin.write('??');
	await expectFrame(
		'help opened and closed in one write leaves the rail',
		lines =>
			topBorder(lines, 'rail') > 0 &&
			!lines.some(line => line.includes('Keyboard Shortcuts')),
	);

	// A click is not a key, so it is committed before the key after it in the
	// same write only if its handler commits it.
	const rows = view!.lastFrame().split('\n');
	const clicked = rows.findIndex(line => line.includes('fixture-1'));
	assert.ok(clicked > 0, 'fixture-1 row is on screen');
	const click = `\u001B[<0;6;${clicked + 1}M\u001B[<0;6;${clicked + 1}m`;
	await view!.stdin.write(click + 'x');
	await expectFrame(
		'a click then x in one write closes the clicked space',
		lines => lines.some(line => line.includes('Close space fixture-1?')),
	);
	await view!.stdin.write('\u001B');
	await expectFrame('the clicked space dialog closes', lines =>
		lines.every(line => !line.includes('Close space')),
	);

	await view!.stdin.write('/');
	const matches = await expectFrame('an empty search lists every row', lines =>
		lines[0]!.endsWith(' 4 matches ─╮'),
	);
	const match = matches.findIndex(line => line.includes('fixture-2'));
	await view!.stdin.write(
		`\u001B[<0;6;${match + 1}M\u001B[<0;6;${match + 1}m\rx`,
	);
	await expectFrame(
		'a click on a match then Enter in one write selects that match',
		lines => lines.some(line => line.includes('Close space fixture-2?')),
	);
	await view!.stdin.write('\u001B');

	// The first poll after start runs before the rows have their worktrees.
	const worktreePath = path.join(harness.root, 'fixture-1');
	mkdirSync(worktreePath);
	await daos.spaceIdentities.record(
		newSpaceIdentity({repo, key: 'fixture-1', worktreePath, socket: 'none'}),
	);
	polls.length = 0;
	await mount();
	await untilSeen(
		() => polls.length,
		count => count > 0,
		'the first PR poll',
	);
	assert.deepEqual(
		[...polls[0]!],
		[['fixture-1', worktreePath]],
		"the first PR poll reads the space's worktree",
	);

	await seed(60);
	await mount();
	await expectFrame('a long list shows its range in the rail border', lines =>
		lines.some(line => /^╭─ rail.* 1-\d+\/60 ─╮$/.test(line)),
	);
	for (let step = 0; step < 50; step++) await view!.stdin.write('j');
	const scrolled = await expectFrame(
		'scrolling moves the range and keeps the agent rows in view',
		lines => lines.some(line => /^╭─ rail.* (?!1-)\d+-\d+\/60 ─╮$/.test(line)),
	);
	assert.match(scrolled[2]!, /main/, 'sous-chef row stays put while scrolling');

	await seed(0);
	await mount();
	const empty = await expectFrame(
		'no workspaces: no count in the rail border',
		lines => lines.some(line => line.includes('No spaces found')),
	);
	assert.match(
		empty[topBorder(empty, 'rail')]!,
		/^╭─ rail ─+╮$/,
		'rail border has no count',
	);

	// The selection reads the rail as grouped, not as listed: with fixture-2 In
	// Progress above the In Review rows, closing it selects fixture-3, where
	// the flat rail would take fixture-1.
	const expectSelected = async (scenario: string, key: string) => {
		await view!.stdin.write('x');
		await expectFrame(scenario, lines =>
			lines.some(line => line.includes(`Close space ${key}?`)),
		);
		await view!.stdin.write('\u001B');
		await expectFrame(`${scenario}: the dialog closes`, lines =>
			lines.every(line => !line.includes('Close space')),
		);
	};

	await seed(3, 2);
	await mount();
	await view!.stdin.write('j');
	await expectSelected('the In Progress space is selected', 'fixture-2');
	await daos.registry.remove('fixture-2');
	await expectFrame('the closed space leaves the rail', lines =>
		lines.every(line => !line.includes('fixture-2')),
	);
	await expectSelected(
		'closing it selects the next row the grouped rail draws',
		'fixture-3',
	);

	// A native-border rail too short for everything gives up the agents
	// divider, then the empty list's text, before an agent row.
	const nativeRail = async (height: number, rows: string[]) => {
		await mount({width: 40, height, nativeBorders: true});
		clearRecentErrors();
		await expectFrame(
			`a ${height}-row native-border rail draws ${rows.join(', ')}`,
			startsWithRows(rows),
		);
	};
	const [title, agents, main, partner, rail] = [
		'🍝',
		'agents',
		'main',
		'ops',
		'rail',
	];
	await seed(0);
	await nativeRail(4, [title, main, rail]);
	await nativeRail(5, [title, agents, main, rail]);

	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\ndefault_profile: fixture\nlist_view:\n  group_by: status\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\nagents:\n  ops:\n    description: Keeps the deploys moving\n',
	);
	await services!.config.refresh();

	await nativeRail(4, [title, main, partner, rail]);
	await nativeRail(5, [title, main, partner, rail]);
	await nativeRail(6, [title, agents, main, partner, rail]);
	await seed(3);
	await nativeRail(6, [title, main, partner, rail, 'In Progress', 'fixture-3']);
	await nativeRail(7, [title, agents, main, partner, rail, 'In Progress']);
	// The error count sits at the right end of the title row, so the divider
	// keeps its row.
	createLogger('rail-boxes-check').error('Fixture fault');
	await expectFrame(
		'an error count shares the title row of a 7-row native-border rail',
		lines =>
			lines[0]!.includes(title) &&
			lines[0]!.endsWith(' 1 error (e)') &&
			[agents, main, partner, rail, 'In Progress'].every((row, index) =>
				lines[index + 1]?.includes(row),
			),
	);
	clearRecentErrors();
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\ndefault_profile: fixture\nlist_view:\n  group_by: status\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\nagents:\n  ops:\n    description: Keeps the deploys going\n',
	);
	await services!.config.refresh();
	const message = 'Config reloaded';
	await expectFrame(
		"a message takes the agents divider's row in a 7-row native-border rail",
		startsWithRows([
			title,
			message,
			main,
			partner,
			rail,
			'In Progress',
			'fixture-3',
		]),
	);

	// Eight rows hold the group header or the status row beside a space, not
	// both.
	await seed(8);
	await mount({width: 40, height: 8});
	await expectFrame(
		'an 8-row pane has no status row with the selection on main',
		lines => topBorder(lines, 'rail') === 4 && lines[6]!.includes('fixture-8'),
	);
	await view!.stdin.write('jjj');
	await expectFrame(
		'an 8-row pane keeps its rows as the selection enters the rail box',
		lines => topBorder(lines, 'rail') === 4 && lines[6]!.includes('fixture-7'),
	);

	// Seven rows leave the list one, which goes to a space, not its header.
	await seed(3);
	await mount({width: 40, height: 7});
	await expectFrame(
		'a 7-row pane shows a space with the selection on main',
		lines =>
			topBorder(lines, 'rail') === 4 &&
			lines[5]!.includes('fixture-3') &&
			lines[6]!.startsWith('╰─'),
	);
	await mount({width: 40, height: 6});
	await expectFrame('a 6-row pane draws no row over its border', lines =>
		/^╰─+╯$/.test(lines[5] ?? ''),
	);

	// A partner agent's children sit under its row in the workspace box, out of
	// the rail box's groups and count.
	await seed(3);
	for (const key of ['fixture-1', 'fixture-3'])
		await daos.spaceParents.record({key, parent: 'ops', kind: 'partner'});
	await mount();
	const station = await expectFrame(
		"a partner agent's children hang off its row in the workspace box",
		lines =>
			lines.some(line => line.includes('ops +2')) &&
			lines.some(
				line => line.startsWith('╭─ rail') && line.endsWith(' 1 space ─╮'),
			),
	);
	const opsRow = station.findIndex(line => line.includes('ops +2'));
	assert.match(
		station[opsRow + 1]!,
		/├─\S+ 3 Rail fixture 3/,
		'first child under ops',
	);
	assert.match(
		station[opsRow + 2]!,
		/└─\S+ 1 Rail fixture 1/,
		'last child under ops',
	);
	assert.match(
		station[opsRow + 3]!,
		/^╰─+╯$/,
		'workspace box closes after the children',
	);
	assert.ok(
		station
			.slice(topBorder(station, 'rail'))
			.some(line => line.includes('fixture-2')),
		'a space with no parent stays in the rail box',
	);

	// The selection follows the rows as drawn, not the order spaces are listed
	// in, when a space closes under it: ops's last child hands it to the
	// sibling above, not to fixture-2 in the rail box.
	for (let step = 0; step < 3; step++) await view!.stdin.write('j');
	await expectSelected("ops's last child is selected", 'fixture-1');
	await daos.registry.remove('fixture-1');
	await expectFrame('the closed child leaves the rail', lines =>
		lines.some(line => line.includes('ops +1')),
	);
	await expectSelected(
		"closing ops's last child selects the sibling above it",
		'fixture-3',
	);
	await daos.registry.add('fixture-1');
	await expectFrame('the closed child is listed under ops again', lines =>
		lines.some(line => line.includes('ops +2')),
	);

	// Partner edits apply to the running rail, with no remount.
	const withAgents = (
		agents: string,
		{layout = 'single_line', primary = 'key'} = {},
	) =>
		`version: 1\ndefault_profile: fixture\nlist_view:\n  group_by: status\n  layout: ${layout}\n  primary: ${primary}\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\nagents:\n${agents}`;
	const ops = '  ops:\n    description: Keeps the deploys moving\n';
	const qa = '  qa:\n    description: Tries the builds\n';
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		withAgents(ops + qa),
	);
	await services!.config.refresh();
	await expectFrame(
		'a partner added to agents: gets its row and the rail says the config reloaded',
		lines =>
			lines.some(line => / qa\b/.test(line)) &&
			lines.some(line => line.includes('Config reloaded')),
	);
	writeFileSync(path.join(harness.root, '.pappardelle.yml'), withAgents(qa));
	await services!.config.refresh();
	await expectFrame(
		'a removed partner with children keeps its row, marked removed',
		lines => lines.some(line => line.includes('ops +2 removed')),
	);
	writeFileSync(path.join(harness.root, '.pappardelle.yml'), withAgents(ops));
	await services!.config.refresh();
	await expectFrame(
		'a removed partner with no children loses its row',
		lines =>
			!lines.some(line => / qa\b/.test(line)) &&
			lines.some(line => line.includes('ops +2')) &&
			!lines.some(line => line.includes('removed')),
	);
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		withAgents(ops) + 'profiles: [\n',
	);
	await services!.config.refresh();
	await expectFrame('an invalid edit keeps the partner rows', lines =>
		lines.some(line => line.includes('ops +2')),
	);
	rmSync(path.join(harness.root, '.pappardelle.yml'));
	await services!.config.refresh();
	await expectFrame(
		'a config that reads as missing keeps the partner rows',
		lines =>
			lines.some(line => line.includes('ops +2')) &&
			!lines.some(line => line.includes('removed')),
	);
	services!.config.watch();
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		withAgents(ops + qa),
	);
	await expectFrame(
		'a saved edit reaches the rail through the watch, with no refresh',
		lines => lines.some(line => / qa\b/.test(line)),
	);
	writeFileSync(path.join(harness.root, '.pappardelle.yml'), withAgents(ops));
	await expectFrame('the watch takes the partner out again', lines =>
		lines.every(line => !/ qa\b/.test(line)),
	);

	// With every open space under a partner, a message shows beside every child
	// row an idle rail does.
	const leadRowsWith = async (primary: 'key' | 'title') => {
		writeFileSync(
			path.join(harness.root, '.pappardelle.yml'),
			withAgents(ops, {layout: 'two_line', primary}),
		);
		await services!.config.refresh();
	};

	const blank = `│${' '.repeat(38)}│`;
	const [first, second, third] = [
		'3 Rail fixture 3',
		'2 Rail fixture 2',
		'1 Rail fixture 1',
	];
	for (const {children, height, nativeBorders, idle, busy} of [
		{
			children: 3,
			height: 10,
			nativeBorders: true,
			idle: [title, agents, main, 'ops +3', first, second, third, rail],
			busy: [
				title,
				message,
				agents,
				main,
				'ops +3',
				first,
				second,
				third,
				rail,
			],
		},
		{
			children: 1,
			height: 7,
			nativeBorders: true,
			idle: [title, agents, main, 'ops +1', rail],
			busy: [title, message, agents, main, 'ops +1', rail],
		},
		{
			children: 3,
			height: 10,
			nativeBorders: false,
			idle: [title, blank, main, 'ops +3', first, second, '╰', '╭─ rail'],
			busy: [title, message, main, 'ops +3', first, second, '╰', '╭─ rail'],
		},
	]) {
		const at = `a ${height}-row ${nativeBorders ? 'native-border' : 'framed'} rail with only ${children} of a partner's children`;
		await seed(children);
		for (let n = 1; n <= children; n++)
			await daos.spaceParents.record({
				key: `fixture-${n}`,
				parent: 'ops',
				kind: 'partner',
			});
		await leadRowsWith('key');
		await mount({width: 40, height, nativeBorders});
		clearRecentErrors();
		await expectFrame(`${at}, idle`, startsWithRows(idle));
		await leadRowsWith('title');
		await expectFrame(`${at}, with a message`, startsWithRows(busy));
	}

	writeFileSync(path.join(harness.root, '.pappardelle.yml'), withAgents(ops));
	await services!.config.refresh();

	// A station taller than half the rows the boxes share scrolls inside the
	// workspace box, so the rail box keeps its rows.
	await seed(60);
	for (let n = 1; n <= 30; n++)
		await daos.spaceParents.record({
			key: `fixture-${n}`,
			parent: 'ops',
			kind: 'partner',
		});
	await mount();
	const railRange = (lines: string[]) =>
		lines.some(line => /^╭─ rail.* 1-\d+\/30 ─╮$/.test(line));
	const tall = await expectFrame(
		'a station taller than its share shows its range and leaves the rail box its rows',
		lines => lines[0]!.endsWith(' 1-17/32 ─╮') && railRange(lines),
	);
	assert.match(tall[2]!, /main/, 'the box starts at its top');
	assert.equal(
		topBorder(tall, 'rail'),
		20,
		'the rail box takes the other half',
	);
	for (let step = 0; step < 20; step++) await view!.stdin.write('j');
	await expectFrame(
		'the workspace box scrolls with a selection among the children',
		lines => / (?!1-)\d+-\d+\/32 ─╮$/.test(lines[0]!) && railRange(lines),
	);

	await mount({width: 22});
	await expectFrame(
		'a 22-column rail still shows both ranges',
		lines => lines[0]!.endsWith(' 1-17/32 ─╮') && railRange(lines),
	);

	// Many partner agents: the workspace box shows its first 3 rows while a
	// ticket is selected, so a phone's rail box keeps its rows, and every row
	// again with main selected. PgUp and PgDown move between the boxes.
	// Unmounted first: a partner added to a running TUI's config starts. The
	// j presses above passed ops, which started its agent.
	await endAgentSessions();
	for (let n = 1; n <= 30; n++) await daos.spaceParents.remove(`fixture-${n}`);
	const bots = ['b1', 'b2', 'b3', 'b4', 'b5']
		.map(name => `  ${name}:\n    description: Bot ${name}\n`)
		.join('');
	await seed(6);
	const pageUp = '\u001B[5~';
	const pageDown = '\u001B[6~';
	const shownBots = (lines: string[]) =>
		['b1', 'b2', 'b3', 'b4', 'b5'].filter(name =>
			lines.some(line => new RegExp(` ${name}\\b`).test(line)),
		);
	for (const grouping of ['grouped', 'flat']) {
		await endAgentSessions();
		writeFileSync(
			path.join(harness.root, '.pappardelle.yml'),
			grouping === 'grouped'
				? withAgents(bots)
				: withAgents(bots).replace('list_view:\n  group_by: status\n', ''),
		);
		await services!.config.refresh();
		for (const nativeBorders of [false, true]) {
			const box = `${grouping}, ${nativeBorders ? 'native-border' : 'framed'}`;
			await mount({height: 20, nativeBorders});
			// PgUp, not k: selecting a launched partner would start it.
			await view!.stdin.write(pageUp);
			await expectFrame(
				`${box}: with main selected, the workspace box shows every agent`,
				lines => shownBots(lines).length === 5,
			);
			await view!.stdin.write(pageDown);
			const collapsed = await expectFrame(
				`${box}: PgDown selects a ticket and the workspace box keeps its first 3 rows`,
				lines =>
					shownBots(lines).join(',') === 'b1,b2' &&
					lines.some(line => /[ ━]6[ ━]agents[ ━]/.test(line)),
			);
			assert.ok(
				collapsed.filter(line => line.includes('fixture-')).length >= 6,
				'the rail box takes the rows the agents gave up',
			);
			await view!.stdin.write('j');
			await view!.stdin.write('x');
			const dialog = await expectFrame(`${box}: a ticket is selected`, lines =>
				lines.some(line => line.includes('Close space fixture-')),
			);
			const ticket = /Close space (fixture-\d+)\?/.exec(dialog.join('\n'))![1]!;
			await view!.stdin.write('\u001B');
			await expectFrame(`${box}: the dialog closes`, lines =>
				lines.every(line => !line.includes('Close space')),
			);
			await view!.stdin.write(pageUp);
			await expectFrame(
				`${box}: PgUp goes back to main and shows every agent again`,
				lines => shownBots(lines).length === 5,
			);
			await view!.stdin.write(pageDown);
			await expectSelected(
				`${box}: PgDown goes back to the ticket selected last`,
				ticket,
			);
			// The count is the only sign of the hidden agents, so a narrow rail keeps it.
			await mount({width: 22, height: 20, nativeBorders});
			await view!.stdin.write(pageDown);
			await expectFrame(
				`${box}: a 22-column rail keeps the count of a collapsed box`,
				lines =>
					shownBots(lines).join(',') === 'b1,b2' &&
					lines.some(line => /[ ━]6[ ━]agents[ ━]/.test(line)),
			);
		}
	}

	// A partner's child is a row of the workspace box: PgDown leaves it for the
	// tickets, and PgUp goes back to it.
	await endAgentSessions();
	for (const key of ['fixture-1', 'fixture-2'])
		await daos.spaceParents.record({key, parent: 'b1', kind: 'partner'});
	await mount({height: 30});
	await expectFrame("b1's children are listed under its row", lines =>
		lines.some(line => line.includes('b1 +2')),
	);
	await view!.stdin.write('jj');
	await expectSelected("b1's first child is selected", 'fixture-2');
	await view!.stdin.write(pageDown);
	await expectFrame(
		"PgDown from a partner's child selects a ticket, and the box counts the agents without the children",
		lines =>
			shownBots(lines).join(',') === 'b1' &&
			lines.some(line => line.includes(' 6 agents ')),
	);
	await view!.stdin.write(pageUp);
	await expectFrame(
		"PgUp from a ticket shows a partner's children and every agent again",
		lines =>
			shownBots(lines).length === 5 &&
			topBorder(lines, 'rail') > 0 &&
			['1', '2'].every(n =>
				lines.some(line => line.includes(`Rail fixture ${n}`)),
			),
	);
	await expectSelected("PgUp goes back to the partner's child", 'fixture-2');

	await endAgentSessions();
	writeFileSync(
		path.join(harness.root, 'rail-boxes.json'),
		JSON.stringify({frames}, null, 2),
	);
	console.log(
		`Rail evidence ${harness.root}/rail-boxes.json (--keep preserves it)`,
	);
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	services?.config.close();
	view?.unmount();
	process.chdir(originalDirectory);
	await harness.cleanup();
	if (repo)
		rmSync(path.join(homedir(), '.pappardelle', 'repos', repo), {
			recursive: true,
			force: true,
		});
}

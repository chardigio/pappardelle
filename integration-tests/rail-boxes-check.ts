import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import App from '../source/app.tsx';
import {createBackend, processBackendDeps} from '../source/backends.ts';
import type {TerminalBackend} from '../source/backend-port.ts';
import {StatusReporter} from '../source/status-report.ts';
import {getRepoName, readConfig} from '../source/config.ts';
import {createStateDaos, type StateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {initTmuxState} from '../source/tmux.ts';
import {
	createIssueTracker,
	createVcsHost,
	resetProviders,
} from '../source/providers/index.ts';
import type {TrackerIssue} from '../source/providers/types.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';
import {planConfigMigrations} from '../source/config-migration.ts';

const harness = new StatusHarness();
const originalDirectory = process.cwd();
let daos: StateDaos | undefined;
const frames: Array<{scenario: string; frame: string}> = [];
let view: Awaited<ReturnType<typeof render>> | undefined;
let repo: string | undefined;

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
	const backend = createBackend('tmux', await processBackendDeps(daos!));
	view = await render(
		React.createElement(App, {
			startupConfig: await readConfig(),
			startupMigrationPlan: await planConfigMigrations(),
			daos: daos!,
			backend: nativeBorders ? withNativeBorders(backend) : backend,
			layout: null,
			isStandalone: false,
			commitSha: 'fixture',
			installedVersion: null,
			statusReporter: new StatusReporter(() => true),
		}),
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

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	repo = getRepoName();
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\ndefault_profile: fixture\nlist_view:\n  group_by: status\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\n',
	);
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	daos = createStateDaos({repo, stateDir});
	initTmuxState(daos);
	const tracker = createIssueTracker({provider: 'beads'});
	tracker.getIssue = async key => issues.get(key) ?? null;
	tracker.getIssueCached = key => issues.get(key) ?? null;
	tracker.getIssues = async keys =>
		new Map(keys.map(key => [key, issues.get(key) ?? null]));
	const vcs = createVcsHost();
	vcs.getBulkRailStatus = async () => new Map();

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

	await seed(60);
	await mount();
	await expectFrame('a long list shows its range in the rail border', lines =>
		lines.some(line => /^╭─ rail.* 1-\d+ of 60 ─╮$/.test(line)),
	);
	for (let step = 0; step < 50; step++) await view!.stdin.write('j');
	const scrolled = await expectFrame(
		'scrolling moves the range and keeps the agent rows in view',
		lines =>
			lines.some(line => /^╭─ rail.* (?!1-)\d+-\d+ of 60 ─╮$/.test(line)),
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

	// Many partner agents: the workspace box shows its first 3 rows while a
	// ticket is selected, so a phone's rail box keeps its rows, and every row
	// again with an agent selected. PgUp and PgDown move between the boxes.
	await endAgentSessions();
	await seed(6);
	const bots = ['b1', 'b2', 'b3', 'b4', 'b5'];
	const pageUp = '\u001B[5~';
	const pageDown = '\u001B[6~';
	const shownBots = (lines: string[]) =>
		bots.filter(name =>
			lines.some(line => new RegExp(` ${name}\\b`).test(line)),
		);
	const isCollapsed = (lines: string[]) =>
		shownBots(lines).join(',') === 'b1,b2' &&
		lines.some(line => line.includes(' 6 agents '));
	for (const [grouping, listView] of [
		['grouped', 'list_view:\n  group_by: status\n'],
		['flat', ''],
	] as const) {
		await endAgentSessions();
		writeFileSync(
			path.join(harness.root, '.pappardelle.yml'),
			`version: 1\ndefault_profile: fixture\n${listView}profiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\nagents:\n${bots
				.map(name => `  ${name}:\n    description: Bot ${name}\n`)
				.join('')}`,
		);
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
				isCollapsed,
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
			const question = /Close space fixture-\d+\?/.exec(dialog.join('\n'))![0];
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
			await view!.stdin.write('x');
			await expectFrame(
				`${box}: PgDown goes back to the ticket selected last`,
				lines => lines.some(line => line.includes(question)),
			);
			await view!.stdin.write('\u001B');
		}
	}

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
	view?.unmount();
	resetProviders();
	process.chdir(originalDirectory);
	await harness.cleanup();
	if (repo)
		rmSync(path.join(homedir(), '.pappardelle', 'repos', repo), {
			recursive: true,
			force: true,
		});
}

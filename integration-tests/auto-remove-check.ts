import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import App from '../source/app.tsx';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import {planConfigMigrations} from '../source/config-migration.ts';
import type {TrackerIssue} from '../source/providers/types.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {StatusReporter} from '../source/status-report.ts';
import {requireStarted, startProcess} from '../source/subprocess.ts';
import {runStatusTmux} from '../source/program-status-monitor.ts';
import {INNER_SOCKET} from '../source/state-env.ts';
import {TuiServicesProvider} from '../source/tui-services.tsx';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';

// auto_remove_when_done over a done parent whose child is still being set up:
// the parent stays, and goes once that start ends, though the child never had
// a row in the rail. Opened again with its issue open, it stays until the
// issue is done, and every removal runs its deinit command.

const harness = new StatusHarness();
const originalDirectory = process.cwd();
const parent = 'epic-1';
const child = 'epic-1.1';
let view: Awaited<ReturnType<typeof render>> | undefined;
const frame = async () => {
	await view!.renderOnce();
	return view!.lastFrame();
};

// The server the app runs its spaces on; the guard keeps it from the live one.
const tmux = async (args: string[]) =>
	runStatusTmux(['-L', INNER_SOCKET, '-f', '/dev/null', ...args]);

// Stands for the child's idow.
const setup = requireStarted(startProcess('sleep', ['600']));

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\nauto_remove_when_done: true\ndefault_profile: fixture\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\npre_workspace_deinit:\n  - name: record\n    run: echo removed >> deinit.log\n',
	);
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	const identity = newSpaceIdentity({
		repo,
		key: parent,
		worktreePath: harness.root,
		socket: INNER_SOCKET,
	});
	await daos.spaceIdentities.record(identity);
	const open = async () => {
		await tmux(['new-session', '-d', '-s', identity.tmux.agentSession, 'cat']);
		await daos.registry.add(parent);
	};
	const deinitRuns = async () => {
		const ran = Bun.file(path.join(harness.root, 'deinit.log'));
		if (!(await ran.exists())) return 0;
		const text = await ran.text();
		return text.trim().split('\n').length;
	};

	const untilClosed = async (what: string) => {
		await untilSeen(
			() => daos.registry.phase(parent).kind,
			phase => phase === 'unknown',
			what,
			25_000,
		);
		await untilSeen(
			frame,
			shown => !shown.includes(parent),
			'the rail drops the closed parent',
		);
	};

	await open();
	await daos.spaceParents.record({
		key: child,
		parent,
		kind: 'space',
		baseBranch: parent,
	});
	await daos.registry.reserveStart(child, setup.pid);

	const services = await fileTuiServices(daos.spaceState, checkout);
	const done: TrackerIssue = {
		identifier: parent,
		title: 'Done parent',
		state: {name: 'Done', type: 'completed', color: 'gray'},
	};
	const reopened: TrackerIssue = {
		identifier: parent,
		title: 'Reopened parent',
		state: {name: 'In Progress', type: 'started', color: 'blue'},
	};
	let current = done;
	const cached = new Map<string, TrackerIssue>();
	const {tracker, vcs} = services.providers;
	tracker.getIssueCached = key => cached.get(key) ?? null;
	tracker.forgetIssue = key => {
		cached.delete(key);
	};
	tracker.getIssue = async key => {
		if (key === parent) cached.set(key, current);
		return tracker.getIssueCached(key);
	};
	tracker.getIssues = async keys =>
		new Map(
			await Promise.all(
				keys.map(async key => [key, await tracker.getIssue(key)] as const),
			),
		);
	vcs.getBulkRailStatus = async () => new Map();
	view = await render(
		React.createElement(
			TuiServicesProvider,
			{services},
			React.createElement(App, {
				startupMigrationPlan: planConfigMigrations(
					services.config.current().layers,
				),
				daos,
				backend: createBackend(
					'tmux',
					await processBackendDeps(daos, {
						settings: await readSettings(process.env),
						config: services.config,
						checkout,
					}),
				),
				layout: null,
				isStandalone: false,
				commitSha: 'fixture',
				installedVersion: null,
				statusReporter: new StatusReporter(() => true),
			}),
		),
	);

	const listed = await untilSeen(
		frame,
		current => current.includes('Done parent'),
		'the rail lists the done parent',
	);
	assert.ok(!listed.includes('child spaces open'), listed);
	assert.deepEqual(daos.registry.openSpaces(), [parent]);
	console.log('PASS actual App: a done parent stays while a child is starting');

	setup.kill();
	await setup.exited;
	await untilClosed(
		'the done parent closes once the start of its child has ended',
	);
	assert.equal(await deinitRuns(), 1);
	console.log('PASS actual App: the parent goes once that start has ended');

	current = reopened;
	await open();
	const reopenedRail = await untilSeen(
		frame,
		shown => shown.includes('Reopened parent'),
		'the rail lists the parent opened again',
	);
	assert.ok(!reopenedRail.includes('Done parent'), reopenedRail);
	assert.deepEqual(daos.registry.openSpaces(), [parent]);
	assert.equal(await deinitRuns(), 1);
	console.log('PASS actual App: opened again with its issue open, it stays');

	current = done;
	await untilClosed('the parent closes when its issue is done again');
	assert.equal(await deinitRuns(), 2);
	await open();
	await untilClosed('a parent opened again with its issue still done closes');
	assert.equal(await deinitRuns(), 3);
	console.log('PASS actual App: each removal ran the deinit command');
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	setup.kill();
	view?.unmount();
	await tmux(['kill-server']);
	process.chdir(originalDirectory);
	await harness.cleanup();
}

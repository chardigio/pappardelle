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
// a row in the rail.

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
		'version: 1\nauto_remove_when_done: true\ndefault_profile: fixture\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\n',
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
	await tmux(['new-session', '-d', '-s', identity.tmux.agentSession, 'cat']);
	await daos.registry.add(parent);
	await daos.spaceParents.record({
		key: child,
		parent,
		kind: 'space',
		baseBranch: parent,
	});
	await daos.registry.reserveStart(child, setup.pid);

	const services = await fileTuiServices(daos.spaceState, checkout);
	const issue: TrackerIssue = {
		identifier: parent,
		title: 'Done parent',
		state: {name: 'Done', type: 'completed', color: 'gray'},
	};
	const issueOf = (key: string) => (key === parent ? issue : null);
	const {tracker, vcs} = services.providers;
	tracker.getIssue = async key => issueOf(key);
	tracker.getIssueCached = issueOf;
	tracker.getIssues = async keys =>
		new Map(keys.map(key => [key, issueOf(key)]));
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
	await untilSeen(
		() => daos.registry.openSpaces(),
		open => open.length === 0,
		'the done parent closes once the start of its child has ended',
		25_000,
	);
	console.log('PASS actual App: the parent goes once that start has ended');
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

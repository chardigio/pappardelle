import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import App from '../source/app.tsx';
import {createBackend, processBackendDeps} from '../source/backends.ts';
import {StatusReporter} from '../source/status-report.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {getRecentErrors} from '../source/logger.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {closeStateDb, stateDbPath} from '../source/state-db.ts';
import {initTmuxState} from '../source/tmux.ts';
import {
	TuiServicesProvider,
	type TuiServices,
} from '../source/tui-services.tsx';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import type {TrackerIssue} from '../source/providers/types.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';
import {planConfigMigrations} from '../source/config-migration.ts';

// The rail over a state.db that SQLite refuses to open: it has to draw, list
// no space it cannot read, report the problem, and list the space once the
// database can be read, without being started again.

const harness = new StatusHarness();
let services: TuiServices | undefined;
const originalDirectory = process.cwd();
const key = 'fixture-1';
let view: Awaited<ReturnType<typeof render>> | undefined;
const frame = async () => {
	await view!.renderOnce();
	return view!.lastFrame();
};

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\ndefault_profile: fixture\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\n',
	);
	// The database that replaces the unreadable one, with the space open.
	const readableDir = path.join(harness.root, 'readable');
	await prepareStateDb({stateDir: readableDir});
	const replacement = createStateDaos({repo, stateDir: readableDir});
	await replacement.registry.add(key);
	replacement.disconnectStatusDaemon();
	closeStateDb(stateDbPath(readableDir));
	const stateDir = path.join(harness.root, 'state');
	mkdirSync(stateDir, {recursive: true});
	const dbPath = path.join(stateDir, 'state.db');
	writeFileSync(dbPath, 'not a database '.repeat(600));
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	services = await fileTuiServices(daos.spaceState, checkout);
	initTmuxState(daos, services.config, checkout);
	const issue: TrackerIssue = {
		identifier: key,
		title: 'Unreadable state fixture',
		state: {name: 'Open', type: 'unstarted', color: 'gray'},
	};
	const {tracker, vcs} = services.providers;
	tracker.getIssue = async candidate => (candidate === key ? issue : null);
	tracker.getIssueCached = candidate => (candidate === key ? issue : null);
	tracker.getIssues = async candidates =>
		new Map(
			candidates.map(candidate => [
				candidate,
				candidate === key ? issue : null,
			]),
		);
	vcs.getBulkRailStatus = async () => new Map();
	view = await render(
		React.createElement(
			TuiServicesProvider,
			{services: services!},
			React.createElement(App, {
				startupMigrationPlan: planConfigMigrations(
					services!.config.current().layers,
				),
				daos,
				backend: createBackend(
					'tmux',
					await processBackendDeps(daos, {config: services!.config, checkout}),
				),
				layout: null,
				isStandalone: false,
				commitSha: 'fixture',
				installedVersion: null,
				statusReporter: new StatusReporter(() => true),
			}),
		),
	);

	const refreshFailed = () =>
		getRecentErrors().some(
			entry =>
				entry.component === 'app' &&
				entry.message === 'Failed to refresh workspaces',
		);
	const unreadable = await untilSeen(
		frame,
		current => current.includes(repo) && refreshFailed(),
		'the rail draws and reports the registry it could not read',
	);
	assert.ok(!unreadable.includes('Unable to render this view'), unreadable);
	assert.ok(!unreadable.includes(key), unreadable);
	console.log('PASS actual App: draws the rail over an unreadable database');

	renameSync(stateDbPath(readableDir), dbPath);
	const readable = await untilSeen(
		frame,
		current => current.includes(key),
		'the space is listed once the database can be read',
		20_000,
	);
	assert.ok(!readable.includes('Unable to render this view'), readable);
	console.log('PASS actual App: lists the space once the database is readable');
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	view?.unmount();
	process.chdir(originalDirectory);
	await harness.cleanup();
}

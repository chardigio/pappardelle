import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import App from '../source/app.tsx';
import type {LayoutSession} from '../source/backend-port.ts';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import {planConfigMigrations} from '../source/config-migration.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {StatusReporter} from '../source/status-report.ts';
import {TuiServicesProvider} from '../source/tui-services.tsx';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';

// The first TUI after `restart --hard`: it starts the launched partners the
// restart recorded without their rows being shown, and no other partner.

const harness = new StatusHarness();
const originalDirectory = process.cwd();
let view: Awaited<ReturnType<typeof render>> | undefined;

/** A rail that shows no space, so nothing starts by being shown. */
const layout: LayoutSession = {
	railRef: 'fixture',
	show: async () => ({kind: 'cancelled'}),
	forget() {},
	syncSplits: async () => ({kind: 'no-pane'}),
	closeSplits: async () => ({kind: 'done'}),
	focus: async () => ({kind: 'done'}),
	showMessage: async () => ({kind: 'done'}),
	reconcile: async () => ({kind: 'unavailable', reason: 'fixture'}),
	watch: () => () => {},
	companionWidth: {kind: 'unsupported', reason: 'fixture'},
	close: async () => ({kind: 'done'}),
	relaunch: async () => ({kind: 'closed'}),
	bindSousChefKey: async () => ({kind: 'unsupported'}),
	routeDrops() {},
};

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	const agent = path.join(harness.root, 'stub-agent');
	writeFileSync(agent, '#!/bin/sh\nexec cat\n');
	chmodSync(agent, 0o755);
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		JSON.stringify({
			version: 1,
			default_profile: 'fixture',
			profiles: {fixture: {display_name: 'Fixture', keywords: []}},
			agent_profiles: {stub: {command: agent}},
			agent_profile: 'stub',
			agents: {
				stopped: {},
				viewer: {attach: {socket: 'fixture', session: 'fixture'}},
				bot: {},
			},
		}),
	);
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	await daos.restoredSpaces.mark(['viewer', 'bot']);
	/** What is in front in the partner's agent session, or null when it has none. */
	const run = async (name: string) => {
		const {agentSession} = newSpaceIdentity({
			repo,
			key: name,
			worktreePath: harness.root,
			socket: harness.socket,
		}).tmux;
		const listed = await harness.tmuxCall([
			'list-panes',
			'-t',
			`=${agentSession}:`,
			'-F',
			'#{pane_current_command}',
		]);
		return listed.status === 0 ? listed.stdout.trim() : null;
	};

	const services = await fileTuiServices(daos.spaceState, checkout);
	services.providers.vcs.getBulkRailStatus = async () => new Map();
	const backend = createBackend(
		'tmux',
		await processBackendDeps(daos, {
			settings: await readSettings(process.env),
			config: services.config,
			checkout,
		}),
	);
	view = await render(
		React.createElement(
			TuiServicesProvider,
			{services},
			React.createElement(App, {
				startupMigrationPlan: planConfigMigrations(
					services.config.current().layers,
				),
				daos,
				backend,
				layout,
				isStandalone: false,
				commitSha: 'fixture',
				installedVersion: null,
				statusReporter: new StatusReporter(() => true),
			}),
		),
	);
	await untilSeen(
		async () => run('bot'),
		seen => seen === 'cat',
		'the partner that ran before the restart starts again',
		25_000,
	);
	console.log('PASS actual App: a partner a hard restart took down starts');

	// Its row and its key come before bot's, so both were passed over by now.
	assert.equal(await run('stopped'), null);
	assert.equal(await run('viewer'), null);
	console.log(
		'PASS actual App: a partner that was stopped, or runs elsewhere, is left be',
	);
	assert.deepEqual(await daos.restoredSpaces.take(), []);
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	view?.unmount();
	process.chdir(originalDirectory);
	await harness.cleanup();
}

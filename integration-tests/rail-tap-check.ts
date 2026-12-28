import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import {
	DESKTOP_APP,
	PHONE_APP,
	fakeRex,
	type FakeRexClientInfo,
} from '../test/helpers/fake-rex.ts';
import {readySession} from '../test/helpers/host-contract.ts';
import {snapshotOf} from '../test/helpers/program-status.ts';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import App from '../source/app.tsx';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import {planConfigMigrations} from '../source/config-migration.ts';
import {dedicatedSessionLabel} from '../source/rex/blocks.ts';
import type {LayoutSession} from '../source/backend-port.ts';
import type {RexClient} from '../source/rex/client.ts';
import type {TrackerIssue} from '../source/providers/types.ts';
import {getRecentErrors} from '../source/logger.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {StatusReporter} from '../source/status-report.ts';
import {TuiServicesProvider} from '../source/tui-services.tsx';
import {StatusHarness, untilSeen} from './program-status-harness.ts';

// Taps on the rail of the actual App under the Rex backend, on a fake Rex
// server: which pane has the focus after each, with and without a phone on
// the session.

const harness = new StatusHarness();
const originalDirectory = process.cwd();
let view: Awaited<ReturnType<typeof render>> | undefined;

/** Holds what waits on it while closed. */
function gate() {
	let {promise, resolve} = Promise.withResolvers<void>();
	resolve();
	return {
		opened: async () => promise,
		open: () => resolve(),
		close() {
			({promise, resolve} = Promise.withResolvers<void>());
		},
	};
}

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	const stub = path.join(harness.root, 'stub-agent');
	writeFileSync(stub, '#!/bin/sh\nexec cat\n');
	chmodSync(stub, 0o755);
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		JSON.stringify({
			version: 1,
			default_profile: 'fixture',
			profiles: {fixture: {display_name: 'Fixture', keywords: []}},
			agent_profiles: {stub: {command: stub}},
			agent_profile: 'stub',
			agents: {ops: {description: 'Keeps the deploys moving'}},
		}),
	);
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	for (const key of ['tap-1', 'tap-2', 'tap-3']) {
		const worktreePath = path.join(harness.root, key);
		mkdirSync(worktreePath);
		await daos.spaceIdentities.record(
			newSpaceIdentity({repo, key, worktreePath, socket: 'none'}),
		);
		await daos.registry.add(key);
	}

	const services = await fileTuiServices(daos.spaceState, checkout);
	const {tracker, vcs} = services.providers;
	const titles = new Map<string, string>();
	const issueOf = (identifier: string): TrackerIssue | null => {
		const title = titles.get(identifier);
		return title === undefined
			? null
			: {
					identifier,
					title,
					state: {name: 'Open', type: 'unstarted', color: 'gray'},
				};
	};
	tracker.getIssue = async key => issueOf(key);
	tracker.getIssueCached = issueOf;
	tracker.getIssues = async keys =>
		new Map(keys.map(key => [key, issueOf(key)]));
	vcs.getBulkRailStatus = async () => new Map();

	const clients = [DESKTOP_APP];
	const fake = fakeRex({clients});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(repo),
	);
	/** Whether Rex answers who is viewing the session. */
	const viewers = gate();
	/** Whether a show begins. */
	const starts = gate();
	/** Whether a show that has placed its panes returns. */
	const shows = gate();
	const rex: RexClient = {
		...fake.client,
		async call(method, args, options) {
			if (method === 'session.list_clients') await viewers.opened();
			return fake.client.call(method, args, options);
		},
	};
	const partnersAtShell = new Set<string>();
	const backend = createBackend('rex', {
		...(await processBackendDeps(daos, {
			settings: await readSettings({
				...process.env,
				REX_SESSION: sessionId,
				REX_BLOCK: railBlockId,
			}),
			config: services.config,
			checkout,
			rail: true,
		})),
		rex,
		programStatus: {
			watch: () => () => {},
			read: async (key, pane) =>
				partnersAtShell.has(key)
					? snapshotOf({repo, key, pane}, [], {atShell: true})
					: null,
		},
	});
	let unshowable: string | null = null;
	const session = await readySession(backend.layout);
	const layout: LayoutSession = {
		...session,
		async show(space, request) {
			await starts.opened();
			if (space.key === unshowable) return {kind: 'failed', reason: 'fixture'};
			const outcome = await session.show(space, request);
			await shows.opened();
			return outcome;
		},
	};

	const blocks = () => [...fake.sessions.get(sessionId)!.blocks.values()];
	const AGENT_TITLE = 'stub-agent · ';
	const agentBlocks = (key: string) =>
		blocks().filter(block => block.label === AGENT_TITLE + key);
	const shown = (key: string) =>
		agentBlocks(key).some(block => block.placement === 'placed');
	const focused = () => {
		const id = fake.sessions.get(sessionId)!.windows[0]!.focused_block_id;
		if (id === railBlockId) return 'rail';
		const label = blocks().find(block => block.block_id === id)?.label;
		return label?.startsWith(AGENT_TITLE)
			? label.slice(AGENT_TITLE.length)
			: label;
	};
	const focusRail = async () =>
		fake.client.call(
			'session.focus_block',
			{block_id: railBlockId},
			{sessionId},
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
		{width: 60, height: 40},
	);
	const {stdin, lastFrame} = view;
	/** As an app does, `from` takes the rail before its click gets there. */
	const tap = async (key: string, from: FakeRexClientInfo) => {
		const rows = await untilSeen(
			() => lastFrame().split('\n'),
			lines => lines.some(line => line.includes(key)),
			`the ${key} row`,
		);
		const row = rows.findIndex(line => line.includes(key)) + 1;
		fake.sessions.get(sessionId)!.blocks.get(railBlockId)!.owner =
			from.client_id;
		await stdin.write(`\u001B[<0;6;${row}M\u001B[<0;6;${row}m`);
	};

	const untilShown = async (key: string) =>
		untilSeen(() => shown(key), Boolean, `${key} is shown`);
	const untilFocused = async (key: string) =>
		untilSeen(focused, pane => pane === key, `the focus is on ${key}`);
	/** Time for a focus that should not come. */
	const staysOnRail = async (scenario: string) => {
		await Bun.sleep(500);
		assert.equal(focused(), 'rail', scenario);
		console.log(`PASS rail tap: ${scenario}`);
	};

	await untilShown('main');
	const railColumns = () =>
		fake.sessions.get(sessionId)!.blocks.get(railBlockId)!.cols;
	await untilSeen(
		() =>
			Math.max(
				...lastFrame()
					.split('\n')
					.map(line => line.length),
			),
		width => width === railColumns(),
		"the rail is drawn at its pane's width",
	);
	await tap('tap-1', DESKTOP_APP);
	await untilShown('tap-1');
	await staysOnRail('with only a desktop app on the session a click selects');

	fake.setClients([PHONE_APP]);
	await tap('tap-2', PHONE_APP);
	await untilFocused('tap-2');
	assert.ok(shown('tap-2'));
	console.log(
		'PASS rail tap: with only a phone on the session a tap goes to the agent',
	);

	fake.setClients([DESKTOP_APP, PHONE_APP]);
	await focusRail();
	await tap('tap-1', DESKTOP_APP);
	await untilShown('tap-1');
	await staysOnRail('a desktop click selects while a phone is on the session');
	await tap('tap-2', PHONE_APP);
	await untilFocused('tap-2');
	console.log(
		'PASS rail tap: a phone tap goes to the agent while a desktop is on the session',
	);
	await focusRail();
	await tap('tap-1', DESKTOP_APP);
	await untilShown('tap-1');
	await staysOnRail('a desktop click selects right after a phone tap');

	await tap('tap-2', PHONE_APP);
	await untilFocused('tap-2');
	await focusRail();
	await tap('tap-2', PHONE_APP);
	await untilFocused('tap-2');
	console.log('PASS rail tap: a tap on the selected row goes to its agent');

	await focusRail();
	viewers.close();
	await tap('tap-1', PHONE_APP);
	await untilShown('tap-1');
	console.log('PASS rail tap: a space is shown while Rex has yet to answer');
	viewers.open();
	await untilFocused('tap-1');

	await focusRail();
	const earlier = fake.calls.length;
	shows.close();
	await tap('tap-2', PHONE_APP);
	await untilShown('tap-2');
	await tap('tap-3', PHONE_APP);
	shows.open();
	await untilFocused('tap-3');
	const [target] = agentBlocks('tap-3');
	assert.deepEqual(
		fake.calls
			.slice(earlier)
			.filter(call => call.method === 'session.focus_block')
			.map(call => call.args),
		[{block_id: target!.block_id}],
	);
	console.log('PASS rail tap: a tap the next one replaced takes no focus');

	await focusRail();
	starts.close();
	await tap('tap-1', PHONE_APP);
	titles.set('tap-1', 'Name the thing');
	await daos.registry.add('tap-4');
	await untilSeen(
		lastFrame,
		frame => frame.includes('Name the thing'),
		"tap-1's title",
	);
	starts.open();
	await untilFocused('tap-1');
	console.log('PASS rail tap: a show begun again still ends on the agent');

	await focusRail();
	unshowable = 'tap-2';
	await tap('tap-2', PHONE_APP);
	await untilFocused('agent');
	unshowable = null;
	console.log('PASS rail tap: a tap goes to the reason a space is not shown');

	await focusRail();
	await tap('ops', PHONE_APP);
	await untilFocused('ops');
	const started = agentBlocks('ops');
	started[0]!.foreground = 'bash';
	partnersAtShell.add('ops');
	await focusRail();
	await tap('ops', PHONE_APP);
	await untilFocused('ops');
	await Bun.sleep(500);
	assert.deepEqual(agentBlocks('ops'), started);
	console.log(
		'PASS rail tap: a partner back at its shell is focused, not started again',
	);

	await focusRail();
	viewers.close();
	await tap('tap-1', PHONE_APP);
	await untilShown('tap-1');
	await stdin.write('x');
	await untilSeen(
		lastFrame,
		frame => frame.includes('Close space tap-1?'),
		'the close dialog opens',
	);
	viewers.open();
	await staysOnRail('a dialog opened since the tap keeps the focus');
	await stdin.write('\u001B');
	await untilSeen(
		lastFrame,
		frame => !frame.includes('Close space'),
		'the close dialog closes',
	);

	viewers.close();
	await tap('tap-2', PHONE_APP);
	await untilShown('tap-2');
	await stdin.write('/');
	viewers.open();
	await staysOnRail('a search started since the tap keeps the focus');
	await stdin.write('\u001B');

	// Closed by another process, its row stays until the next refresh.
	await daos.registry.remove('tap-3');
	await tap('tap-3', PHONE_APP);
	await staysOnRail('a space closed elsewhere leaves the focus on the rail');
} catch (error) {
	console.error(view?.lastFrame());
	console.error(getRecentErrors());
	throw error;
} finally {
	view?.unmount();
	process.chdir(originalDirectory);
	await harness.cleanup();
}

import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import {render} from '../test/helpers/opentui-render.ts';
import App from '../source/app.tsx';
import {createBackend, processBackendDeps} from '../source/backends.ts';
import {
	TerminalStatusParser,
	type ProgramReport,
} from '../source/program-status.ts';
import {StatusReporter} from '../source/status-report.ts';
import {getResolvedWatchlists} from '../source/config.ts';
import {
	readCheckout,
	requireCheckout,
	type Checkout,
} from '../source/space-target.ts';
import {requireConfig} from '../source/config-repository.ts';
import {statusSocket} from '../source/program-status-monitor.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {newSpaceIdentity, sessionNamesFor} from '../source/space-identity.ts';
import {initTmuxState} from '../source/tmux.ts';
import {
	TuiServicesProvider,
	type TuiServices,
} from '../source/tui-services.tsx';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';
import type {TrackerIssue} from '../source/providers/types.ts';
import {planConfigMigrations} from '../source/config-migration.ts';

const harness = new StatusHarness();
let services: TuiServices | undefined;
const originalDirectory = process.cwd();
const key = 'fixture-1';
let view: Awaited<ReturnType<typeof render>> | undefined;
let repo: string | undefined;
let checkout: Checkout | undefined;
try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	checkout = requireCheckout(readCheckout(process.env));
	repo = checkout.repoName;
	writeFileSync(
		path.join(harness.root, '.pappardelle.yml'),
		'version: 1\ndefault_profile: fixture\nstatus_notifications: all\nprofiles:\n  fixture:\n    display_name: Fixture\n    keywords: []\n',
	);
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	services = await fileTuiServices(daos.spaceState, checkout);
	assert.equal(
		getResolvedWatchlists(requireConfig(services.config.current())).length,
		0,
		'Full app verification requires no automatic watchlists',
	);
	initTmuxState(daos, services.config, checkout);
	// As idow records a space before it opens it.
	await daos.spaceIdentities.record(
		newSpaceIdentity({
			repo,
			key,
			worktreePath: harness.root,
			socket: statusSocket(),
		}),
	);
	await daos.registry.add(key);
	const issue: TrackerIssue = {
		identifier: key,
		title: 'Terminal status fixture',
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
	const session = sessionNamesFor(key, repo).agent;
	await harness.tmux([
		'new-session',
		'-d',
		'-s',
		session,
		'-c',
		harness.root,
		'/bin/bash',
		'-l',
	]);
	await daos.programStatus.attach(key, session);
	await harness.fixture(session);
	// What the App reports to its terminal, read back the way a terminal would.
	const reported: ProgramReport[] = [];
	const reportParser = new TerminalStatusParser(event => {
		if (event.type === 'report') reported.push(event.report);
	});
	const reportedFor = (id: string) =>
		reported
			.filter(report => report.id.endsWith(`.${id}`))
			.map(report => report.state);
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
					await processBackendDeps(daos, {
						config: services!.config,
						checkout: checkout!,
					}),
				),
				layout: null,
				isStandalone: false,
				commitSha: 'fixture',
				installedVersion: null,
				statusReporter: new StatusReporter(sequence => {
					reportParser.feed(Buffer.from(sequence));
					return true;
				}),
			}),
		),
	);
	const frames: Array<{scenario: string; frame: string}> = [];
	async function expect(icon: string, scenario: string) {
		const frame = await untilSeen(
			() => view?.lastFrame() ?? '',
			current => current.includes(`${icon} ${key}`),
			scenario,
		);
		frames.push({scenario, frame});
		console.log(`PASS actual App: ${scenario}`);
	}
	await expect('●', 'initial persisted native idle');
	await harness.emit(session, 'state=working:app=fixture');
	await harness.emit(session, 'state=blocked:id=child:kind=question');
	await expect('?', 'child question reaches App watcher and WorkspaceRefresh');
	await harness.emit(session, 'state=clear:id=child');
	await harness.emit(session, 'state=blocked:app=fixture:kind=auth');
	await expect('!', 'authentication receives attention treatment');
	await harness.emit(session, 'state=done:app=fixture');
	await expect('●', 'done displays completion while tracker remains open');
	assert.ok(view.lastFrame()?.includes(key));

	assert.deepEqual(
		reported[0],
		{state: 'clear', id: ''},
		'the first report clears what an earlier TUI left',
	);
	console.log('PASS the App clears earlier records before its first report');
	// Nothing is looked at without a pane layout, so finishing a turn leaves
	// the space unread: done to the terminal, never idle first.
	await harness.emit(session, 'state=working:app=fixture');
	await untilSeen(
		() => reportedFor(key).at(-1),
		state => state === 'working',
		'working reaches the terminal',
	);
	const finishedFrom = reportedFor(key).length;
	await harness.emit(session, 'state=idle:app=fixture');
	await untilSeen(
		() => reportedFor(key).at(-1),
		state => state === 'done',
		'a finished turn is reported as done',
	);
	assert.deepEqual(reportedFor(key).slice(finishedFrom), ['done']);
	assert.equal(reported.at(-1)?.id, '', 'the root record follows the child');
	assert.equal(reported.at(-1)?.state, 'done');
	console.log(
		'PASS a finished turn goes to the terminal as done, with no idle before it',
	);
	writeFileSync(
		path.join(harness.root, 'app-verification.json'),
		JSON.stringify({frames}, null, 2),
	);
	console.log(
		`App evidence ${harness.root}/app-verification.json (--keep preserves it)`,
	);
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	view?.unmount();
	process.chdir(originalDirectory);
	await harness.cleanup(repo, key);
	if (repo)
		rmSync(path.join(homedir(), '.pappardelle', 'repos', repo), {
			recursive: true,
			force: true,
		});
}

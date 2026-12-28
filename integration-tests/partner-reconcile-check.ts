import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, readFileSync, writeFileSync} from 'node:fs';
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
import {agentRuns} from '../source/agent-state.ts';
import {getRecentErrors} from '../source/logger.ts';
import {heldLine} from '../source/partner-reconcile.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {stateDbPath} from '../source/state-db.ts';
import {StatusReporter} from '../source/status-report.ts';
import {requireStarted, startProcess} from '../source/subprocess.ts';
import {TuiServicesProvider} from '../source/tui-services.tsx';
import {recordAgentSessions} from '../test/helpers/state.ts';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';

// Edits to `agents:` under a running TUI: one made while the partners could
// not be read is applied once they can, one made while a partner another
// process started is still at its shell restarts it, a removed partner closes
// once the start of its last child has failed, one held for a child runs the
// entry it is added back with, and one added back after it closed starts a new
// conversation.

const harness = new StatusHarness();
const originalDirectory = process.cwd();
const child = 'kid-1';
let view: Awaited<ReturnType<typeof render>> | undefined;

// Stand for the children's idow.
const setup = requireStarted(startProcess('sleep', ['600']));
const opsSetup = requireStarted(startProcess('sleep', ['600']));

try {
	execFileSync('git', ['init', '--quiet', harness.root]);
	process.chdir(harness.root);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	const agent = path.join(harness.root, 'stub-agent');
	const launches = path.join(harness.root, 'launches');
	writeFileSync(agent, `#!/bin/sh\necho "$@" >> '${launches}'\nexec cat\n`);
	chmodSync(agent, 0o755);
	const writeConfig = (descriptions: Record<string, string>) => {
		writeFileSync(
			path.join(harness.root, '.pappardelle.yml'),
			JSON.stringify({
				version: 1,
				default_profile: 'fixture',
				profiles: {fixture: {display_name: 'Fixture', keywords: []}},
				agent_profiles: {
					stub: {command: agent, resume_args: '--resume {session_id}'},
				},
				agent_profile: 'stub',
				agents: Object.fromEntries(
					Object.entries(descriptions).map(([name, description]) => [
						name,
						{description, initialization_command: `first prompt of ${name}`},
					]),
				),
			}),
		);
	};

	writeConfig({bot: 'one', ops: 'one'});
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	const session = (name: string) =>
		newSpaceIdentity({
			repo,
			key: name,
			worktreePath: harness.root,
			socket: harness.socket,
		}).tmux.agentSession;
	/** Which run of the partner's agent this is and what is in front there, or null when it has no session. */
	const run = async (name: string) => {
		const listed = await harness.tmuxCall([
			'list-panes',
			'-t',
			`=${session(name)}:`,
			'-F',
			'#{pane_pid} #{pane_current_command}',
		]);
		return listed.status === 0 ? listed.stdout.trim() : null;
	};

	/** Starts a partner's session as another process would, with `command` in front. */
	const start = async (name: string, command: string) => {
		await harness.tmux(['new-session', '-d', '-s', session(name), command]);
		return untilSeen(
			async () => run(name),
			seen => seen?.endsWith(` ${command}`) ?? false,
			`${name} runs ${command}`,
		);
	};

	const untilRestarted = async (
		name: string,
		before: string | null,
		what: string,
	) =>
		untilSeen(
			async () => run(name),
			seen => seen !== null && seen !== before && seen.endsWith(' cat'),
			what,
			25_000,
		);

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
	let readable = true;
	let refusedReads = 0;
	const {agents} = backend.runtime;
	backend.runtime.agents = async name => {
		if (readable) return agents(name);
		refusedReads++;
		return {kind: 'unavailable', reason: 'fixture'};
	};

	const bot = await start('bot', 'cat');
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
				layout: null,
				isStandalone: false,
				commitSha: 'fixture',
				installedVersion: null,
				statusReporter: new StatusReporter(() => true),
			}),
		),
	);
	await untilSeen(
		async () => {
			await view!.renderOnce();
			return view!.lastFrame();
		},
		shown => shown.includes('bot') && shown.includes('ops'),
		'the rail lists the partners',
	);

	readable = false;
	const refusedBefore = refusedReads;
	writeConfig({bot: 'two', ops: 'one'});
	await services.config.refresh();
	await untilSeen(
		() => refusedReads,
		reads => reads > refusedBefore,
		'the edit is met with partners that cannot be read',
	);
	assert.equal(await run('bot'), bot);
	readable = true;
	await untilRestarted('bot', bot, 'the edit is applied once they can be read');
	console.log('PASS actual App: an edit waits until the partners can be read');

	// Not sh, which macOS lists as bash.
	const ops = await start('ops', 'bash');
	writeConfig({bot: 'two', ops: 'two'});
	await services.config.refresh();
	await untilRestarted('ops', ops, 'the partner still launching is restarted');
	console.log('PASS actual App: an edit restarts a partner still launching');

	await daos.spaceParents.record({key: child, parent: 'bot', kind: 'partner'});
	await daos.registry.reserveStart(child, setup.pid);
	writeConfig({ops: 'two'});
	await services.config.refresh();
	await untilSeen(
		() => getRecentErrors().map(entry => entry.message),
		lines => lines.includes(heldLine('bot')),
		'the removed partner is held for its starting child',
	);
	assert.notEqual(await run('bot'), null);
	setup.kill();
	await setup.exited;
	await untilSeen(
		async () => run('bot'),
		seen => seen === null,
		'the held partner closes once the start of its child has failed',
		25_000,
	);
	console.log(
		'PASS actual App: a held partner goes once that start has failed',
	);

	const running = await run('ops');
	await daos.spaceParents.record({
		key: 'kid-2',
		parent: 'ops',
		kind: 'partner',
	});
	await daos.registry.reserveStart('kid-2', opsSetup.pid);
	const holdOps = async () => {
		const held = () =>
			getRecentErrors().some(entry => entry.message === heldLine('ops'));
		writeConfig({});
		await services.config.refresh();
		await untilSeen(held, Boolean, 'the removed partner is held for its child');
	};

	await holdOps();
	// The partner after it starts once ops has been looked at.
	writeConfig({ops: 'two', last: 'one'});
	await services.config.refresh();
	await untilRestarted('last', null, 'the partner added with it starts');
	assert.equal(await run('ops'), running);
	console.log(
		'PASS actual App: a held partner added back unchanged is left be',
	);

	await holdOps();
	writeConfig({ops: 'three'});
	await services.config.refresh();
	await untilRestarted('ops', running, 'the partner runs its new entry');
	console.log(
		'PASS actual App: a held partner added back changed is restarted',
	);

	const stopped = await run('ops');
	await harness.tmux(['send-keys', '-t', `=${session('ops')}:`, 'C-d']);
	// Its exit report as well as its shell: until the pane's monitor has seen the
	// exit, the partner still counts as running and isn't started.
	await untilSeen(
		async () => agents(repo),
		listing => {
			const facts =
				listing.kind === 'agents' ? listing.facts.get('ops') : undefined;
			return facts !== undefined && !agentRuns(facts);
		},
		'the agent of ops is reported back at its shell',
	);
	await holdOps();
	writeConfig({ops: 'three'});
	await services.config.refresh();
	await untilRestarted('ops', stopped, 'the stopped partner is started');
	console.log('PASS actual App: a held partner that stopped is started');

	const lastLaunch = () =>
		readFileSync(launches, 'utf8').trimEnd().split('\n').at(-1);
	writeConfig({ops: 'three', last: 'one'});
	await services.config.refresh();
	await untilRestarted('last', null, 'the partner starts');
	recordAgentSessions(stateDbPath(stateDir), repo, 'last', {stub: 'before'});
	const lastRun = await run('last');
	writeConfig({ops: 'three', last: 'two'});
	await services.config.refresh();
	await untilRestarted('last', lastRun, 'the edited partner restarts');
	assert.equal(lastLaunch(), '--resume before');
	writeConfig({ops: 'three'});
	await services.config.refresh();
	await untilSeen(
		async () => run('last'),
		seen => seen === null,
		'the removed partner closes',
	);
	writeConfig({ops: 'three', last: 'two'});
	await services.config.refresh();
	await untilRestarted('last', null, 'the partner added back starts');
	assert.equal(lastLaunch(), '/first prompt of last');
	console.log(
		'PASS actual App: a removed partner added back starts a new conversation',
	);
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	setup.kill();
	opsSetup.kill();
	view?.unmount();
	process.chdir(originalDirectory);
	await harness.cleanup();
}

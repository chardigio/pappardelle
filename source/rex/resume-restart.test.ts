// OSC 7577 program resume through a real Rex server restart: the server
// saves its sessions when it stops and brings every block back running a
// shell. Each resumable pane must come back running what it reported, once,
// with a fresh token from Rex.

import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {testState} from '../../test/helpers/state.ts';
import {setTestEnv, teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {until} from '../../test/helpers/wait.ts';
import type {SpaceRef, StartPolicy} from '../backend-port.ts';
import {seedCompanionSplits} from '../companion.ts';
import type {ResumePane} from '../program-resume.ts';
import {ResumePanes} from '../resume-panes.ts';
import {resolveRepoSession} from './blocks.ts';
import {rexCliClient} from './client.ts';
import {rexLayoutHost} from './host.ts';
import type {RexSessionView} from './layout-tree.ts';
import {rexRuntime} from './runtime.ts';

const realTest = process.env[TEST_REAL_REX] ? test : test.skip;
const space: SpaceRef = {repo: 'r', key: 'K-1'};
const WAIT = {timeoutMs: 20_000};

// Reports OSC 7577 with the token Rex gave it, to be started again as
// `restored <name>` in its own directory, then logs each run. A restored
// run doesn't report again.
const REPORTER = `#!/bin/bash
mode=$1 name=$2 dir=$3
[ "$4" = stubborn ] && trap '' HUP TERM
printf '%s %s %s\\n' "$mode" "$PWD" "\${OSC7577_TOKEN:-none}" >> "$LOGS/$name.log"
if [ "$mode" = first ]; then
	enc() { printf %s "$1" | base64 | tr -d '\\n'; }
	body="pid=$$:time=$(date +%s):argv=$(enc /bin/bash),$(enc "$0"),$(enc restored),$(enc "$name"),$(enc "$dir"):cwd=$(enc "$dir")"
	if command -v sha256sum >/dev/null; then sum=sha256sum; else sum='shasum -a 256'; fi
	mac=$(printf %s "$body:$OSC7577_TOKEN" | $sum | cut -d' ' -f1)
	printf '\\033]7577;%s:mac=%s\\033\\\\' "$body" "$mac"
fi
while true; do sleep 1; done
`;

realTest(
	'each resumable pane comes back from a Rex restart running its record once, with a fresh token',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const root = tempDir('rex-restart-');
		const logs = path.join(root, 'logs');
		mkdirSync(logs);
		setTestEnv('LOGS', logs);
		const script = path.join(root, 'reporter');
		writeFileSync(script, REPORTER, {mode: 0o755});
		teardown(() => {
			spawnSync('pkill', ['-f', script]);
		});
		const dirOf = (name: string) => {
			const dir = path.join(root, `reported ${name}`);
			mkdirSync(dir, {recursive: true});
			return dir;
		};

		const rex = await startIsolatedRex({restore: true});
		const {daos} = testState();
		const runtime = rexRuntime({
			client: rex.client,
			place: {server: rex.server, sessionId: null, blockId: null},
			launch: {backend: 'rex', mainRepoRoot: () => root},
			// As in the app: the agent runs behind the status filter.
			programStatus: daos.programStatus,
			statusFilter: true,
			resume: {panes: new ResumePanes(daos), mirror: true},
		});
		let stopMirror = runtime.watchReports(space.repo, () => {});
		teardown(() => {
			stopMirror();
		});
		const command = (name: string, extra = '') =>
			`/bin/bash '${script}' first ${name} '${dirOf(name)}' ${extra}`;
		const policy = (name: string): StartPolicy => ({
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: command(name),
					reportExit: false,
					cwd: root,
					env: {LOGS: logs},
				},
			}),
		});
		const runs = (name: string) => {
			const file = path.join(logs, `${name}.log`);
			return existsSync(file)
				? readFileSync(file, 'utf8')
						.split('\n')
						.filter(Boolean)
						.map(line => {
							const [mode, ...rest] = line.split(' ');
							const token = rest.pop()!;
							return {mode, cwd: rest.join(' '), token};
						})
				: [];
		};

		const kept = (pane: ResumePane) =>
			daos.resumeRecords.read(space.key, pane).records.map(each => each.argv);
		// Rex takes no report from the agent behind the status filter, which
		// runs it on a terminal of its own: the agent pane comes back through
		// its start policy, the profile's resume-or-fresh launch.
		const panes: Array<[string, ResumePane]> = [
			['main', {kind: 'main'}],
			['logs', {kind: 'split', name: 'logs'}],
			['stubborn', {kind: 'split', name: 'stubborn'}],
		];

		expect(await runtime.ensureAgent(space, policy('agent'))).toEqual({
			kind: 'started',
		});
		expect(await runtime.ensureCompanion(space, policy('main'))).toEqual({
			kind: 'started',
		});
		const companion = runtime.companionPanes;
		for (const [name, extra] of [
			['logs', ''],
			['stubborn', 'stubborn'],
		] as const)
			expect(
				await companion.run(space, name, {
					command: command(name, extra),
					split: 'down',
					origin: 'request',
				}),
			).toEqual({kind: 'created'});

		for (const [name, pane] of panes)
			await until(() => kept(pane).length === 1, {
				...WAIT,
				what: `the record of ${name}`,
			});
		const firstTokens = panes.map(([name]) => runs(name)[0]!.token);
		const agentToken = runs('agent')[0]!.token;
		expect(new Set([...firstTokens, agentToken]).size).toBe(panes.length + 1);
		expect([...firstTokens, agentToken]).not.toContain('none');
		expect(kept({kind: 'agent'})).toEqual([]);

		await rex.restart();
		// Rex killed every owner as it stopped; none of their records went.
		for (const [name, pane] of panes) expect(kept(pane), name).toHaveLength(1);
		stopMirror();
		stopMirror = runtime.watchReports(space.repo, () => {});

		expect(await runtime.ensureAgent(space, policy('agent'))).toEqual({
			kind: 'started',
		});
		expect(await runtime.ensureCompanion(space, policy('main'))).toEqual({
			kind: 'started',
		});
		expect(await seedCompanionSplits(companion, space, () => [])).toEqual({
			kind: 'seeded',
			started: true,
		});

		for (const name of ['agent', ...panes.map(([name]) => name)])
			await until(() => runs(name).length === 2, {
				...WAIT,
				what: `${name} to run again`,
			});
		for (const [index, [name, pane]] of panes.entries()) {
			const [, again] = runs(name);
			expect(again, name).toEqual({
				mode: 'restored',
				cwd: dirOf(name),
				token: expect.not.stringMatching(/^none$/),
			});
			expect(again!.token, name).not.toBe(firstTokens[index]);
			expect(kept(pane), name).toEqual([]);
		}

		expect(runs('agent')[1]).toMatchObject({mode: 'first', cwd: root});
		expect(runs('agent')[1]!.token).not.toBe(agentToken);

		// The restored programs didn't report: a second restart restores nothing.
		await rex.restart();
		stopMirror();
		stopMirror = runtime.watchReports(space.repo, () => {});
		await runtime.ensureCompanion(space, policy('main'));
		await until(() => runs('main').length === 3, {
			...WAIT,
			what: 'companion main to start again',
		});
		expect(runs('main')[2]!.mode).toBe('first');
	},
	120_000,
);

realTest(
	'a client with calls in flight when the Rex server restarts reaches the new server',
	async () => {
		const rex = await startIsolatedRex({restore: true});
		const client = rexCliClient({server: rex.server, env: rex.env});
		const warm = await client.call('server.version');
		expect(warm.ok).toBe(true);
		await rex.restart();
		const started = Date.now();
		const calls = await Promise.all(
			Array.from({length: 4}, async () => client.call('server.version')),
		);
		expect(calls.some(call => !call.ok)).toBe(true);
		expect(Date.now() - started).toBeLessThan(5000);
		const after = await Promise.all(
			Array.from({length: 4}, async () => client.call('server.version')),
		);
		expect(after.every(call => call.ok)).toBe(true);
	},
	60_000,
);

realTest(
	'a relaunch after a Rex restart opens one rail window, not one beside the old rail',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const rex = await startIsolatedRex({restore: true});
		const place = {server: rex.server, sessionId: null, blockId: null};
		const host = rexLayoutHost({
			place,
			runtime: rexRuntime({
				client: rex.client,
				place,
				launch: {backend: 'rex', mainRepoRoot: () => '/'},
			}),
			client: rex.client,
			tuiMarker: {read: () => null},
			print() {},
		});
		const launch = {
			command: 'sleep 600',
			cwd: tempDir('rex-rail-'),
			repo: 'r',
			laidOut: true,
			resumeReport: null,
		};
		const windows = async () => {
			const session = await resolveRepoSession('r', place, rex.client, {
				create: false,
			});
			if (!session.ok || session.value.kind !== 'session')
				throw new Error('no session for r');
			const view = await rex.client.call<RexSessionView>(
				'session.view',
				undefined,
				{sessionId: session.value.sessionId},
			);
			if (!view.ok) throw new Error('could not view the session');
			return view.value.windows?.length;
		};

		await host.enter(launch);
		expect(await windows()).toBe(1);
		await rex.restart();
		await host.enter(launch);
		expect(await windows()).toBe(1);
	},
	60_000,
);

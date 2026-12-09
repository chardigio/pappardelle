// OSC 7577 program resume under Rex, through a server restart, against the
// fake Rex server: Rex keeps the record, Pappardelle keeps it as the pane's
// resume record and restores it when it starts the pane again.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	fakeRex,
	type FakeRexResumeRecord,
} from '../../test/helpers/fake-rex.ts';
import {testState} from '../../test/helpers/state.ts';
import {holdLockInParent} from '../../test/helpers/held-lock.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {until} from '../../test/helpers/wait.ts';
import type {SpaceRef, StartPolicy} from '../backend-port.ts';
import type {ResumePane} from '../program-resume.ts';
import {seedCompanionSplits} from '../companion.ts';
import {resetLockTimingForTests, setLockTimingForTests} from '../file-lock.ts';
import {ResumePanes} from '../resume-panes.ts';
import {rexRailTools} from './rail-tools.ts';
import {rexCliClient, type RexClient} from './client.ts';
import {withPaneLock} from './resume.ts';
import {rexRuntime} from './runtime.ts';

const space: SpaceRef = {repo: 'r', key: 'K-1'};
const agent: ResumePane = {kind: 'agent'};
const place = {server: null, sessionId: null, blockId: null};

function setup(
	wrap?: (client: RexClient, rex: ReturnType<typeof fakeRex>) => RexClient,
) {
	const rex = fakeRex();
	const {daos} = testState();
	const panes = new ResumePanes(daos);
	const cwd = tempDir('rex-resume-');
	const runtime = rexRuntime({
		client: wrap ? wrap(rex.client, rex) : rex.client,
		place,
		launch: {backend: 'rex', mainRepoRoot: () => cwd},
		resume: {panes, mirror: true},
	});
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'agent-cli', reportExit: true, cwd, env: {}},
		}),
	};
	let stopMirror = runtime.watchReports(space.repo, () => {});
	// `beforeConnect`: what happens while no rail runs.
	const restart = (
		restoredPrograms: string[] = [],
		beforeConnect?: () => void,
	) => {
		rex.restartServer(restoredPrograms);
		beforeConnect?.();
		stopMirror();
		stopMirror = runtime.watchReports(space.repo, () => {});
	};
	// The mirror finds the repo's session only once it exists.
	const resubscribe = async () => {
		stopMirror();
		stopMirror = runtime.watchReports(space.repo, () => {});
		await Bun.sleep(50);
	};
	teardown(() => {
		stopMirror();
	});
	const blocks = () =>
		[...rex.sessions.values()].flatMap(session =>
			[...session.blocks.values()].filter(block => block.label !== 'shell'),
		);
	const blockOf = (label: string) => {
		const found = blocks().find(block => block.label === label);
		if (!found) throw new Error(`no ${label} block`);
		return found;
	};
	const restoreOf = (label: string) => {
		const {command} = blockOf(label);
		const file = command.at(-2);
		return file ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : null;
	};
	const record = (argv: string[], dir = cwd): FakeRexResumeRecord => ({
		owner: {pid: 4242, name: argv[0]!},
		program: argv[0]!,
		cwd: dir,
		reported_at: new Date(Date.now() - 1000).toISOString(),
		chosen: true,
		command: argv,
	});
	const report = (label: string, records: FakeRexResumeRecord[]) => {
		const block = blockOf(label);
		rex.reportResume(block.session_id, block.block_id, records);
	};
	const kept = (pane: ResumePane) =>
		daos.resumeRecords.read(space.key, pane).records.map(each => each.argv);
	return {
		rex,
		daos,
		runtime,
		start,
		cwd,
		restart,
		resubscribe,
		blocks,
		blockOf,
		restoreOf,
		record,
		report,
		kept,
	};
}

test('a pane Rex brought back as a shell starts again, restoring its record once', async () => {
	const t = setup();
	expect(await t.runtime.ensureAgent(space, t.start)).toEqual({
		kind: 'started',
	});
	expect(t.restoreOf('agent · K-1')).toBeNull();
	t.report('agent · K-1', [t.record(['agent-cli', '--resume', 'abc'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});

	const before = t.blockOf('agent · K-1').block_id;
	t.restart();
	expect(await t.runtime.ensureAgent(space, t.start)).toEqual({
		kind: 'started',
	});
	expect(t.blockOf('agent · K-1').block_id).not.toBe(before);
	expect(
		t.blocks().filter(block => block.label === 'agent · K-1'),
	).toHaveLength(1);
	expect(t.restoreOf('agent · K-1')).toEqual([
		t.cwd,
		'agent-cli',
		'--resume',
		'abc',
	]);
	expect(t.kept(agent)).toEqual([]);

	// The restored program didn't report again: the next restart restores nothing.
	t.restart();
	expect(await t.runtime.ensureAgent(space, t.start)).toEqual({
		kind: 'started',
	});
	expect(t.restoreOf('agent · K-1')).toBeNull();
});

test('the pane keeps the token Rex gave it', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	expect(t.blockOf('agent · K-1').command.at(-1)).toBe('1');
});

test('a pane Rex restored with its program running is kept, and its records from before are used up', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	t.report('agent · K-1', [t.record(['agent-cli', '--resume', 'abc'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});
	const block = t.blockOf('agent · K-1').block_id;
	t.restart([block]);
	await until(() => t.kept(agent).length === 0, {what: 'the records to go'});
	expect(await t.runtime.ensureAgent(space, t.start)).toEqual({
		kind: 'running',
	});
	expect(t.blockOf('agent · K-1').block_id).toBe(block);

	// What it reports now is kept for the next restart.
	t.report('agent · K-1', [t.record(['agent-cli', '--resume', 'def'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the new record'});
});

test("a record Rex drops, or a block whose shell exits, takes the pane's records with it", async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	t.report('agent · K-1', [t.record(['agent-cli'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});
	t.report('agent · K-1', []);
	await until(() => t.kept(agent).length === 0, {what: 'the record to go'});

	t.report('agent · K-1', [t.record(['agent-cli'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});
	const block = t.blockOf('agent · K-1');
	t.rex.exitBlock(block.session_id, block.block_id);
	await until(
		() => t.daos.resumeRecords.launchHash(space.key, agent) === undefined,
		{what: 'the launch to go'},
	);
	expect(await t.runtime.ensureAgent(space, t.start)).toEqual({
		kind: 'started',
	});
	expect(t.restoreOf('agent · K-1')).toBeNull();
});

test("a replaced block's late report does not land on the pane that replaced it", async () => {
	const t = setup();
	await t.runtime.ensureCompanion(space, t.start);
	const old = t.blockOf('companion');
	const panes = t.runtime.companionPanes;
	expect(
		await panes.run(space, 'main', {
			command: 'top',
			split: 'right',
			origin: 'request',
		}),
	).toMatchObject({kind: 'restarted'});
	t.report('companion', [t.record(['top'])]);
	await until(() => t.kept({kind: 'main'}).length === 1, {
		what: 'the new record',
	});
	// The old block is gone; a sync of it now writes nothing.
	t.rex.emitSessionEvent(old.session_id, 'block_event', {
		block_id: old.block_id,
		creator_name: 'com.superlogical.terminal',
		name: 'program_resume_changed',
	});
	await Bun.sleep(50);
	expect(t.kept({kind: 'main'})).toEqual([['top']]);
});

test('a report made before the launch was committed is kept', async () => {
	const t = setup((client, rex) => ({
		...client,
		call: (async (method, args, options) => {
			const result = await client.call(method, args, options);
			const blockId = (result as {value?: {block_id?: string}}).value?.block_id;
			if (method === 'session.new_block' && result.ok && blockId) {
				const session = rex.sessions.get(options?.sessionId ?? '');
				const block = session?.blocks.get(blockId);
				if (block)
					block.resumeRecords = [
						{
							owner: {pid: 7, name: 'early'},
							program: 'early',
							reported_at: new Date().toISOString(),
							chosen: true,
							command: ['early'],
						},
					];
			}

			return result;
		}) as RexClient['call'],
	}));
	await t.runtime.ensureAgent(space, t.start);
	expect(t.kept(agent)).toEqual([['early']]);
});

test('a split opened with companion run comes back after a restart, restoring its record, until it is closed', async () => {
	const t = setup();
	await t.runtime.ensureCompanion(space, t.start);
	const panes = t.runtime.companionPanes;
	expect(
		await panes.run(space, 'logs', {
			command: 'tail -f log',
			split: 'down',
			size: '30%',
			origin: 'request',
		}),
	).toEqual({kind: 'created'});
	t.report('logs', [t.record(['less', 'log'])]);
	await until(() => t.kept({kind: 'split', name: 'logs'}).length === 1, {
		what: 'the split record',
	});

	t.restart();
	await t.runtime.ensureCompanion(space, t.start);
	const listing = await panes.list(space);
	expect(listing).toMatchObject({kind: 'panes', seeded: false});
	expect(
		listing.kind === 'panes' && listing.panes.map(pane => pane.name),
	).toEqual(['main']);
	const stored = await panes.storedSplits(space);
	expect(stored).toMatchObject({
		kind: 'splits',
		splits: [
			{
				name: 'logs',
				command: 'tail -f log',
				split: 'down',
				size: '30%',
			},
		],
	});
	expect(
		await panes.run(space, 'logs', {
			command: 'tail -f log',
			split: 'down',
			size: '30%',
			origin: 'stored',
		}),
	).toEqual({kind: 'created'});
	expect(t.restoreOf('logs')).toEqual([t.cwd, 'less', 'log']);
	expect(t.kept({kind: 'split', name: 'logs'})).toEqual([]);

	expect(await panes.close(space, 'logs')).toEqual({kind: 'done'});
	await until(
		async () => {
			const after = await panes.storedSplits(space);
			return after.kind === 'splits' && after.splits.length === 0;
		},
		{what: 'the split to be forgotten'},
	);
});

test('restart --hard keeps the records and stored splits of the spaces it takes down', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	await t.runtime.ensureCompanion(space, t.start);
	expect(
		await t.runtime.companionPanes.run(space, 'logs', {
			command: 'tail -f log',
			split: 'down',
			origin: 'request',
		}),
	).toEqual({kind: 'created'});
	await t.resubscribe();
	t.report('agent · K-1', [t.record(['agent-cli', '--resume', 'x'])]);
	t.report('logs', [t.record(['less', 'log'])]);
	await until(
		() =>
			t.kept(agent).length === 1 &&
			t.kept({kind: 'split', name: 'logs'}).length === 1,
		{what: 'the mirrored records'},
	);

	const tools = rexRailTools({
		client: t.rex.client,
		place,
		repo: () => space.repo,
		tuiMarker: () => ({read: () => null}),
		restoredSpaces: () => ({async mark() {}}),
		launchCommand: 'pappardelle',
		isTTY: false,
		confirm: async () => true,
		print() {},
		now: () => new Date(),
		async sleep() {},
	});
	expect(await tools.hardRestart!(true)).toEqual({kind: 'restarted'});
	await Bun.sleep(50);

	expect(t.kept(agent)).toEqual([['agent-cli', '--resume', 'x']]);
	expect(t.kept({kind: 'split', name: 'logs'})).toEqual([['less', 'log']]);
	expect(await t.runtime.companionPanes.storedSplits(space)).toMatchObject({
		kind: 'splits',
		splits: [{name: 'logs', command: 'tail -f log'}],
	});
});

test('a record whose directory is gone restores nothing', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	t.report('agent · K-1', [t.record(['agent-cli'], '/nonexistent/dir')]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});
	t.restart();
	await t.runtime.ensureAgent(space, t.start);
	expect(t.restoreOf('agent · K-1')).toBeNull();
});

test('a report Rex holds for a block it restored running its program is kept when the rail connects', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	const block = t.blockOf('agent · K-1');
	t.restart([block.block_id], () => {
		block.resumeRecords = [t.record(['agent-cli', '--resume', 'new'])];
	});
	await until(() => t.kept(agent).length === 1, {what: 'the new record'});
	expect(t.kept(agent)).toEqual([['agent-cli', '--resume', 'new']]);
});

test('what Rex says about a restored shell does not replace the copy its pane restores', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	t.report('agent · K-1', [t.record(['agent-cli', '--resume', 'abc'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});
	t.restart();
	await Bun.sleep(20);
	t.report('agent · K-1', []);
	await Bun.sleep(50);
	expect(t.kept(agent)).toHaveLength(1);
	await t.runtime.ensureAgent(space, t.start);
	expect(t.restoreOf('agent · K-1')).toEqual([
		t.cwd,
		'agent-cli',
		'--resume',
		'abc',
	]);
});

test('a restored shell the user already exited still restores its pane', async () => {
	const t = setup();
	await t.runtime.ensureAgent(space, t.start);
	t.report('agent · K-1', [t.record(['agent-cli', '--resume', 'abc'])]);
	await until(() => t.kept(agent).length === 1, {what: 'the mirrored record'});
	t.restart();
	const block = t.blockOf('agent · K-1');
	block.exited = true;
	await t.runtime.ensureAgent(space, t.start);
	expect(t.restoreOf('agent · K-1')).toEqual([
		t.cwd,
		'agent-cli',
		'--resume',
		'abc',
	]);
});

test('a restored shell that will not close is not started a second time', async () => {
	const t = setup((client, rex) => ({
		...client,
		call: (async (method, args, options) => {
			const blocks = [...rex.sessions.values()].flatMap(session => [
				...session.blocks.values(),
			]);
			const target = blocks.find(
				block => block.block_id === args?.['block_id'],
			);
			if (method === 'block.close' && target?.restoredShell)
				return {
					ok: false,
					failure: {
						kind: 'other',
						transport: null,
						call: method,
						message: 'refused',
						hint: null,
					},
				};
			return client.call(method, args, options);
		}) as RexClient['call'],
	}));
	await t.runtime.ensureAgent(space, t.start);
	t.restart();
	await t.runtime.ensureAgent(space, t.start);
	expect(
		t.blocks().filter(block => block.label === 'agent · K-1'),
	).toHaveLength(1);
});

test('a report that lands while the launch reads its records is kept', async () => {
	let reported = false;
	const t = setup((client, rex) => ({
		...client,
		call: (async (method, args, options) => {
			const result = await client.call(method, args, options);
			if (
				method === 'com.superlogical.terminal.program_resume_records' &&
				!reported
			) {
				reported = true;
				rex.reportResume(options?.sessionId ?? '', String(args?.['block_id']), [
					{
						owner: {pid: 7, name: 'late'},
						program: 'late',
						reported_at: new Date().toISOString(),
						chosen: true,
						command: ['late'],
					},
				]);
			}

			return result;
		}) as RexClient['call'],
	}));
	await t.runtime.ensureCompanion(space, t.start);
	await t.resubscribe();
	reported = false;
	await t.runtime.ensureAgent(space, t.start);
	await until(() => t.kept(agent).length === 1, {what: 'the late record'});
	expect(t.kept(agent)).toEqual([['late']]);
});

test('the spaces a Rex restart took down are given once to start again, whichever process closed their shells', async () => {
	const t = setup();
	const other: SpaceRef = {repo: 'r', key: 'K-2'};
	await t.runtime.ensureAgent(space, t.start);
	await t.runtime.ensureAgent(other, t.start);
	t.restart();
	// Another process lists the blocks, as a launcher handing over to a rail does.
	const launcher = rexRuntime({
		client: t.rex.client,
		place,
		launch: {backend: 'rex', mainRepoRoot: () => t.cwd},
	});
	await launcher.liveSpaces(space.repo);
	expect(t.blocks().filter(block => block.label.startsWith('agent'))).toEqual(
		[],
	);
	const taken = (await t.runtime.takeRestoredSpaces?.(space.repo)) ?? [];
	expect([...taken].sort()).toEqual(['K-1', 'K-2']);
	expect(await t.runtime.takeRestoredSpaces?.(space.repo)).toEqual([]);
});

test('a stored split Rex brought back as a shell starts again beside a companion Rex kept running', async () => {
	const t = setup();
	const companion = t.runtime.companionPanes;
	await t.runtime.ensureCompanion(space, t.start);
	expect(await seedCompanionSplits(companion, space, async () => [])).toEqual({
		kind: 'seeded',
		started: false,
	});
	expect(
		await companion.run(space, 'logs', {
			command: 'tail -f log',
			split: 'down',
			origin: 'request',
		}),
	).toEqual({kind: 'created'});
	const kept = t.blockOf('companion').block_id;
	t.restart([kept]);
	await t.runtime.liveSpaces(space.repo);
	expect(t.blocks().map(block => block.label)).toEqual(['companion']);

	expect(await seedCompanionSplits(companion, space, async () => [])).toEqual({
		kind: 'seeded',
		started: true,
	});
	expect(t.blockOf('companion').block_id).toBe(kept);
	expect(t.blockOf('logs').command.join(' ')).toContain('tail -f log');
});

test('a pane whose launch lock another process holds is not started, and the failure names the lock', async () => {
	const dir = tempDir('rex-pane-lock-');
	const server = `unix://${path.join(dir, 'server.sock')}`;
	await holdLockInParent(path.join(dir, 'rex-pane-r-K-1-agent'));
	setLockTimingForTests({timeoutMs: 50, retryMs: 5});
	teardown(resetLockTimingForTests);
	let ran = false;

	const outcome = await withPaneLock(
		{server, sessionId: null, blockId: null},
		rexCliClient({server, env: process.env}),
		space.repo,
		space.key,
		agent,
		async () => {
			ran = true;
			return {kind: 'started'} as const;
		},
	);

	expect(outcome).toEqual({
		kind: 'failed',
		reason: `Cannot start K-1's agent pane: another process holds ${path.join(dir, 'rex-pane-r-K-1-agent.lock')}`,
	});
	expect(ran).toBe(false);
});

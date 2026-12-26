// The runtime and companion panes contracts against a fake Rex server and
// against a real isolated `rex server run` when the run found a real `rex`.

import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {expect, test} from 'bun:test';
import {companionPanesContract} from '../../test/helpers/companion-panes-contract.ts';
import {fakeRex} from '../../test/helpers/fake-rex.ts';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {runtimeContract} from '../../test/helpers/runtime-contract.ts';
import {setTestEnv, teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {snapshotOf} from '../../test/helpers/program-status.ts';
import {readStatus} from '../../test/helpers/tmux-status.ts';
import {spacesNamedBy} from '../../test/helpers/state.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import {until} from '../../test/helpers/wait.ts';
import {named} from '../agent-keys.ts';
import {parseAgentScreen} from '../agent-screen.ts';
import type {SpaceRef, StartPolicy} from '../backend-port.ts';
import {createBackend, readBackendEnv, readSettings} from '../backends.ts';
import type {ProgramStatusInfo} from '../program-status.ts';
import {WorkspaceStatuses} from '../workspace-status.ts';
import {withBlankCells, type RexProgramStatusSource} from './runtime.ts';
import {
	agentBlockLabel,
	blockOwnsRepo,
	companionBlockLabel,
	parseBlockLabel,
	splitBlockLabel,
} from './blocks.ts';
import {rexCliClient, type RexClient} from './client.ts';
import {REX_INSTALL_HINT} from './failure.ts';
import {watchRexReports} from './report-watch.ts';
import {listRepoBlocks} from './sessions.ts';

async function rexRuntimeOn(
	client: RexClient,
	envOverrides: Record<string, string> = {},
	programStatus?: RexProgramStatusSource,
) {
	return createBackend('rex', {
		settings: await readSettings(envOverrides),
		checkout: {repoName: 'repo'},
		spaces: spacesNamedBy({
			get: () => unreachable('rex names blocks by label'),
			list: () => unreachable('rex names blocks by label'),
		}),
		tmux: {
			inner: () => unreachable('rex runs no tmux'),
			outer: () => unreachable('rex runs no tmux'),
			status: readStatus(),
		},
		connectCore: () => unreachable('rex runs no herdr-core'),
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr'),
		herdrApp: async () => unreachable('no Herdr window'),
		rex: client,
		programStatus,
	}).runtime;
}

async function downRexRuntime() {
	const missingSocket = path.join(tempDir('rexdown-'), 'missing.sock');
	const server = `unix://${missingSocket}`;
	return rexRuntimeOn(
		rexCliClient({stateDb: '/unused/state.db', server, env: process.env}),
		{
			REX_SERVER: server,
		},
	);
}

async function harness(
	client: RexClient,
	envOverrides: Record<string, string> = {},
) {
	const cwd = tempDir('rexrt-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd, env: {}},
		}),
	};
	const {rex: place} = await readBackendEnv(envOverrides);
	return {
		runtime: await rexRuntimeOn(client, envOverrides),
		down: await downRexRuntime(),
		space: {repo: 'r', key: 'K-1'},
		start,
		cwd,
		async inside(space: SpaceRef) {
			const listed = await listRepoBlocks(space.repo, place, client);
			if (!listed.ok || listed.value.kind !== 'blocks') {
				throw new Error('no rex repo blocks');
			}

			const agent = listed.value.entries.find(
				e => e.parsed.kind === 'agent' && e.parsed.key === space.key,
			);
			if (!agent) throw new Error('no agent block');
			return rexRuntimeOn(client, {
				...envOverrides,
				REX_SESSION: listed.value.sessionId,
				REX_BLOCK: agent.block.block_id,
			});
		},
	};
}

function splitShell() {
	setTestEnv('SHELL', '/bin/sh');
}

// ---- Label round-trips ----

test('block labels round-trip repo, key, seeded, split direction, order and size', () => {
	const agent = parseBlockLabel(agentBlockLabel('my:repo', 'STE-95'));
	expect(agent).toEqual({kind: 'agent', repo: 'my:repo', key: 'STE-95'});
	expect(blockOwnsRepo(agent, 'my:repo')).toBe(true);

	const comp = parseBlockLabel(companionBlockLabel('r', 'K-1', true));
	expect(comp).toEqual({
		kind: 'companion',
		repo: 'r',
		key: 'K-1',
		seeded: true,
	});

	const split = parseBlockLabel(
		splitBlockLabel({
			repo: 'r',
			key: 'K-1',
			name: 'logs',
			split: 'right',
			order: 123456,
			size: '30%',
		}),
	);
	expect(split).toEqual({
		kind: 'split',
		repo: 'r',
		key: 'K-1',
		name: 'logs',
		split: 'right',
		order: 123456,
		size: '30%',
	});
});

// ---- Contract suites (fake + real isolated Rex server) ----

runtimeContract('rex (fake)', async () => {
	const fake = fakeRex();
	return harness(fake.client);
});

runtimeContract(
	'rex (isolated)',
	async () => {
		splitShell();
		const iso = await startIsolatedRex();
		return harness(iso.client, {REX_SERVER: iso.server});
	},
	process.env[TEST_REAL_REX] ? test : test.skip,
);

companionPanesContract('rex (fake)', async () => {
	splitShell();
	const fake = fakeRex();
	return {...(await harness(fake.client)), replaces: true, timeoutMs: 2000};
});

companionPanesContract(
	'rex (isolated)',
	async () => {
		splitShell();
		const iso = await startIsolatedRex();
		return {
			...(await harness(iso.client, {REX_SERVER: iso.server})),
			replaces: true,
			timeoutMs: 15_000,
		};
	},
	process.env[TEST_REAL_REX] ? test : test.skip,
);

// ---- Rex-specific runtime capabilities ----

test('rex supports paste mode, typing without Enter, and styled capture', async () => {
	const fake = fakeRex();
	const {runtime, space, start} = await harness(fake.client);
	expect(runtime.textEntry.mode).toBe('paste');

	await runtime.ensureAgent(space, start);
	if (runtime.textEntry.mode === 'paste') {
		expect(await runtime.textEntry.paste(space, 'draft text')).toEqual({
			kind: 'pasted',
		});
	}

	const cap = await runtime.capture(space, 20);
	expect(cap).toEqual({kind: 'screen', text: 'draft text', styled: true});

	await runtime.ensureCompanion(space, start);
	expect(
		await runtime.companionPanes.input(space, 'main', [
			{kind: 'text', text: 'partial', submit: false},
		]),
	).toEqual({kind: 'sent'});
	const read = await runtime.companionPanes.read(space, 'main', 20);
	expect(read).toEqual({kind: 'screen', text: 'partial'});
});

test('rex reports OSC 7501 status and refuses submitText when blocked', async () => {
	const fake = fakeRex();
	const {runtime, space, start} = await harness(fake.client);
	await runtime.ensureAgent(space, start);

	const [session] = [...fake.sessions.values()];
	const [block] = [...session!.blocks.values()];
	fake.reportStatus(session!.session_id, block!.block_id, [
		{
			state: 'blocked',
			kind: 'permission',
			app: 'claude',
			msg: 'Allow bash?',
			updated_at: '2026-12-01T22:00:00Z',
		},
	]);

	const facts = await runtime.agentFacts(space);
	expect(facts.kind === 'agent' && facts.facts.reported?.info).toMatchObject({
		status: 'blocked',
		kind: 'permission',
		app: 'claude',
		message: 'Allow bash?',
	});
	expect(await runtime.submitText(space, 'hello')).toEqual({kind: 'prompt'});
});

test('watchReports delivers live OSC 7501 updates and reconnects after drop', async () => {
	const fake = fakeRex();
	const {runtime, space, start} = await harness(fake.client);
	await runtime.ensureAgent(space, start);

	const statuses = new WorkspaceStatuses(space.repo, runtime, {
		read: async () => ({status: 'unknown'}),
		watch: () => () => {},
	});
	expect(await statuses.read(space.key)).toEqual({status: 'unknown'});
	const updates: Array<ReadonlyMap<string, ProgramStatusInfo>> = [];
	const stop = statuses.watch(
		update => updates.push(update),
		() => true,
	);
	teardown(stop);

	const [session] = [...fake.sessions.values()];
	const [block] = [...session!.blocks.values()];
	await delay(20);
	fake.reportStatus(session!.session_id, block!.block_id, [
		{state: 'working', app: 'codex', updated_at: '2026-12-01T22:00:00Z'},
	]);
	await until(() => updates.length > 0);
	expect(updates.at(-1)?.get(space.key)).toMatchObject({
		status: 'working',
		app: 'codex',
	});

	// Reconnect test
	const heard: string[] = [];
	const {rex: place} = await readBackendEnv({});
	const stopWatch = watchRexReports(
		space.repo,
		place,
		fake.client,
		key => heard.push(key),
		10,
	);
	await delay(20);
	fake.dropStreams();
	await until(() => heard.includes(space.key));
	stopWatch();
});

test('a report watch follows the session that replaces a destroyed one', async () => {
	const fake = fakeRex();
	const {runtime, space, start} = await harness(fake.client);
	await runtime.ensureAgent(space, start);
	const heard: string[] = [];
	const {rex: place} = await readBackendEnv({});
	teardown(
		watchRexReports(space.repo, place, fake.client, key => heard.push(key), 10),
	);
	const report = () => {
		const [session] = fake.sessions.values();
		const [block] = session!.blocks.values();
		heard.length = 0;
		fake.reportStatus(session!.session_id, block!.block_id, [
			{state: 'working', app: 'codex', updated_at: '2026-12-01T22:00:00Z'},
		]);
		return [...heard];
	};

	await until(() => report().length > 0, {what: 'the watch to connect'});

	const [destroyed] = fake.sessions.keys();
	fake.calls.length = 0;
	await fake.client.call('session.destroy', {}, {sessionId: destroyed!});
	await until(() => fake.calls.some(({method}) => method === 'session.list'), {
		what: 'the watch to look for the session again',
	});
	await runtime.ensureAgent(space, start);
	await until(() => report().length > 0, {
		what: 'the watch to hear of the new session',
	});
	expect(report()).toEqual([space.key]);
});

test('an explicit start replaces an agent block back at its shell, and only that', async () => {
	const fake = fakeRex();
	const h = await harness(fake.client);
	// The launch wrapper's exit mark reached the daemon.
	const runtime = await rexRuntimeOn(
		fake.client,
		{},
		{
			read: async (key, pane) =>
				snapshotOf({repo: h.space.repo, key, pane}, [], {atShell: true}),
			watch: () => () => {},
		},
	);
	expect(await runtime.ensureAgent(h.space, h.start)).toEqual({
		kind: 'started',
	});
	const {rex: place} = await readBackendEnv({});
	const agentBlocks = async () => {
		const listed = await listRepoBlocks(h.space.repo, place, fake.client);
		if (!listed.ok || listed.value.kind !== 'blocks') return [];
		const session = fake.sessions.get(listed.value.sessionId);
		return listed.value.entries
			.filter(
				entry =>
					entry.parsed.kind === 'agent' && entry.parsed.key === h.space.key,
			)
			.map(entry => session!.blocks.get(entry.block.block_id)!);
	};
	const [exited] = await agentBlocks();
	if (!exited) throw new Error('no agent block');
	exited.foreground = 'zsh';

	// Showing the space keeps the shell the agent left.
	expect(await runtime.ensureAgent(h.space, h.start)).toEqual({
		kind: 'running',
	});
	const kept = await agentBlocks();
	expect(kept.map(block => block.block_id)).toEqual([exited.block_id]);

	expect(
		await runtime.ensureAgent(h.space, {...h.start, relaunch: true}),
	).toEqual({kind: 'started'});
	const after = await agentBlocks();
	expect(after).toHaveLength(1);
	expect(after[0]!.block_id).not.toBe(exited.block_id);
});

test('reap sweeps orphaned space blocks while keeping registered spaces and main', async () => {
	const fake = fakeRex();
	const {runtime, start} = await harness(fake.client);
	const repo = 'r';
	await runtime.ensureAgent({repo, key: 'main'}, start);
	await runtime.ensureAgent({repo, key: 'KEEP-1'}, start);
	await runtime.ensureAgent({repo, key: 'ORPHAN-1'}, start);
	await runtime.ensureCompanion({repo, key: 'ORPHAN-1'}, start);

	const reaped = await runtime.reap(repo, new Set(['KEEP-1']));
	expect(reaped).toEqual({kind: 'done', changed: 2});

	const live = await runtime.liveSpaces(repo);
	expect(live.kind === 'live' && [...live.keys].sort()).toEqual([
		'KEEP-1',
		'main',
	]);
});

test('restarted main companion preserves seeded flag', async () => {
	const fake = fakeRex();
	const {runtime, space, start} = await harness(fake.client);
	await runtime.ensureCompanion(space, start);
	expect(await runtime.companionPanes.markSeeded(space)).toEqual({
		kind: 'done',
	});
	expect(
		await runtime.companionPanes.run(space, 'main', {
			command: 'htop',
			split: 'down',
			origin: 'request',
		}),
	).toEqual({kind: 'restarted', replaced: true});
	const listed = await runtime.companionPanes.list(space);
	expect(listed.kind === 'panes' && listed.seeded).toBe(true);
});

test('missing rex binary reports unavailable with install hint', async () => {
	const missingPath = tempDir('norex-');
	const client = rexCliClient({
		stateDb: '/unused/state.db',
		server: null,
		env: {...process.env, PATH: missingPath},
	});
	const runtime = await rexRuntimeOn(client);
	const res = await runtime.ensureAgent(
		{repo: 'r', key: 'K-1'},
		{
			kind: 'start',
			prepare: async () => unreachable('should fail before prepare'),
		},
	);
	expect(res.kind).toBe('unavailable');
	expect(res.kind === 'unavailable' && res.reason).toContain(REX_INSTALL_HINT);
});

test('rex expands CSI n C cursor-forward gaps in vt capture so multi-tab questions parse', async () => {
	expect(
		withBlankCells(
			'←\u001B[1C☐\u001B[1CBase\u001B[1Cbranch\u001B[2C☐\u001B[1CTurn\u001B[1Cend\u001B[C☐\u001B[0CWhere',
		),
	).toBe('← ☐ Base branch  ☐ Turn end ☐ Where');

	const fake = fakeRex();
	const {runtime, space} = await harness(fake.client);
	await runtime.ensureAgent(space, {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'claude', reportExit: false, cwd: '/w', env: {}},
		}),
	});
	const session = [...fake.sessions.values()][0];
	const block = session ? [...session.blocks.values()][0] : undefined;
	expect(block).toBeDefined();
	if (!block) return;
	// Simulate Rex's `vt` formatter encoding spaces as CSI n C cursor-forward.
	block.screen = [
		'\u001B[2m←\u001B[0m\u001B[1C\u001B[1m☐\u001B[1CBase\u001B[1Cbranch\u001B[0m\u001B[2C☐\u001B[1CTurn\u001B[1Cend\u001B[2C☐\u001B[1CWhere\u001B[2C☐\u001B[1CPace\u001B[2C✔\u001B[1CSubmit\u001B[1C→',
		'',
		'Which\u001B[1Cbase\u001B[1Cbranch?',
		'',
		'❯\u001B[1C1.\u001B[1Cmain',
		'\u001B[4CBranch\u001B[1Coff\u001B[1Corigin/main',
		'\u001B[2C2.\u001B[1CSTE-86',
		'\u001B[4CStack\u001B[1Con\u001B[1CSTE-86',
		'\u001B[2C3.\u001B[1COff\u001B[1Cmain',
		'\u001B[4CFresh\u001B[1Cbranch',
		'',
		'Enter\u001B[1Cto\u001B[1Cselect\u001B[1C·\u001B[1C↑/↓\u001B[1Cto\u001B[1Cnavigate\u001B[1C·\u001B[1CEsc\u001B[1Cto\u001B[1Ccancel',
	].join('\n');

	const cap = await runtime.capture(space, 30);
	expect(cap.kind).toBe('screen');
	if (cap.kind !== 'screen') return;
	expect(cap.text).not.toContain('\u001B[1C');
	expect(cap.text).not.toContain('\u001B[2C');

	const parsed = parseAgentScreen(cap.text, new Date(), {styled: cap.styled});
	expect(parsed.question).not.toBeNull();
	expect(parsed.question?.tabs).toEqual([
		'Base branch',
		'Turn end',
		'Where',
		'Pace',
	]);
	expect(parsed.question?.question).toBe('Which base branch?');
	expect(parsed.question?.options.map(o => o.label)).toEqual([
		'main',
		'STE-86',
		'Off main',
	]);
});

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server streams live OSC 7501 reports and preserves VT styling in capture',
	async () => {
		splitShell();
		const iso = await startIsolatedRex();
		const {runtime, space} = await harness(iso.client, {
			REX_SERVER: iso.server,
		});
		const cwd = tempDir('rexosc-');
		const heard: string[] = [];
		const {rex: place} = await readBackendEnv({REX_SERVER: iso.server});
		const stop = watchRexReports(
			space.repo,
			place,
			iso.client,
			key => heard.push(key),
			50,
		);
		teardown(stop);

		await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: String.raw`sleep 0.3; printf '\033]7501;state=working:app=fixture\033\\'; printf '\033[31mSTYLED_OK\033[0m\n'; sleep 60`,
					reportExit: false,
					cwd,
					env: {},
				},
			}),
		});

		await until(
			async () => {
				const facts = await runtime.agentFacts(space);
				return (
					facts.kind === 'agent' &&
					facts.facts.reported?.info.status === 'working' &&
					facts.facts.reported?.info.app === 'fixture'
				);
			},
			{timeoutMs: 10_000},
		);

		const cap = await runtime.capture(space, 20);
		expect(cap.kind).toBe('screen');
		if (cap.kind === 'screen') {
			expect(cap.styled).toBe(true);
			expect(cap.text).toContain('STYLED_OK');
			expect(cap.text).toContain('\u001B[');
		}

		// Also verify Enter key press succeeds on the live server.
		expect(await runtime.press(space, [named('Enter')])).toEqual({
			kind: 'sent',
		});

		await until(() => heard.includes(space.key), {timeoutMs: 10_000});
	},
	30_000,
);

test("a Rex capture's blank cells read as spaces, so a draft and a dialog option parse as they would under tmux", () => {
	const draft = parseAgentScreen(
		withBlankCells('\u001B[1m›\u001B[0m\u001B[1Cmy draft text\u001B[4X'),
		new Date(),
		{styled: true},
	);
	expect(draft.composer).toBe('my draft text');
	expect(withBlankCells('4.\u001B[1CCancel\u001B[3Xend')).toBe(
		'4. Cancel   end',
	);
	const agyDraft = parseAgentScreen(
		withBlankCells(
			[
				'────────────────────',
				'>\u001B[1Cfix\u001B[1Cthe\u001B[1Ctests',
				'────────────────────',
				'-- INSERT --',
			].join('\n'),
		),
		new Date(),
		{styled: true},
	);
	expect(agyDraft.agyComposer?.vimInsert).toBe(true);
	expect(agyDraft.composer).toBe('fix the tests');
});

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex vt capture of a dim+inverse Claude placeholder reads as an empty composer',
	async () => {
		const iso = await startIsolatedRex();
		const {runtime, space} = await harness(iso.client, {
			REX_SERVER: iso.server,
		});
		const cwd = tempDir('rexdim-');
		await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: String.raw`printf '\n────────────────────\n❯ \033[2m\033[7mT\033[27mry "edit types.ts"\033[0m\n────────────────────\n'; sleep 60`,
					reportExit: false,
					cwd,
					env: {},
				},
			}),
		});

		await until(
			async () => {
				const cap = await runtime.capture(space, 10);
				return cap.kind === 'screen' && cap.text.includes('edit types.ts');
			},
			{timeoutMs: 10_000},
		);

		const cap = await runtime.capture(space, 10);
		expect(cap.kind).toBe('screen');
		if (cap.kind !== 'screen') return;
		const parsed = parseAgentScreen(cap.text, new Date(), {
			styled: cap.styled,
		});
		expect(parsed.composer).toBe('');
	},
	30_000,
);

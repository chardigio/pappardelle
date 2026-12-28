import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {setTestEnv, teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {until, untilValue} from '../../test/helpers/wait.ts';
import {submitPrompt} from '../agent-send.ts';
import {createProgramStatusDao} from '../program-status-daemon.ts';
import {StatusClient} from '../status-client.ts';
import {serveStatusDaemon} from '../status-daemon.ts';
import {readBlockProgramStatus} from './blocks.ts';
import {rexRuntime} from './runtime.ts';
import {lookupSpaceBlock} from './sessions.ts';
import {Osc7501Filter, rexStatusPane} from './status-filter-stream.ts';

test('passes normal text, ANSI colors, Kitty graphics, and other OSC sequences through untouched', () => {
	const reports: string[] = [];
	const filter = new Osc7501Filter(raw => reports.push(raw.toString('utf8')));
	const sample =
		'hello \u001B[31mred\u001B[0m ' +
		'\u001B]0;window title\u0007' +
		'\u001B]133;A\u0007' +
		'\u001B]7577;resume=1\u001B\\' +
		'\u001B_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\u001B\\' +
		'world';

	const out = Buffer.concat([
		filter.transform(Buffer.from(sample, 'utf8')),
		filter.flush(),
	]).toString('utf8');

	expect(out).toBe(sample);
	expect(reports).toEqual([]);
});

test('swaps each OSC 7577 report for what the filter reports in its stead, and passes its query on', () => {
	const bodies: string[] = [];
	const filter = new Osc7501Filter(undefined, body => {
		bodies.push(body);
		return '<to rex>';
	});
	const input =
		'a\u001B]7577;pid=1:mac=00\u001B\\b\u001B]7577;?\u0007c\u001B]7577;pid=2\u0007';
	const out = Buffer.concat([
		...[...input].map(char => filter.transform(Buffer.from(char))),
		filter.flush(),
	]).toString('utf8');

	expect(out).toBe('a<to rex>b\u001B]7577;?\u0007c<to rex>');
	expect(bodies).toEqual(['pid=1:mac=00', 'pid=2']);
});

test('passes OSC 7501 capability queries through so agents still discover support', () => {
	const reports: string[] = [];
	const filter = new Osc7501Filter(raw => reports.push(raw.toString('utf8')));
	const queries = 'a\u001B]7501;?\u0007b\u001B]7501;?\u001B\\c';

	const out = Buffer.concat([
		filter.transform(Buffer.from(queries, 'utf8')),
		filter.flush(),
	]).toString('utf8');

	expect(out).toBe(queries);
	expect(reports).toEqual([]);
});

test('strips ST- and BEL-terminated OSC 7501 reports and delivers raw sequences to callback', () => {
	const reports: string[] = [];
	const filter = new Osc7501Filter(raw => reports.push(raw.toString('utf8')));
	const input =
		'before' +
		'\u001B]7501;state=done:app=claude-code\u001B\\' +
		'mid' +
		'\u001B]7501;state=blocked:kind=permission\u0007' +
		'after';

	const out = Buffer.concat([
		filter.transform(Buffer.from(input, 'utf8')),
		filter.flush(),
	]).toString('utf8');

	expect(out).toBe('beforemidafter');
	expect(reports).toEqual([
		'\u001B]7501;state=done:app=claude-code\u001B\\',
		'\u001B]7501;state=blocked:kind=permission\u0007',
	]);
});

test('handles arbitrary chunk boundaries across ESC, prefix, payload, and ST', () => {
	const reports: string[] = [];
	const filter = new Osc7501Filter(raw => reports.push(raw.toString('utf8')));
	const full = 'ok\u001B]7501;state=working:app=agy\u001B\\done';
	const chunks: Buffer[] = [];
	for (const ch of full) {
		chunks.push(filter.transform(Buffer.from(ch, 'utf8')));
	}

	chunks.push(filter.flush());

	expect(Buffer.concat(chunks).toString('utf8')).toBe('okdone');
	expect(reports).toEqual(['\u001B]7501;state=working:app=agy\u001B\\']);
});

test('flushes malformed oversized OSC 7501 sequences instead of stalling output', () => {
	const reports: string[] = [];
	const filter = new Osc7501Filter(raw => reports.push(raw.toString('utf8')));
	const huge = `\u001B]7501;${'x'.repeat(4200)}tail`;

	const out = Buffer.concat([
		filter.transform(Buffer.from(huge, 'utf8')),
		filter.flush(),
	]).toString('utf8');

	expect(out).toBe(huge);
	expect(reports).toEqual([]);
});

test('rexStatusPane produces a deterministic 32-hex generation from blockId', () => {
	const a = rexStatusPane('block:123', '42');
	const b = rexStatusPane('block:123', '42');
	const c = rexStatusPane('block:456', '42');
	expect(a).toEqual(b);
	expect(a.generation).toMatch(/^[a-f\d]{32}$/);
	expect(a.generation).not.toBe(c.generation);
	// The rail and each block's status filter compute it apart, and an older
	// filter may still be running when the rail is updated.
	expect(a.generation).toBe(
		createHash('sha256').update('block:123').digest('hex').slice(0, 32),
	);
});

/** A Rex runtime with the status filter on, its server and its status daemon all of the test's own. */
async function filteredRex() {
	const iso = await startIsolatedRex();
	const dir = tempDir('rex-status-filter-');
	const socketPath = path.join(dir, 'status.sock');
	const startedDaemon = await serveStatusDaemon(socketPath);
	if (startedDaemon.kind !== 'serving') {
		throw new Error(`status daemon failed: ${startedDaemon.kind}`);
	}

	const statusClient = new StatusClient(socketPath, {repo: 'filter-repo'});
	teardown(async () => {
		statusClient.close();
		await startedDaemon.daemon.close();
	});

	const programStatus = createProgramStatusDao({
		repo: 'filter-repo',
		stateDir: dir,
		socketPath,
		statusClient,
		dbPath: path.join(dir, 'state.db'),
	});
	const place = {server: iso.server, sessionId: null, blockId: null};
	const runtime = rexRuntime({
		client: iso.client,
		place,
		launch: {backend: 'rex', mainRepoRoot: () => dir},
		programStatus,
		statusFilter: true,
	});
	return {iso, dir, socketPath, place, runtime};
}

const rexTest = process.env[TEST_REAL_REX] ? test : test.skip;

rexTest(
	'isolated Rex agent block with statusFilter strips OSC 7501 from Rex while publishing to status daemon',
	async () => {
		const {iso, dir, socketPath, place, runtime} = await filteredRex();

		const space = {repo: 'filter-repo', key: 'FILT-1'};
		const started = await runtime.ensureAgent(space, {
			kind: 'start',
			async prepare() {
				return {
					kind: 'prepared',
					launch: {
						cwd: dir,
						env: {
							PAPPARDELLE_STATUS_SOCKET: socketPath,
						},
						command: String.raw`printf '\033]7501;state=done:app=fixture\033\\VISIBLE_OK\n'; sleep 60`,
						reportExit: false,
					},
				};
			},
		});
		expect(started).toEqual({kind: 'started'});

		// 1. Daemon-backed agentFacts receives the real OSC 7501 status.
		await until(async () => {
			const facts = await runtime.agentFacts(space);
			return (
				facts.kind === 'agent' &&
				facts.facts.reported?.info.status === 'done' &&
				facts.facts.reported?.info.app === 'fixture'
			);
		});

		// 2. Visible text still reached Rex's terminal screen.
		await until(async () => {
			const cap = await runtime.capture(space, 20);
			return cap.kind === 'screen' && cap.text.includes('VISIBLE_OK');
		});

		// 3. Rex's own program_status on the block stays empty (no Rex ring!).
		const lookup = await lookupSpaceBlock(space, 'agent', place, iso.client);
		expect(lookup.kind).toBe('found');
		if (lookup.kind === 'found') {
			const raw = await readBlockProgramStatus(
				lookup.sessionId,
				lookup.block.block_id,
				iso.client,
			);
			expect(raw.ok).toBe(true);
			if (raw.ok) expect(raw.value).toEqual([]);
		}

		await runtime.kill(space);
	},
);

rexTest(
	'an agent started again from the shell of its Rex block is seen to end again',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const {dir, socketPath, runtime} = await filteredRex();
		const space = {repo: 'filter-repo', key: 'FILT-2'};
		const agent = path.join(dir, 'agent');
		const quit = path.join(dir, 'quit');
		writeFileSync(
			agent,
			String.raw`#!/bin/sh
printf '\033]7501;state=idle:app=fixture\007'
until [ -e '${quit}' ]; do sleep 0.1; done
rm '${quit}'
`,
			{mode: 0o755},
		);
		const reaches = async (what: string, status: string, atShell: boolean) =>
			untilValue(
				async () => {
					const lookup = await runtime.agentFacts(space);
					return lookup.kind === 'agent' ? lookup.facts.reported : null;
				},
				reported =>
					reported?.info.status === status && reported.atShell === atShell,
				{what, timeoutMs: 15_000, intervalMs: 100},
			);

		await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					cwd: dir,
					env: {PAPPARDELLE_STATUS_SOCKET: socketPath},
					command: agent,
					reportExit: true,
				},
			}),
		});
		await reaches('the agent to report', 'idle', false);
		writeFileSync(quit, '');
		await reaches('the exit mark', 'unknown', true);

		await runtime.submitText(space, agent);
		await reaches('the agent started by hand to report', 'idle', false);
		writeFileSync(quit, '');
		await reaches('its end to be seen', 'unknown', true);
		expect(
			await submitPrompt(runtime, space, 'hello', {
				lock: {dir: path.join(dir, 'locks')},
			}),
		).toBe('exited');

		await runtime.kill(space);
	},
	60_000,
);

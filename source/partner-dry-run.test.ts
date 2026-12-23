import {expect, test} from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {stopPids} from '../test/helpers/processes.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {isPidAlive} from './file-lock.ts';
import {automationStateDir, RAN_MARKER} from './partner-agents.ts';
import type {AutomationConfig} from './partner-automations.ts';
import {dryRunAutomation} from './partner-dry-run.ts';

function harness() {
	const home = tempDir('partner-dry-run-');
	const out: string[] = [];
	const err: string[] = [];
	let stopped = () => {};
	return {
		out,
		err,
		stateDir: automationStateDir('repo', 'reviewer', 'poll', home),
		stop() {
			stopped();
		},
		run: async (config: Omit<AutomationConfig, 'name'>, forMs = 60_000) =>
			dryRunAutomation(
				{name: 'reviewer'},
				{name: 'poll', ...config},
				{
					repoName: 'repo',
					forMs,
					mainRoot: home,
					env: {PATH: process.env['PATH'], PAPPARDELLE_SPACE: 'STA-1'},
					onStop(listener) {
						stopped = listener;
					},
					out: text => out.push(text),
					err: text => err.push(text),
					home,
				},
			),
	};
}

test('a dry run prints what would be sent, and what the script remembers stays as it was', async () => {
	const h = harness();
	fs.mkdirSync(h.stateDir, {recursive: true});
	fs.writeFileSync(path.join(h.stateDir, 'seen'), '41');
	fs.writeFileSync(path.join(h.stateDir, RAN_MARKER), '');
	const code = await h.run({
		run: 'cd "$PAPPARDELLE_AUTOMATION_STATE_DIR"; echo "after $(cat seen)"; echo "bot: noise"; echo 42 > seen; echo "as [$PAPPARDELLE_SPACE$PAPPARDELLE_AUTOMATION_FIRST_RUN]"',
		every: '5m',
		ignore: ['^bot: '],
	});
	expect({code, out: h.out, err: h.err}).toEqual({
		code: 0,
		out: ['after 41\nas []'],
		err: [],
	});
	expect(fs.readFileSync(path.join(h.stateDir, 'seen'), 'utf8')).toBe('41');
});

test('links in the state folder lead into the copy, and links out of it still work', async () => {
	const h = harness();
	const file = (...names: string[]) => path.join(h.stateDir, ...names);
	fs.mkdirSync(file('days'), {recursive: true});
	fs.writeFileSync(file('days', 'mon'), 'kept');
	fs.writeFileSync(file('days', 'tue'), 'kept');
	fs.writeFileSync(file('..', 'shared'), 'shared');
	fs.symlinkSync('mon', file('days', 'relative'));
	fs.symlinkSync(file('days', 'tue'), file('absolute'));
	fs.symlinkSync('../shared', file('outside'));
	fs.symlinkSync('days', file('folder'));
	fs.symlinkSync(file('days', 'tue'), file('days', 'inner'));
	fs.symlinkSync('.', file('self'));
	const code = await h.run({
		run: 'cd "$PAPPARDELLE_AUTOMATION_STATE_DIR"; echo new > days/relative; echo new > absolute; cat days/mon days/tue outside',
		every: '5m',
	});
	expect({code, out: h.out}).toEqual({code: 0, out: ['new\nnew\nshared']});
	expect(fs.readFileSync(file('days', 'mon'), 'utf8')).toBe('kept');
	expect(fs.readFileSync(file('days', 'tue'), 'utf8')).toBe('kept');
	expect(fs.readlinkSync(file('days', 'inner'))).toBe(file('days', 'tue'));
});

test('a dry run before any good run is a first run, and leaves no state folder behind', async () => {
	const h = harness();
	const code = await h.run({
		run: 'echo "first: $PAPPARDELLE_AUTOMATION_FIRST_RUN"',
		every: '5m',
	});
	expect({code, out: h.out}).toEqual({code: 0, out: ['first: 1']});
	expect(fs.existsSync(h.stateDir)).toBe(false);
});

test('a dry run that fails says why and sends nothing', async () => {
	const h = harness();
	const code = await h.run({
		run: 'echo partial; echo "401 Unauthorized" >&2; exit 2',
		every: '5m',
	});
	expect({code, out: h.out}).toEqual({code: 1, out: []});
	expect(h.err).toContain('poll failed: exit 2: 401 Unauthorized');
});

test('a dry run of a long-lived automation prints each line until it is stopped, and ends what it started', async () => {
	const h = harness();
	const running = h.run({
		run: 'echo one; echo "bot: noise"; sleep 60 & echo $!; wait',
		ignore: ['^bot: '],
	});
	await until(() => h.out.length === 2, {what: 'the lines'});
	expect(h.out[0]).toBe('one');
	const child = Number(h.out[1]);
	teardown(async () => stopPids([child], 0));
	h.stop();
	expect(await running).toBe(0);
	await until(() => !isPidAlive(child), {what: 'the script to end'});
});

test('a dry run of a long-lived automation ends by itself when its time is up', async () => {
	const h = harness();
	const code = await h.run({run: 'echo one; exec sleep 60'}, 300);
	expect({code, out: h.out}).toEqual({code: 0, out: ['one']});
});

test('a socket in the state folder does not stop a dry run', async () => {
	const h = harness();
	fs.mkdirSync(h.stateDir, {recursive: true});
	fs.writeFileSync(path.join(h.stateDir, 'seen'), '');
	const socket = path.join(h.stateDir, 's');
	const server = Bun.listen({unix: socket, socket: {data() {}}});
	teardown(() => {
		server.stop(true);
	});
	const code = await h.run({
		run: 'ls "$PAPPARDELLE_AUTOMATION_STATE_DIR"',
		every: '5m',
	});
	expect({code, out: h.out}).toEqual({code: 0, out: ['seen']});
});

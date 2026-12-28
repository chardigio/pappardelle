import {expect, test} from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {stopPids} from '../test/helpers/processes.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {isPidAlive} from './file-lock.ts';
import {keepChild} from './kept-child.ts';

const SOON = {initialMs: 10, maxMs: 10, resetAfterMs: 60_000};

/** Keeps a child that runs each of `scripts` in turn, then the last again. */
function keep(
	scripts: string[],
	options: Partial<Parameters<typeof keepChild>[0]> = {},
) {
	const events: string[] = [];
	const starts: number[] = [];
	const kept = keepChild({
		name: 'Test',
		log: {warn() {}},
		command() {
			starts.push(starts.length + 1);
			const script = scripts[starts.length - 1] ?? scripts.at(-1)!;
			return ['sh', '-c', script, 'sh', String(starts.length)];
		},
		onLine: line => events.push(line),
		onEnd: () => events.push('ended'),
		stopBy: 'kill',
		restart: SOON,
		...options,
	});
	teardown(() => {
		kept.stop();
	});
	return {kept, events, starts};
}

test('a child that ends is started again with its command read anew, and gets the lines written in between', async () => {
	const {kept, events} = keep(['read line; echo "$1 got $line"'], {
		onEnd() {
			events.push('ended');
			kept.write(`after ${events.length}`);
		},
	});
	kept.write('first');
	await until(() => events.length >= 4, {what: 'two runs'});
	expect(events.slice(0, 4)).toEqual([
		'1 got first',
		'ended',
		'2 got after 2',
		'ended',
	]);
});

test('a line written after the child exits waits for the next one, though something still holds its output', async () => {
	const {kept, events} = keep([
		'sleep 0.5 & echo $$',
		'read line; echo "got $line"; read line',
	]);
	await until(() => events.length === 1, {what: 'the pid'});
	await until(() => !isPidAlive(Number(events[0])), {what: 'the exit'});
	await Bun.sleep(20);
	expect(events).not.toContain('ended');
	kept.write('late');
	await until(() => events.includes('got late'), {what: 'the line'});
});

test('a command that cannot start is tried again', async () => {
	const lines: string[] = [];
	const commands: Array<[string, ...string[]]> = [
		['/nonexistent/command'],
		['sh', '-c', 'echo up; read line'],
	];
	keep([], {
		command: () => commands.shift()!,
		onLine: line => lines.push(line),
	});
	await until(() => lines.length > 0, {what: 'the second command'});
	expect(lines).toEqual(['up']);
});

test('a child stopped while it waits to start again stays down', async () => {
	const {kept, events, starts} = keep(['echo up'], {
		restart: {initialMs: 200, maxMs: 200, resetAfterMs: 60_000},
	});
	await until(() => events.includes('ended'), {what: 'the end'});
	kept.stop();
	await Bun.sleep(400);
	expect(starts).toHaveLength(1);
});

test('a child that keeps ending waits longer each time', async () => {
	const startedAt: number[] = [];
	keep([], {
		command() {
			startedAt.push(performance.now());
			return ['true'];
		},
		restart: {initialMs: 40, maxMs: 160, resetAfterMs: 60_000},
	});
	await until(() => startedAt.length === 4, {what: 'the starts'});
	const gaps = startedAt.slice(1).map((at, index) => at - startedAt[index]!);
	expect(gaps.map((gap, index) => gap >= [40, 80, 160][index]! - 1)).toEqual([
		true,
		true,
		true,
	]);
});

test('stopping by closing stdin lets the child finish, and it is not started again', async () => {
	const file = path.join(tempDir('kept-child-'), 'finished');
	const {kept, events, starts} = keep(
		[`echo up; cat > /dev/null; sleep 0.1; echo done > ${file}; echo late`],
		{stopBy: 'close-stdin'},
	);
	await until(() => events.length === 1, {what: 'the child'});
	kept.stop();
	await until(() => fs.existsSync(file), {what: 'the child to finish'});
	await Bun.sleep(100);
	expect(events).toEqual(['up']);
	expect(starts).toHaveLength(1);
});

test('stopping by killing ends a child that ignores its stdin', async () => {
	const {kept, events} = keep(['echo $$; exec sleep 30']);
	await until(() => events.length === 1, {what: 'the pid'});
	const pid = Number(events[0]);
	teardown(async () => stopPids([pid], 0));
	kept.stop();
	await until(() => !isPidAlive(pid), {what: 'the child to end'});
	expect(events).toEqual([String(pid)]);
});

test.each([
	['a child that runs on', 'echo $$; exec sleep 30'],
	['output held open after the child exits', 'sleep 30 & echo $!'],
])('once stopped, %s does not hold its owner up', async (_, script) => {
	const dir = tempDir('kept-child-');
	const owner = path.join(dir, 'owner.ts');
	fs.writeFileSync(
		owner,
		`import {keepChild} from ${JSON.stringify(path.join(import.meta.dir, 'kept-child.ts'))};
const kept = keepChild({
	name: 'Test',
	log: {warn() {}},
	command: () => ['sh', '-c', ${JSON.stringify(script)}],
	onLine(line) {
		console.log(line);
		setTimeout(() => kept.stop(), 100);
	},
	stopBy: 'close-stdin',
});`,
	);
	const running = Bun.spawn([process.execPath, owner], {
		env: {...process.env, HOME: dir},
		stdout: 'pipe',
	});
	teardown(() => {
		running.kill();
	});
	const pid = Number(await new Response(running.stdout).text());
	teardown(async () => stopPids([pid], 0));
	await running.exited;
	expect(isPidAlive(pid)).toBe(true);
});

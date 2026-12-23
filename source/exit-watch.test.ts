import {expect, test} from 'bun:test';
import {ExitWatch} from './exit-watch.ts';

const SHELL = 100;
const AGENT = 200;

/** A watch on a pane whose foreground and clock the test moves by hand. */
function watchedPane() {
	const due: Array<() => void> = [];
	const pane = {
		front: AGENT,
		program: 'zsh',
		checks: 0,
		exits: 0,
		/** Lets the time after some output pass, and the check it leads to finish. */
		async settle() {
			for (const run of due.splice(0)) run();
			await Bun.sleep(0);
		},
		due,
	};
	const watch = new ExitWatch({
		pid: () => SHELL,
		onExit() {
			pane.exits++;
			watch.event('prompt');
		},
		timers: {
			after(_ms, run) {
				due.push(run);
				return () => {
					due.splice(due.indexOf(run), 1);
				};
			},
		},
		async front() {
			pane.checks++;
			return {group: pane.front, program: pane.program};
		},
	});
	return {pane, watch};
}

test('each agent started again by hand is seen to end once the shell is in front', async () => {
	const {pane, watch} = watchedPane();
	watch.event('prompt');
	for (const exits of [1, 2]) {
		pane.front = AGENT;
		watch.event('report');
		watch.output();
		await pane.settle();
		expect(watch.atShell).toBe(false);
		expect(pane.exits).toBe(exits - 1);

		pane.front = SHELL;
		watch.output();
		await pane.settle();
		expect(watch.atShell).toBe(true);
		expect(pane.exits).toBe(exits);
	}
});

test('before the launch wrapper marks its agent done, a shell in front is no exit', async () => {
	const {pane, watch} = watchedPane();
	pane.front = SHELL;
	watch.event('report');
	watch.output();
	await pane.settle();
	expect(watch.atShell).toBe(false);
	expect(pane.checks).toBe(0);
});

test('an agent that prints all the time is checked once per wait', async () => {
	const {pane, watch} = watchedPane();
	watch.event('prompt');
	watch.event('report');
	for (let i = 0; i < 50; i++) watch.output();
	const checked = pane.checks;
	expect(pane.due).toHaveLength(1);
	await pane.settle();
	expect(pane.checks).toBe(checked + 1);
});

test('an agent that ends right after its first report is seen to end', async () => {
	const {pane, watch} = watchedPane();
	watch.event('prompt');
	watch.event('report');
	pane.front = SHELL;
	watch.output();
	await pane.settle();
	expect(watch.atShell).toBe(true);
});

test('in a shell without job control, always in front, a running agent never reads as ended', async () => {
	const {pane, watch} = watchedPane();
	pane.front = SHELL;
	watch.event('prompt');
	watch.event('report');
	watch.output();
	await pane.settle();
	expect(watch.atShell).toBe(false);
});

test('a watch that stopped reports no exit, not even from a check under way', async () => {
	const {pane, watch} = watchedPane();
	watch.event('prompt');
	watch.event('report');
	pane.front = SHELL;
	watch.output();
	for (const run of pane.due.splice(0)) run();
	watch.stop();
	watch.output();
	await pane.settle();
	expect(pane.exits).toBe(0);
});

test('an agent that replaced the shell with exec never reads as ended', async () => {
	const {pane, watch} = watchedPane();
	watch.event('prompt');
	watch.event('report');
	watch.output();
	await pane.settle();
	pane.front = SHELL;
	watch.output();
	await pane.settle();
	expect(watch.atShell).toBe(true);

	pane.program = 'codex';
	watch.event('report');
	watch.output();
	await pane.settle();
	expect(watch.atShell).toBe(false);
});

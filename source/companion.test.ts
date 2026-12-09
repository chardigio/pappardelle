// The verbs' rules over the tmux runtime's companion panes, against a tmux
// stand-in.
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {char, ctrl, named} from './agent-keys.ts';
import type {CompanionPanes, SplitSpec, StoredSplits} from './backend-port.ts';
import {
	closeCompanionPane,
	CompanionError,
	formatPaneList,
	listCompanion,
	readCompanionPane,
	resizeCompanionPane,
	runInCompanion,
	seedCompanionSplits,
	sendCompanionKeys,
} from './companion.ts';
import type {OuterTmuxRunner} from './tmux.ts';
import {tmuxCompanionPanes} from './tmux-companion-panes.ts';
import {
	testState,
	testTmuxState,
	type TestState,
} from '../test/helpers/state.ts';

// tmux.ts names a space's sessions from the stores, as idow names them when
// it opens a space.
const stateTeardowns: Array<() => unknown> = [];
let derived: TestState;
beforeAll(async () => {
	derived = await testTmuxState({
		cleanup: fn => stateTeardowns.push(fn),
		repo: 'repo',
		spaces: ['STA-1'],
	});
});
afterAll(async () => {
	for (const step of stateTeardowns.reverse()) await step();
});

type Pane = {
	id: string;
	name?: string;
};

type Split = {
	name: string;
	split: string;
	order: number;
	size?: string;
	paneId: string;
	command?: string;
};

const MAIN = 'companion-repo-STA-1';
const SPACE = {repo: 'repo', key: 'STA-1'};

// A tmux stand-in holding a companion session's panes and its split
// sessions. It answers what the verbs ask, applies the writes, and records
// every call.
function fakeTmux(
	panes: Pane[],
	options: {sessions?: string[]; splits?: Split[]; seeded?: boolean} = {},
) {
	const calls: string[][] = [];
	const splits = options.splits ?? [];
	const sessions = options.sessions ?? [MAIN];
	let next = 10;
	const sessionOf = (target: string) => target.replace(/^=|:$/g, '');
	const runner: OuterTmuxRunner = args => {
		calls.push([...args]);
		switch (args[0] ?? '') {
			case 'list-sessions': {
				return {
					status: 0,
					stdout: [
						...sessions.map(session =>
							[
								session,
								'',
								'',
								'',
								'%0',
								'zsh',
								'80',
								'24',
								'1',
								session === MAIN && options.seeded ? '1' : '',
								'zsh',
							].join('\t'),
						),
						...splits.map(split =>
							[
								`${MAIN}~${split.name}`,
								split.split,
								split.size ?? '',
								String(split.order),
								split.paneId,
								split.command ?? 'zsh',
								'60',
								'20',
								'1',
								'',
								'zsh',
							].join('\t'),
						),
					].join('\n'),
				};
			}

			case 'list-panes': {
				return {
					status: 0,
					stdout: panes
						.map(p =>
							[p.id, p.name ?? '', 'zsh', '80', '24', '1', '', 'zsh'].join(
								'\t',
							),
						)
						.join('\n'),
				};
			}

			case 'display-message': {
				return {status: 0, stdout: '/work/tree\n'};
			}

			case 'capture-pane': {
				// tmux returns the history lines plus the whole visible screen.
				return {
					status: 0,
					stdout:
						Array.from({length: 30}, (_, i) => `line ${i + 1}`).join('\n') +
						'\n\n\n',
				};
			}

			case 'new-session': {
				const name = args[args.indexOf('-s') + 1]!;
				const option = (key: string) => {
					const index = args.indexOf(key);
					return index === -1 ? undefined : args[index + 1];
				};

				splits.push({
					name: name.slice(MAIN.length + 1),
					split: option('@pappa_split')!,
					order: Number(option('@pappa_order')),
					size: option('@pappa_size'),
					paneId: `%${next++}`,
				});
				return {status: 0, stdout: ''};
			}

			case 'set-option': {
				const pane = panes.find(p => p.id === args[3]);
				if (pane && args[4] === '@pappa_pane') pane.name = args[5];
				const split = splits.find(
					each => `${MAIN}~${each.name}` === sessionOf(args[2] ?? ''),
				);
				if (split && args[3] === '@pappa_size') split.size = args[4];
				return {status: 0, stdout: ''};
			}

			case 'kill-session': {
				const index = splits.findIndex(
					each => `${MAIN}~${each.name}` === sessionOf(args[2] ?? ''),
				);
				if (index !== -1) splits.splice(index, 1);
				return {status: 0, stdout: ''};
			}

			default: {
				return {status: 0, stdout: ''};
			}
		}
	};

	const companionPanes: CompanionPanes = tmuxCompanionPanes({
		identities: derived.daos.spaceIdentities,
		run: runner,
	});
	return {runner, calls, panes, splits, companionPanes};
}

test('an untagged session names its lowest pane main', async () => {
	const tmux = fakeTmux([{id: '%7'}, {id: '%3'}]);
	await listCompanion(tmux.companionPanes, SPACE);
	expect(tmux.calls.find(c => c[0] === 'set-option')).toStrictEqual([
		'set-option',
		'-p',
		'-t',
		'%3',
		'@pappa_pane',
		'main',
	]);
	expect(tmux.panes.find(p => p.id === '%3')?.name).toBe('main');
});

test('a session that already has main is not retagged', async () => {
	const tmux = fakeTmux([{id: '%3'}, {id: '%7', name: 'main'}]);
	await listCompanion(tmux.companionPanes, SPACE);
	expect(tmux.calls.some(c => c[0] === 'set-option')).toBe(false);
});

test('run on a missing pane starts a split session in the companion directory', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	const before = Date.now();
	const result = await runInCompanion(tmux.companionPanes, SPACE, {
		pane: 'app',
		split: 'right',
		size: '30%',
		command: 'npm run dev',
	});
	expect(result).toStrictEqual({kind: 'created'});
	const create = tmux.calls.find(c => c[0] === 'new-session')!;
	expect(create.slice(0, 6)).toStrictEqual([
		'new-session',
		'-d',
		'-s',
		'companion-repo-STA-1~app',
		'-c',
		'/work/tree',
	]);
	expect(create.includes('npm run dev')).toBe(true);
	expect(tmux.splits[0]).toMatchObject({
		name: 'app',
		split: 'right',
		size: '30%',
	});
	expect(tmux.splits[0]!.order >= before).toBe(true);
});

test('a split made after one with a later order still comes after it', async () => {
	const later = Date.now() + 60_000;
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		splits: [{name: 'logs', split: 'down', order: later, paneId: '%4'}],
	});
	await runInCompanion(tmux.companionPanes, SPACE, {
		pane: 'app',
		split: 'down',
		command: 'make',
	});
	expect(tmux.splits.find(split => split.name === 'app')!.order).toBe(
		later + 1,
	);
});

test('a restart tmux never answered is unavailable, not a failed command', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	const panes = tmuxCompanionPanes({
		identities: derived.daos.spaceIdentities,
		// A tmux stopped at its timeout exits with no status.
		run: async args =>
			args.includes('respawn-pane')
				? {
						status: null,
						noStatus: {
							kind: 'timed-out',
							timeoutMs: 5000,
							stdout: '',
							stderr: '',
						},
					}
				: tmux.runner(args),
	});
	expect(
		await panes.run(SPACE, 'main', {
			command: 'make',
			split: 'right',
			origin: 'request',
		}),
	).toStrictEqual({
		kind: 'unavailable',
		reason: 'tmux timed out after 5 s',
	});
});

test('a listing tmux never answered is unavailable, not a space without a companion', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	const panes = tmuxCompanionPanes({
		identities: derived.daos.spaceIdentities,
		run: async args =>
			args.includes('list-sessions')
				? {
						status: null,
						noStatus: {
							kind: 'timed-out',
							timeoutMs: 5000,
							stdout: '',
							stderr: '',
						},
					}
				: tmux.runner(args),
	});
	expect(await panes.list(SPACE)).toStrictEqual({
		kind: 'unavailable',
		reason: 'tmux timed out after 5 s',
	});
});

test('run on an existing split respawns it in place and keeps the new size', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		splits: [{name: 'app', split: 'down', order: 1, paneId: '%4'}],
	});
	const result = await runInCompanion(tmux.companionPanes, SPACE, {
		pane: 'app',
		split: 'right',
		size: 12,
		command: 'make',
	});
	expect(result).toStrictEqual({kind: 'restarted', replaced: false});
	expect(tmux.calls.some(c => c[0] === 'new-session')).toBe(false);
	// The old monitor's pipe closes before the respawn, and the new program
	// gets a monitor of its own: respawn-pane keeps a pipe open.
	const call = tmux.calls.find(c => c.includes('respawn-pane'))!;
	expect(call.slice(0, 4)).toStrictEqual(['pipe-pane', '-t', '%4', ';']);
	const respawn = call.indexOf('respawn-pane');
	expect(call.slice(respawn, respawn + 6)).toStrictEqual([
		'respawn-pane',
		'-k',
		'-t',
		'%4',
		'-c',
		'#{session_path}',
	]);
	expect(
		call.slice(
			call.lastIndexOf('pipe-pane'),
			call.lastIndexOf('pipe-pane') + 4,
		),
	).toStrictEqual(['pipe-pane', '-o', '-t', '%4']);
	expect(tmux.splits[0]).toMatchObject({split: 'down', size: '12'});
});

test('main has no size of its own: run --size and resize are refused before tmux', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	for (const call of [
		async () =>
			runInCompanion(tmux.companionPanes, SPACE, {
				pane: 'main',
				split: 'down',
				size: 10,
				command: 'x',
			}),
		async () =>
			resizeCompanionPane(tmux.companionPanes, SPACE, {pane: 'main', size: 10}),
	]) {
		const error = await rejectionOf(call(), CompanionError);
		expect(error.message).toMatch(/companion width/);
	}

	expect(tmux.calls.length).toBe(0);
});

test('resize keeps the size on the split for the TUI to apply', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		splits: [{name: 'log', split: 'right', order: 1, paneId: '%2'}],
	});
	await resizeCompanionPane(tmux.companionPanes, SPACE, {
		pane: 'log',
		size: '40%',
	});
	expect(tmux.splits[0]!.size).toBe('40%');
	expect(tmux.calls.some(c => c[0] === 'resize-pane')).toBe(false);
});

test('close refuses main without touching tmux', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	await rejectionOf(
		closeCompanionPane(tmux.companionPanes, SPACE, 'main'),
		CompanionError,
	);
	expect(tmux.calls.length).toBe(0);
});

test('close ends the split session', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		splits: [{name: 'log', split: 'down', order: 1, paneId: '%2'}],
	});
	await closeCompanionPane(tmux.companionPanes, SPACE, 'log');
	expect(tmux.calls.at(-1)).toStrictEqual([
		'kill-session',
		'-t',
		'=companion-repo-STA-1~log:',
	]);
	expect(tmux.splits).toStrictEqual([]);
});

test('a pane that is not there is named with the panes that are', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		splits: [{name: 'log', split: 'down', order: 1, paneId: '%2'}],
	});
	for (const call of [
		async () => closeCompanionPane(tmux.companionPanes, SPACE, 'tests'),
		async () =>
			readCompanionPane(tmux.companionPanes, SPACE, {pane: 'tests', lines: 5}),
		async () =>
			sendCompanionKeys(tmux.companionPanes, SPACE, {
				pane: 'tests',
				keys: [named('Enter')],
				enter: true,
			}),
	]) {
		const error = await rejectionOf(call(), CompanionError);
		expect(error.message).toBe(
			'No companion pane named tests (panes: main, log)',
		);
	}
});

test('list shows main, then the splits in the order they were made', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		splits: [
			{name: 'logs', split: 'right', order: 20, paneId: '%3'},
			{name: 'tests', split: 'down', order: 10, size: '30%', paneId: '%2'},
		],
	});
	const panes = await listCompanion(tmux.companionPanes, SPACE);
	expect(panes.map(p => [p.name, p.split, p.size, p.shown])).toStrictEqual([
		['main', null, null, true],
		['tests', 'down', '30%', true],
		['logs', 'right', null, true],
	]);
});

test('keys types text literally then presses Enter, with no C-u', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	await sendCompanionKeys(tmux.companionPanes, SPACE, {
		pane: 'main',
		text: '-x',
		keys: [],
		enter: true,
	});
	expect(tmux.calls.filter(c => c[0] === 'send-keys')).toStrictEqual([
		['send-keys', '-t', '%1', '-l', '--', '-x'],
		['send-keys', '-t', '%1', 'Enter'],
	]);
});

test('keys --keys presses key names in order, without -l or Enter', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	await sendCompanionKeys(tmux.companionPanes, SPACE, {
		pane: 'main',
		keys: [char('q'), named('Escape'), ctrl('c')],
		enter: true,
	});
	expect(tmux.calls.filter(c => c[0] === 'send-keys')).toStrictEqual([
		['send-keys', '-t', '%1', 'q'],
		['send-keys', '-t', '%1', 'Escape'],
		['send-keys', '-t', '%1', 'C-c'],
	]);
});

test('a space without a companion running says so, naming no session', async () => {
	const tmux = fakeTmux([], {sessions: ['agent-repo-STA-1']});
	const error = await rejectionOf(
		listCompanion(tmux.companionPanes, SPACE),
		CompanionError,
	);
	expect(error.message).toBe(
		'No companion running for STA-1. Select the space in Pappardelle to start it.',
	);
});

test('no verb targets the agent session', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}], {
		sessions: ['agent-repo-STA-1', MAIN],
		splits: [{name: 'app', split: 'down', order: 1, paneId: '%2'}],
	});
	const panes = tmux.companionPanes;
	await listCompanion(panes, SPACE);
	await runInCompanion(panes, SPACE, {
		pane: 'app',
		split: 'down',
		command: 'x',
	});
	await runInCompanion(panes, SPACE, {
		pane: 'new',
		split: 'down',
		command: 'x',
	});
	await sendCompanionKeys(panes, SPACE, {
		pane: 'app',
		keys: [char('q')],
		enter: true,
	});
	await closeCompanionPane(panes, SPACE, 'app');
	// One call can chain tmux commands with `;`, and set-option's -s isn't a session.
	const commands: string[][] = [];
	for (const call of tmux.calls) {
		commands.push([]);
		for (const arg of call) {
			if (arg === ';') commands.push([]);
			else commands.at(-1)!.push(arg);
		}
	}

	const targets = commands.flatMap(c =>
		c.filter(
			(_, i) =>
				c[i - 1] === '-t' || (c[0] === 'new-session' && c[i - 1] === '-s'),
		),
	);
	expect(targets.length > 0).toBe(true);
	expect(targets.some(target => target.includes('agent-'))).toBe(false);
	expect(
		targets
			.filter(target => !target.startsWith('%'))
			.every(target => target.replace(/^=|:$/g, '').startsWith(MAIN)),
	).toBe(true);
});

test('read returns only the last N lines of what tmux captured', async () => {
	const tmux = fakeTmux([{id: '%1', name: 'main'}]);
	expect(
		await readCompanionPane(tmux.companionPanes, SPACE, {
			pane: 'main',
			lines: 3,
		}),
	).toBe('line 28\nline 29\nline 30');
});

test('the companion verbs target the companion session stored for the space', async () => {
	const stored = await testState({repo: 'repo'});
	await stored.daos.spaceIdentities.record({
		repo: 'repo',
		key: 'STA-1',
		worktreePath: '/work/tree',
		tmux: {
			socket: 'pappardelle_inner',
			agentSession: 'hand-named-agent',
			companionSession: 'hand-named-companion',
		},
	});
	const runner: OuterTmuxRunner = args => ({
		status: 0,
		stdout:
			args[0] === 'list-sessions'
				? 'companion-repo-STA-1\t\t\t\t%1\nhand-named-companion\t\t\t\t%2\n'
				: args[0] === 'list-panes' && args[3] === '=hand-named-companion:'
					? '%2\tmain\tzsh\t80\t24\t0\tzsh\n'
					: '',
	});
	const panes = tmuxCompanionPanes({
		identities: stored.daos.spaceIdentities,
		run: runner,
	});
	const listed = await listCompanion(panes, SPACE);
	expect(listed.map(pane => [pane.name, pane.shown])).toStrictEqual([
		['main', false],
	]);
});

test('the pane list says when the runtime cannot tell whether a pane is shown', () => {
	const pane = {
		split: null,
		size: null,
		order: 0,
		command: 'zsh',
		startCommand: 'zsh',
		cols: 80,
		rows: 24,
	};
	expect(
		formatPaneList([
			{...pane, name: 'main', shown: null},
			{...pane, name: 'logs', split: 'down', size: '30%', shown: true},
			{...pane, name: 'tests', split: 'right', shown: false},
		]),
	).toBe(
		[
			'main  zsh  80x24  shown unknown',
			'logs  zsh  80x24  down 30%  shown',
			'tests  zsh  80x24  right',
		].join('\n'),
	);
});

/** A companion with only main, whose runtime answers `list`, `markSeeded` and `storedSplits` as given. */
function seedingPanes({
	listed,
	marked,
	stored = {kind: 'unsupported'},
}: {
	listed: Awaited<ReturnType<CompanionPanes['list']>>;
	marked?: Awaited<ReturnType<CompanionPanes['markSeeded']>>;
	stored?: StoredSplits;
}) {
	const ran: string[] = [];
	const specs: SplitSpec[] = [];
	let markings = 0;
	const panes: Pick<
		CompanionPanes,
		'list' | 'run' | 'markSeeded' | 'storedSplits'
	> = {
		list: async () => listed,
		async run(_space, pane, spec) {
			ran.push(pane);
			specs.push(spec);
			return {kind: 'created'};
		},
		async markSeeded() {
			markings++;
			return marked ?? {kind: 'done'};
		},
		storedSplits: async () => stored,
	};
	return {panes, ran, specs, markings: () => markings};
}

const onlyMain = {
	kind: 'panes',
	seeded: false,
	panes: [
		{
			name: 'main',
			command: 'zsh',
			startCommand: 'zsh',
			split: null,
			size: null,
			order: 0,
			cols: 80,
			rows: 24,
			shown: null,
		},
	],
} as const;
const configured = async () => [
	{name: 'logs', command: 'cat', split: 'down' as const},
];

test('splits are not seeded from a runtime that cannot be asked, and the caller hears why', async () => {
	const {panes, ran} = seedingPanes({
		listed: {kind: 'unavailable', reason: 'the core stopped answering'},
	});
	expect(await seedCompanionSplits(panes, SPACE, configured)).toStrictEqual({
		kind: 'unavailable',
		reason: 'the core stopped answering',
	});
	expect(ran).toStrictEqual([]);
});

test('a companion whose seeding could not be recorded is seeded again next time, and says so', async () => {
	const {panes, ran} = seedingPanes({
		listed: onlyMain,
		marked: {kind: 'failed', reason: 'the label did not stick'},
	});
	expect(await seedCompanionSplits(panes, SPACE, configured)).toStrictEqual({
		kind: 'incomplete',
		started: true,
		reason: 'the label did not stick',
	});
	expect(ran).toStrictEqual(['logs']);
});

test('a companion seeded in full is marked, and one already seeded starts nothing', async () => {
	const fresh = seedingPanes({listed: onlyMain});
	expect(
		await seedCompanionSplits(fresh.panes, SPACE, configured),
	).toStrictEqual({kind: 'seeded', started: true});
	expect(fresh.markings()).toBe(1);

	const seeded = seedingPanes({listed: {...onlyMain, seeded: true}});
	expect(
		await seedCompanionSplits(seeded.panes, SPACE, configured),
	).toStrictEqual({kind: 'not-due'});
	expect(seeded.ran).toStrictEqual([]);
});

test('the splits a restart left start after the configured ones, which keep their place', async () => {
	const {panes, ran, specs} = seedingPanes({
		listed: onlyMain,
		stored: {
			kind: 'splits',
			splits: [
				{name: 'logs', command: 'tail -f log', split: 'right', size: 30},
				{name: 'vim', command: 'vim', split: 'right', size: 40},
				{name: 'top', command: 'top', split: 'down', size: null},
			],
		},
	});
	expect(await seedCompanionSplits(panes, SPACE, configured)).toStrictEqual({
		kind: 'seeded',
		started: true,
	});
	expect(ran).toStrictEqual(['logs', 'vim', 'top']);
	expect(specs).toStrictEqual([
		{command: 'cat', split: 'down', origin: 'config'},
		{command: 'vim', split: 'right', size: 40, origin: 'stored'},
		{command: 'top', split: 'down', origin: 'stored'},
	]);
});

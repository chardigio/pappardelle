import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {testState} from '../test/helpers/state.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {
	callerHarness,
	callerKey,
	claimWake,
	createMcpServer,
	findHouseRules,
	wakeOnFirstChild,
	workspaceInstructions,
	type CliResult,
	type InstructionOptions,
	type RunCli,
	type WorkspaceAwareness,
} from './mcp-server.ts';
import type {PappardelleConfig} from './config.ts';
import type {SpaceParent} from './space-parents.ts';
import type {SpaceRole} from './space-role.ts';
import {encodeCursor} from './space-watch.ts';
import {parseWatchAck, wakeNote} from './supervisor-wake.ts';
import type {CliCall} from './mcp-tools.ts';
import {wakeLockPath} from './tui-marker.ts';

/** The main checkout's session in sous-chef mode. */
const MAIN_SOUS_CHEF = {sousChef: true, role: 'sous-chef'} as const;

async function connect(
	options: {
		awareness?: WorkspaceAwareness;
		space?: string;
		sender?: string;
		sousChef?: boolean;
		role?: SpaceRole;
		runCli?: RunCli;
		onWatchResult?: (stdout: string) => void;
	} = {},
) {
	const calls: CliCall[] = [];
	const result: CliResult = {code: 0, stdout: 'out\n', stderr: ''};
	const server = createMcpServer({
		awareness: options.awareness ?? {kind: 'on'},
		space: 'space' in options ? options.space : 'STA-1',
		...(options.sender !== undefined ? {sender: options.sender} : {}),
		...(options.sousChef !== undefined ? {sousChef: options.sousChef} : {}),
		...(options.role !== undefined ? {role: options.role} : {}),
		repoName: 'repo',
		...(options.onWatchResult ? {onWatchResult: options.onWatchResult} : {}),
		runCli:
			options.runCli ??
			(async call => {
				calls.push(call);
				return result;
			}),
	});
	const client = new Client({name: 'test', version: '1'});
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	return {client, calls, result};
}

type TextResult = {
	isError?: boolean;
	content: Array<{type: string; text: string}>;
};

const text = (result: unknown) => (result as TextResult).content[0]!.text;

test('a tool call runs its CLI call and returns the output', async () => {
	const {client, calls} = await connect();
	const result = await client.callTool({
		name: 'space_send',
		arguments: {key: 'STA-2', text: "it's"},
	});
	expect(calls).toStrictEqual([{args: ['send', 'STA-2'], stdin: "it's"}]);
	expect(text(result)).toBe('out');
	expect(result.isError).toBeFalsy();
});

test('space_message sends as the calling space, main included, and a session in no space cannot send', async () => {
	const worker = await connect();
	await worker.client.callTool({
		name: 'space_message',
		arguments: {key: 'main', text: 'done'},
	});
	expect(worker.calls).toStrictEqual([
		{args: ['message', 'main', '--from', 'STA-1'], stdin: 'done'},
	]);

	const main = await connect({
		space: undefined,
		sender: 'main',
		...MAIN_SOUS_CHEF,
	});
	await main.client.callTool({
		name: 'space_message',
		arguments: {key: 'STA-2', text: 'status?'},
	});
	expect(main.calls).toStrictEqual([
		{args: ['message', 'STA-2', '--from', 'main'], stdin: 'status?'},
	]);

	const stray = await connect({space: undefined, sousChef: true});
	const result = await stray.client.callTool({
		name: 'space_message',
		arguments: {key: 'STA-2', text: 'status?'},
	});
	expect(result.isError).toBe(true);
	expect(stray.calls).toStrictEqual([]);
});

test('a Claude caller is told SendMessage for Claude spaces and space_message for the rest; others never hear of SendMessage', () => {
	const claude = workspaceInstructions('STA-1', 'repo', {
		sousChef: true,
		mainTakesSendMessage: true,
		caller: 'claude',
	});
	expect(claude).toMatch(/SendMessage with the key as `to` for a Claude space/);
	expect(claude).toMatch(/`space_message` with the key otherwise/);
	expect(claude).toMatch(/Update `repo-sous-chef` with SendMessage when/);
	for (const caller of ['claude', 'other'] as const) {
		const told = workspaceInstructions('STA-1', 'repo', {
			sousChef: true,
			mainTakesSendMessage: caller === 'claude',
			caller,
		});
		expect(told).toMatch(/Other agents message you as `\[from @<key>\]`/);
		expect(told).toMatch(/when blocked, done, opening a PR or changing plan/);
	}

	for (const mainTakesSendMessage of [true, false]) {
		const other = workspaceInstructions('STA-1', 'repo', {
			sousChef: true,
			mainTakesSendMessage,
			caller: 'other',
		});
		expect(other).toMatch(/Message them too with `space_message` and the key/);
		expect(other).toMatch(/Update `sous-chef` with `space_message` when/);
		expect(other).not.toMatch(/SendMessage/);
	}

	expect(
		workspaceInstructions('STA-1', 'repo', {mainTakesSendMessage: true}),
	).toMatch(/`repo-main` for `@main`/);
	expect(workspaceInstructions('STA-1', 'repo')).not.toMatch(/repo-main/);
	expect(
		workspaceInstructions(undefined, 'repo', {mainTakesSendMessage: true}),
	).not.toMatch(/repo-main/);

	const noSousChef = workspaceInstructions('STA-1', 'repo', {caller: 'other'});
	expect(noSousChef).not.toMatch(/`main`/);

	const coordinator = workspaceInstructions(undefined, 'repo', {
		...MAIN_SOUS_CHEF,
		caller: 'other',
	});
	expect(coordinator).not.toMatch(/SendMessage/);
	expect(coordinator).toMatch(/space_message/);
	expect(coordinator).not.toMatch(/reach it with/);
});

test('callerHarness reads the profile the calling space runs, and a session in no space is Claude', async () => {
	const state = await testState();
	await state.daos.spaceState.write('STA-1', {
		agentProfile: {name: 'claude', isClaude: true},
	});
	await state.daos.spaceState.write('STA-2', {
		agentProfile: {name: 'agy', isClaude: false},
	});
	await state.daos.spaceState.write('STA-3', {
		agentProfile: {name: 'codex', isClaude: false},
	});
	const config = {
		version: 1,
		agent_profile: 'claude',
		agent_profiles: {
			claude: {command: 'claude'},
			agy: {command: 'env FOO=1 agy'},
			codex: {command: 'codex'},
		},
	} as unknown as PappardelleConfig;
	const harness = (caller: Parameters<typeof callerHarness>[0]['caller']) =>
		callerHarness({caller, config, spaceState: state.daos.spaceState});

	expect(harness({kind: 'env', key: 'STA-1'})).toBe('claude');
	expect(harness({kind: 'env', key: 'STA-2'})).toBe('other');
	expect(harness({kind: 'env', key: 'STA-3'})).toBe('other');
	expect(harness({kind: 'none'})).toBe('claude');
});

test('a sous-chef outside Claude Code without wake-ups is told to check at the start of each turn, not to keep a background watch', () => {
	const main = workspaceInstructions(undefined, 'repo', {
		...MAIN_SOUS_CHEF,
		caller: 'other',
	});
	expect(main).toContain('start each turn by calling `space_watch`');
	expect(main).not.toContain('running in the background');
});

test('a command with no output still answers', async () => {
	const {client, result} = await connect();
	result.stdout = '';
	expect(
		text(
			await client.callTool({name: 'space_highlight', arguments: {key: 'A'}}),
		),
	).toBe('Done');
});

test('a read-only tool with no output answers (no output) rather than Done', async () => {
	const {client, result} = await connect();
	for (const stdout of ['', '   \n\t\n']) {
		result.stdout = stdout;
		const response = await client.callTool({
			name: 'space_get',
			arguments: {space: 'STA-1', field: 'prNumber'},
		});
		expect(response.isError).toBeFalsy();
		expect(text(response)).toBe('(no output)');
	}
});

test('a failed command is a tool error carrying its output and exit code', async () => {
	const {client, result} = await connect();
	result.code = 3;
	result.stdout = 'Workspace STA-2 is ready!\n';
	result.stderr = 'STA-2 is open, but its agent was not confirmed to start\n';
	const response = await client.callTool({
		name: 'space_open',
		arguments: {input: 'STA-2', wait: true},
	});
	expect(response.isError).toBe(true);
	expect(
		(response as TextResult).content.map(block => block.text),
	).toStrictEqual([
		'Workspace STA-2 is ready!',
		'STA-2 is open, but its agent was not confirmed to start',
		'exit 3',
	]);
});

test('input that fails the schema never reaches the CLI', async () => {
	const {client, calls} = await connect();
	const response = await client.callTool({
		name: 'space_send',
		arguments: {key: 'STA-2'},
	});
	expect(response.isError).toBe(true);
	expect(calls).toStrictEqual([]);
});

test('cancelling a call aborts the running command', async () => {
	let aborted = false;
	const {client} = await connect({
		runCli: async (_call, signal) =>
			new Promise(resolve => {
				signal.addEventListener('abort', async () => {
					aborted = true;
					resolve({code: null, stdout: '', stderr: 'aborted'});
				});
			}),
	});
	const controller = new AbortController();
	const pending = client.callTool(
		{name: 'tui_restart', arguments: {}},
		undefined,
		{signal: controller.signal},
	);
	await delay(20);
	controller.abort();
	await rejectionOf(pending);
	await delay(20);
	expect(aborted).toBe(true);
});

test('outside a Pappardelle repo the server offers nothing', async () => {
	const {client} = await connect({awareness: {kind: 'off'}});
	expect(client.getServerCapabilities()?.tools).toBe(undefined);
	expect(client.getInstructions()).toBe(undefined);
});

test('an invalid config turns the tools off and the instructions say why', async () => {
	const {client} = await connect({
		awareness: {
			kind: 'invalid-config',
			errors: [
				{
					file: '.pappardelle.local.yml',
					path: ['agent_profiles', 'opus', 'model'],
					message: 'must be a string',
				},
			],
		},
	});
	const {tools} = await client.listTools();
	expect(tools.map(tool => tool.name)).toStrictEqual(['config_check']);
	const instructions = client.getInstructions() ?? '';
	expect(
		instructions.includes(
			'.pappardelle.local.yml is invalid: agent_profiles.opus.model: must be a string',
		),
	).toBe(true);
	expect(instructions.includes('restart this session')).toBe(true);
});

test('inside a repo tools are annotated and instructions are sent', async () => {
	const {client} = await connect();
	const {tools} = await client.listTools();
	const byName = new Map(tools.map(tool => [tool.name, tool]));
	expect(byName.get('spaces_list')?.annotations?.readOnlyHint).toBe(true);
	expect(byName.get('space_close')?.annotations?.destructiveHint).toBe(true);
	expect(byName.get('companion_run')?.annotations?.readOnlyHint).toBe(false);
	expect(client.getInstructions() ?? '').toMatch(/space STA-1 \(repo repo\)/);
});

test('instructions fit before Claude Code truncates them', () => {
	// Measured with Claude Code 2.1.318: text past roughly 3KB gets cut off.
	// Main's session name carries the repo, so measure with real-length names.
	const key = 'draft-machine-x9y8z7.12';
	const repo = 'draft-machine';
	expect(
		workspaceInstructions(key, repo, {mainTakesSendMessage: true}).length <
			3000,
	).toBe(true);
	for (const caller of ['claude', 'other'] as const) {
		expect(
			workspaceInstructions(key, repo, {
				sousChef: true,
				mainTakesSendMessage: true,
				caller,
			}).length < 3000,
		).toBe(true);
	}
	expect(
		workspaceInstructions(undefined, 'repo', {
			...MAIN_SOUS_CHEF,
			houseRulesFile: `/${'long-directory/'.repeat(12)}SOUS-CHEF.md`,
		}).length < 3000,
	).toBe(true);
});

// A key carries its repo's name, and so does main's session name, which a
// space is given once whether sous-chef mode is on or off.
test('a worker, a station chef and a child in a 20-character repo fit too', () => {
	const repo = 'a-repo-named-in-20-c';
	const key = `${repo}-x9y8z7.12`;
	const parent = `${repo}-a1b2c3.34`;
	const longHouseRulesFile = `/${'long-directory/'.repeat(5)}STATION-CHEF.md`;
	expect([repo.length, key.length, parent.length]).toEqual([20, 30, 30]);
	const fits = (options: InstructionOptions) =>
		workspaceInstructions(key, repo, options).length < 3000;
	for (const caller of ['claude', 'other'] as const) {
		for (const mainTakesSendMessage of [true, false]) {
			for (const sousChef of [true, false]) {
				const told = {caller, mainTakesSendMessage, sousChef};
				expect(fits(told)).toBe(true);
				expect(fits({...told, role: 'child', parent})).toBe(true);
				for (const wakes of [true, false])
					for (const houseRulesFile of [undefined, longHouseRulesFile])
						expect(
							fits({...told, role: 'station-chef', wakes, houseRulesFile}),
						).toBe(true);
			}
		}
	}
});

// The messaging rules say which channel reaches the parent, and the child's
// sentence names a key that may be long.
test('a child is told to report to its parent, by no channel of its own, and never to the sous-chef', () => {
	const child = (options: {
		mainTakesSendMessage: boolean;
		caller: 'claude' | 'other';
	}) =>
		workspaceInstructions('STA-2', 'repo', {
			sousChef: true,
			role: 'child',
			parent: 'STA-1',
			...options,
		});

	for (const caller of ['claude', 'other'] as const) {
		const told = child({mainTakesSendMessage: true, caller});
		expect(told).toContain(
			'Update `STA-1` when blocked, done, opening a PR or changing plan.',
		);
		expect(told).not.toContain('sous-chef');
	}
});

test('a station chef is pointed at its skill in place of the report a worker is told to make, and keeps the sous-chef updated over the channel it takes', () => {
	const stationChef = workspaceInstructions('STA-1', 'repo', {
		sousChef: true,
		role: 'station-chef',
		mainTakesSendMessage: true,
	});
	expect(stationChef).toContain(
		'You are a station chef: follow /station-chef. Update `repo-sous-chef` with SendMessage.',
	);
	expect(stationChef).not.toContain('when you are blocked');
	expect(
		workspaceInstructions('STA-1', 'repo', {
			sousChef: true,
			role: 'station-chef',
			caller: 'other',
		}),
	).toContain('Update `sous-chef` with `space_message`.');
});

test('a station chef with sous-chef mode off is not told of the sous-chef', () => {
	for (const caller of ['claude', 'other'] as const) {
		const stationChef = workspaceInstructions('STA-1', 'repo', {
			role: 'station-chef',
			mainTakesSendMessage: true,
			wakes: true,
			caller,
		});
		expect(stationChef).toContain(
			'You are a station chef: follow /station-chef. Pappardelle wakes you',
		);
		expect(stationChef).not.toContain('sous-chef');
	}
});

// The /station-chef skill tells a station chef Pappardelle wakes to run nothing in
// the background.
test('a station chef is told whether Pappardelle wakes it, and one it does not wake to check at the start of each turn', () => {
	const woken = workspaceInstructions('STA-1', 'repo', {
		sousChef: true,
		role: 'station-chef',
		wakes: true,
	});
	expect(woken).toContain('Pappardelle wakes you');
	expect(woken).not.toContain('Start each turn');

	const unwoken = workspaceInstructions('STA-1', 'repo', {
		sousChef: true,
		role: 'station-chef',
	});
	expect(unwoken).toContain('Start each turn with `space_watch`.');
	expect(unwoken).not.toContain('Pappardelle wakes you');
});

test('only a station chef is told about waking: a worker Pappardelle would wake reads as any worker', () => {
	const options = {sousChef: true, mainTakesSendMessage: true};
	expect(
		workspaceInstructions('STA-1', 'repo', {...options, wakes: true}),
	).toBe(workspaceInstructions('STA-1', 'repo', options));
});

test('only a session in a space is told to keep a companion current', () => {
	expect(workspaceInstructions('STA-1', 'repo')).toMatch(/companion_run/);
	expect(workspaceInstructions(undefined, 'repo')).not.toMatch(/companion_run/);
	expect(workspaceInstructions(undefined, 'repo')).toMatch(/isn't in a space/);
});

test('only an opted-in session outside a space is told to coordinate', () => {
	expect(workspaceInstructions(undefined, 'repo')).not.toMatch(
		/Sous-chef mode/,
	);
	expect(workspaceInstructions(undefined, 'repo', MAIN_SOUS_CHEF)).toMatch(
		/Sous-chef mode is on/,
	);
	// A linked worktree that is no space.
	expect(
		workspaceInstructions(undefined, 'repo', {sousChef: true}),
	).not.toMatch(/Sous-chef mode/);
	const inSpace = workspaceInstructions('STA-1', 'repo', {
		sousChef: true,
		mainTakesSendMessage: true,
	});
	expect(inSpace).not.toMatch(/Sous-chef mode/);
	expect(inSpace).toMatch(/Update `repo-sous-chef` with SendMessage when/);
	expect(workspaceInstructions('STA-1', 'repo')).not.toMatch(/sous-chef/);
});

test('a space is told to reach a non-Claude sous-chef with space_message', () => {
	const inSpace = workspaceInstructions('STA-1', 'repo', {sousChef: true});
	expect(inSpace).toMatch(/Update `sous-chef` with `space_message` when/);
	expect(inSpace).not.toMatch(/Update `repo-sous-chef` with SendMessage when/);
});

test('the coordinator is pointed at SOUS-CHEF.md only in sous-chef mode', () => {
	const houseRulesFile = '/repo/SOUS-CHEF.md';
	expect(
		workspaceInstructions(undefined, 'repo', {
			...MAIN_SOUS_CHEF,
			houseRulesFile,
		}),
	).toMatch(/instructions for the sous-chef are in \/repo\/SOUS-CHEF\.md/);
	expect(
		workspaceInstructions(undefined, 'repo', {houseRulesFile}),
	).not.toMatch(/SOUS-CHEF\.md/);
	expect(workspaceInstructions(undefined, 'repo', MAIN_SOUS_CHEF)).not.toMatch(
		/SOUS-CHEF\.md/,
	);
});

test('only a station chef is pointed at STATION-CHEF.md, and only when there is one', () => {
	const houseRulesFile = '/repo/STATION-CHEF.md';
	const told = (role: SpaceRole, options: InstructionOptions = {}) =>
		workspaceInstructions('STA-1', 'repo', {
			sousChef: true,
			role,
			...options,
		});
	expect(told('station-chef', {houseRulesFile})).toContain(
		'follow /station-chef. Read `/repo/STATION-CHEF.md` first: it overrides the skill.',
	);
	expect(told('station-chef')).not.toContain('STATION-CHEF.md');
	expect(told('worker', {houseRulesFile})).not.toContain('STATION-CHEF.md');
	expect(told('child', {parent: 'STA-9', houseRulesFile})).not.toContain(
		'STATION-CHEF.md',
	);
});

test("house rules are the role's own file at the main checkout's root, never the worktree's copy", async () => {
	const mainRoot = tempDir('papp-main-');
	const repoRoot = tempDir('papp-linked-');
	const checkout = {
		kind: 'checkout' as const,
		checkout: {repoName: 'repo', repoRoot, mainRoot},
	};
	fs.writeFileSync(path.join(repoRoot, 'STATION-CHEF.md'), 'a branch copy\n');
	expect(await findHouseRules(checkout, 'station-chef')).toBeUndefined();

	const stationChef = path.join(mainRoot, 'STATION-CHEF.md');
	const sousChef = path.join(mainRoot, 'SOUS-CHEF.md');
	fs.writeFileSync(stationChef, 'ask about the API\n');
	expect(await findHouseRules(checkout, 'sous-chef')).toBeUndefined();
	fs.writeFileSync(sousChef, 'be brief\n');

	expect(await findHouseRules(checkout, 'station-chef')).toBe(stationChef);
	expect(await findHouseRules(checkout, 'sous-chef')).toBe(sousChef);
	for (const role of ['child', 'worker', undefined] as const)
		expect(await findHouseRules(checkout, role)).toBeUndefined();
});

test('a sous-chef that Pappardelle wakes is told to run nothing between turns', () => {
	const woken = workspaceInstructions(undefined, 'repo', {
		...MAIN_SOUS_CHEF,
		wakes: true,
	});
	expect(woken).toMatch(/Between turns run nothing in the background/);
	expect(woken).not.toMatch(/keep a `pappardelle watch` running/);
	expect(workspaceInstructions(undefined, 'repo', MAIN_SOUS_CHEF)).toMatch(
		/keep a `pappardelle watch` running in the background/,
	);
	expect(
		workspaceInstructions(undefined, 'repo', {
			...MAIN_SOUS_CHEF,
			wakes: true,
			houseRulesFile: `/${'long-directory/'.repeat(12)}SOUS-CHEF.md`,
		}).length < 3000,
	).toBe(true);
});

test("only the session's successful space_watch results reach its wake-ups", async () => {
	const seen: string[] = [];
	const {client, result} = await connect({
		space: undefined,
		...MAIN_SOUS_CHEF,
		onWatchResult: stdout => seen.push(stdout),
	});
	result.stdout = '{"result":"changed","changes":[],"cursor":"e30"}\n';
	await client.callTool({name: 'space_watch', arguments: {}});
	await client.callTool({name: 'space_state', arguments: {key: 'STA-2'}});
	result.code = 1;
	await client.callTool({name: 'space_watch', arguments: {}});
	expect(seen).toEqual(['{"result":"changed","changes":[],"cursor":"e30"}\n']);
});

test('a space the session closed reaches its wake-ups as seen, and one it could not close does not', async () => {
	const seen: string[] = [];
	const closed = JSON.stringify({
		result: 'changed',
		changes: [{key: 'STA-2'}],
		cursor: encodeCursor({'STA-2': 'no_session'}),
	});
	let closeCode = 0;
	const {client} = await connect({
		onWatchResult: stdout => seen.push(stdout),
		async runCli({args}) {
			if (args[0] === 'close')
				return {code: closeCode, stdout: 'Ending sessions...', stderr: ''};
			return {
				code: 0,
				stdout: args[0] === 'watch' && args.at(-1) === '@STA-2' ? closed : '',
				stderr: '',
			};
		},
	});
	const close = async () =>
		client.callTool({name: 'space_close', arguments: {key: '@STA-2'}});
	expect(text(await close())).toBe('Ending sessions...');
	expect(seen.map(line => parseWatchAck(line))).toEqual([
		{keys: ['STA-2'], cursor: {'STA-2': 'no_session'}},
	]);

	closeCode = 1;
	expect(await close()).toMatchObject({isError: true});
	expect(seen).toHaveLength(1);
});

test("only the first session in a supervisor's pane wakes it, until it ends", async () => {
	const root = tempDir('papp-wake-lock-');
	const sousChef = await claimWake(root, 'repo', 'main');
	expect(sousChef).not.toBeNull();
	expect(await claimWake(root, 'repo', 'main')).toBeNull();
	expect(await claimWake(root, 'other', 'main')).not.toBeNull();
	expect(await claimWake(root, 'repo', 'STA-1')).not.toBeNull();
	// A sous-chef that died without releasing it hands it over.
	expect(
		await claimWake(root, 'repo', 'main', async () => false),
	).not.toBeNull();
	await sousChef!.release();
});

test('a wake lock naming a pid a reboot gave to another process is taken over', async () => {
	const root = tempDir('papp-wake-lock-');
	fs.mkdirSync(path.join(root, 'repo', 'wake'), {recursive: true});
	fs.writeFileSync(
		wakeLockPath(root, 'repo', 'main'),
		`${process.pid}\nMon Jan  1 00:00:00 2024\n`,
	);

	const sousChef = await claimWake(root, 'repo', 'main');

	expect(sousChef).not.toBeNull();
	await sousChef!.release();
});

test('a partner agent is told who it is and where task work goes, within the limit', () => {
	const partner = {
		name: 'trotbot',
		description: 'iMessage bot for the racing group',
	};
	const text = workspaceInstructions('trotbot', 'repo', {
		sousChef: true,
		mainTakesSendMessage: true,
		partner,
	});
	expect(text).toMatch(
		/^You are trotbot, a partner agent in Pappardelle \(repo repo\): iMessage bot for the racing group\./,
	);
	expect(text).toMatch(/no worktree, issue or PR/);
	expect(text).toMatch(/`space_open` with a description/);
	expect(text).toMatch(
		/With your name as `parent` it is your child space: see \/station-chef\./,
	);
	expect(text).toMatch(/Update `repo-sous-chef` with SendMessage/);
	expect(text).toMatch(/companion_run/);
	expect(text).not.toMatch(/You are in Pappardelle space/);
	expect(workspaceInstructions('trotbot', 'repo', {partner})).not.toMatch(
		/sous-chef/,
	);
	expect(
		workspaceInstructions('trotbot', 'a-long-repository-name', {
			sousChef: true,
			mainTakesSendMessage: true,
			partner: {name: 'a-long-partner-name-here', description: 'x'.repeat(120)},
		}).length,
	).toBeLessThan(3000);
	expect(
		workspaceInstructions('trotbot', 'a-long-repository-name', {
			sousChef: true,
			partner: {name: 'a-long-partner-name-here', description: 'x'.repeat(120)},
			caller: 'other',
		}).length,
	).toBeLessThan(3000);
});

test('the sous-chef is told partners are never opened, closed or nudged', () => {
	expect(workspaceInstructions(undefined, 'repo', MAIN_SOUS_CHEF)).toMatch(
		/partner agents.*never open, close or nudge them/,
	);
});

/** A space's wake loop over the real stores, told of a change by `changed`. */
function spaceWake(
	space: string,
	daos: Awaited<ReturnType<typeof testState>>['daos'],
) {
	const loop = {
		starts: 0,
		stops: 0,
		seen: [] as string[],
		unwatched: 0,
		registryReads: 0,
	};
	let changed = () => {};
	const wake = wakeOnFirstChild({
		space,
		daos: {
			spaceParents: daos.spaceParents,
			registry: Object.assign(
				Object.create(daos.registry) as typeof daos.registry,
				{
					protectedSpaces() {
						loop.registryReads++;
						return daos.registry.protectedSpaces();
					},
				},
			),
		},
		onStateChange(listener) {
			changed = listener;
			return () => loop.unwatched++;
		},
		start() {
			loop.starts++;
			return {
				seen: stdout => loop.seen.push(stdout),
				async stop() {
					loop.stops++;
				},
			};
		},
	});
	return {wake, loop, changed: () => changed()};
}

const link = (key: string, parent: string): SpaceParent => ({
	key,
	parent,
	kind: 'space',
	baseBranch: parent,
});

test("a space's wake loop starts once it has a child of its own, and only once", async () => {
	const {daos} = await testState({spaces: ['EPIC-1', 'SOLO-1']});
	const {wake, loop, changed} = spaceWake('EPIC-1', daos);
	expect(loop.starts).toBe(0);

	await daos.spaceParents.record(link('KID-9', 'SOLO-1'));
	await daos.registry.add('KID-9');
	changed();
	expect(loop.starts).toBe(0);
	// Every space's server hears every commit: one that is nobody's parent
	// stops at the links.
	expect(loop.registryReads).toBe(0);
	// Nothing runs yet for a watch result to reach.
	wake.seen('early');

	await daos.spaceParents.record(link('KID-1', 'EPIC-1'));
	await daos.registry.add('KID-1');
	changed();
	changed();
	expect(loop.starts).toBe(1);

	wake.seen('late');
	expect(loop.seen).toEqual(['late']);
	await wake.stop();
	expect(loop).toMatchObject({stops: 1, unwatched: 1});
});

test('a space that already has a child when its session starts is woken from the start', async () => {
	const {daos} = await testState({spaces: ['EPIC-1', 'KID-1']});
	await daos.spaceParents.record(link('KID-1', 'EPIC-1'));
	expect(spaceWake('EPIC-1', daos).loop.starts).toBe(1);
});

test('a space that never has a child runs no wake loop, and stops watching for one', async () => {
	const {daos} = await testState({spaces: ['SOLO-1']});
	const {wake, loop} = spaceWake('SOLO-1', daos);
	await wake.stop();
	expect(loop).toMatchObject({starts: 0, stops: 0, unwatched: 1});
});

test("the sous-chef is told a child space is its parent's, and how a note marks one", () => {
	const marked = wakeNote([{key: 'KID-1', state: 'idle', parent: 'KEY'}], {});
	expect(marked).toContain('KID-1 idle (child of KEY)');
	const woken = workspaceInstructions(undefined, 'repo', {
		...MAIN_SOUS_CHEF,
		wakes: true,
	});
	expect(woken).toContain('only through its parent');
	expect(woken).toContain('`(child of KEY)`');
	expect(woken).toContain('instead of answering');
	const unwoken = workspaceInstructions(undefined, 'repo', MAIN_SOUS_CHEF);
	expect(unwoken).toContain('only through its parent');
	expect(unwoken).not.toContain('(child of KEY)');
});

const toolNames = async (options: Parameters<typeof connect>[0]) => {
	const {client} = await connect(options);
	const {tools} = await client.listTools();
	return tools.map(tool => tool.name);
};

test('only the sous-chef is offered the partner tools; every agent gets config_check', async () => {
	const sousChef = await toolNames({space: undefined, ...MAIN_SOUS_CHEF});
	expect(sousChef).toContain('partner_add');
	expect(sousChef).toContain('partner_remove');
	for (const options of [
		{space: 'STA-1', sousChef: true},
		{space: 'trotbot', sousChef: true},
		{space: undefined, sousChef: false},
		{space: undefined, sousChef: true},
	]) {
		const names = await toolNames(options);
		expect(names).not.toContain('partner_add');
		expect(names).not.toContain('partner_remove');
		expect(names).toContain('config_check');
	}
});

test('partner_add passes free text as one --flag=value word each', async () => {
	const {client, calls} = await connect({space: undefined, ...MAIN_SOUS_CHEF});
	await client.callTool({
		name: 'partner_add',
		arguments: {
			name: 'bot',
			layer: 'local',
			description: '-x reviews PRs',
			attach: {socket: 'bot', session: 'main', resize: true},
		},
	});
	expect(calls).toStrictEqual([
		{
			args: [
				'partner',
				'add',
				'--layer=local',
				'--description=-x reviews PRs',
				'--attach-socket=bot',
				'--attach-session=main',
				'--attach-resize',
				'--',
				'bot',
			],
		},
	]);
});

test("a session in no space is main's in the main checkout, recorded or not, and nobody's in a linked worktree", async () => {
	const mainRoot = tempDir('papp-main-');
	const linked = tempDir('papp-linked-');
	const checkout = (repoRoot: string) => ({
		kind: 'checkout' as const,
		checkout: {repoName: 'repo', repoRoot, mainRoot},
	});
	expect(await callerKey({kind: 'none'}, checkout(mainRoot))).toBe('main');
	expect(await callerKey({kind: 'none'}, checkout(linked))).toBeUndefined();
	expect(await callerKey({kind: 'env', key: 'STA-1'}, checkout(linked))).toBe(
		'STA-1',
	);
});

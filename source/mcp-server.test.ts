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
	claimSousChefWake,
	createMcpServer,
	workspaceInstructions,
	type CliResult,
	type RunCli,
	type WorkspaceAwareness,
} from './mcp-server.ts';
import type {PappardelleConfig} from './config.ts';
import type {CliCall} from './mcp-tools.ts';
import {sousChefWakeLockPath} from './tui-marker.ts';

async function connect(
	options: {
		awareness?: WorkspaceAwareness;
		space?: string;
		sender?: string;
		sousChef?: boolean;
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
		sousChef: true,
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
	expect(claude).toMatch(/SendMessage to `repo-sous-chef`/);
	for (const caller of ['claude', 'other'] as const) {
		const told = workspaceInstructions('STA-1', 'repo', {
			sousChef: true,
			mainTakesSendMessage: caller === 'claude',
			caller,
		});
		expect(told).toMatch(/Other agents message you as `\[from @<key>\]`/);
		expect(told).toMatch(
			/when you are blocked, finish, open a PR or change plan/,
		);
	}

	for (const mainTakesSendMessage of [true, false]) {
		const other = workspaceInstructions('STA-1', 'repo', {
			sousChef: true,
			mainTakesSendMessage,
			caller: 'other',
		});
		expect(other).toMatch(/Message them too with `space_message` and the key/);
		expect(other).toMatch(/updated with `space_message` to `sous-chef`/);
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
		sousChef: true,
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
		sousChef: true,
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
			errors: ['agent_profiles.opus.model: must be a string'],
		},
	});
	expect(client.getServerCapabilities()?.tools).toBe(undefined);
	const instructions = client.getInstructions() ?? '';
	expect(
		instructions.includes('agent_profiles.opus.model: must be a string'),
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
			sousChef: true,
			sousChefFile: `/${'long-directory/'.repeat(12)}SOUS-CHEF.md`,
		}).length < 3000,
	).toBe(true);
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
	expect(workspaceInstructions(undefined, 'repo', {sousChef: true})).toMatch(
		/Sous-chef mode is on/,
	);
	const inSpace = workspaceInstructions('STA-1', 'repo', {
		sousChef: true,
		mainTakesSendMessage: true,
	});
	expect(inSpace).not.toMatch(/Sous-chef mode/);
	expect(inSpace).toMatch(/SendMessage to `repo-sous-chef`/);
	expect(workspaceInstructions('STA-1', 'repo')).not.toMatch(/sous-chef/);
});

test('a space is told to reach a non-Claude sous-chef with space_message', () => {
	const inSpace = workspaceInstructions('STA-1', 'repo', {sousChef: true});
	expect(inSpace).toMatch(/updated with `space_message` to `sous-chef`/);
	expect(inSpace).not.toMatch(/SendMessage to `repo-sous-chef`/);
});

test('the coordinator is pointed at SOUS-CHEF.md only in sous-chef mode', () => {
	const sousChefFile = '/repo/SOUS-CHEF.md';
	expect(
		workspaceInstructions(undefined, 'repo', {sousChef: true, sousChefFile}),
	).toMatch(/instructions for the sous-chef are in \/repo\/SOUS-CHEF\.md/);
	expect(workspaceInstructions(undefined, 'repo', {sousChefFile})).not.toMatch(
		/SOUS-CHEF\.md/,
	);
	expect(
		workspaceInstructions(undefined, 'repo', {sousChef: true}),
	).not.toMatch(/SOUS-CHEF\.md/);
});

test('a sous-chef that Pappardelle wakes is told to run nothing between turns', () => {
	const woken = workspaceInstructions(undefined, 'repo', {
		sousChef: true,
		wakesSousChef: true,
	});
	expect(woken).toMatch(/Between turns run nothing in the background/);
	expect(woken).not.toMatch(/keep a `pappardelle watch` running/);
	expect(workspaceInstructions(undefined, 'repo', {sousChef: true})).toMatch(
		/keep a `pappardelle watch` running in the background/,
	);
	expect(
		workspaceInstructions(undefined, 'repo', {
			sousChef: true,
			wakesSousChef: true,
			sousChefFile: `/${'long-directory/'.repeat(12)}SOUS-CHEF.md`,
		}).length < 3000,
	).toBe(true);
});

test("only the session's successful space_watch results reach its wake-ups", async () => {
	const seen: string[] = [];
	const {client, result} = await connect({
		space: undefined,
		sousChef: true,
		onWatchResult: stdout => seen.push(stdout),
	});
	result.stdout = '{"result":"changed","changes":[],"cursor":"e30"}\n';
	await client.callTool({name: 'space_watch', arguments: {}});
	await client.callTool({name: 'space_state', arguments: {key: 'STA-2'}});
	result.code = 1;
	await client.callTool({name: 'space_watch', arguments: {}});
	expect(seen).toEqual(['{"result":"changed","changes":[],"cursor":"e30"}\n']);
});

test('only the first session in the main pane wakes the sous-chef, until it ends', async () => {
	const root = tempDir('papp-wake-lock-');
	const sousChef = await claimSousChefWake(root, 'repo');
	expect(sousChef).not.toBeNull();
	expect(await claimSousChefWake(root, 'repo')).toBeNull();
	expect(await claimSousChefWake(root, 'other')).not.toBeNull();
	// A sous-chef that died without releasing it hands it over.
	expect(
		await claimSousChefWake(root, 'repo', async () => false),
	).not.toBeNull();
	await sousChef!.release();
});

test('a wake lock naming a pid a reboot gave to another process is taken over', async () => {
	const root = tempDir('papp-wake-lock-');
	fs.mkdirSync(path.join(root, 'repo'), {recursive: true});
	fs.writeFileSync(
		sousChefWakeLockPath(root, 'repo'),
		`${process.pid}\nMon Jan  1 00:00:00 2024\n`,
	);

	const sousChef = await claimSousChefWake(root, 'repo');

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
	expect(text).toMatch(/SendMessage to `repo-sous-chef`/);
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
});

test('the sous-chef is told partners are never opened, closed or nudged', () => {
	expect(workspaceInstructions(undefined, 'repo', {sousChef: true})).toMatch(
		/partner agents.*never open, close or nudge them/,
	);
});

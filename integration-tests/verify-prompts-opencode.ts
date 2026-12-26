// Live check of OpenCode's prompt source: a real TUI on an isolated
// background service asks for a shell permission and a question form, and
// both are read and answered through the service's API.
//
//   bun integration-tests/verify-prompts-opencode.ts --live
//
// Needs `opencode` and the user's OpenCode config (only its provider settings
// are copied; OPENCODE_MODEL picks the model). Nothing outside a temp
// directory is touched: the service, its config and state, and the tmux
// server are private to the run.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {AgentPrompts} from '../source/agent-prompts.ts';
import {opencodePrompts} from '../source/opencode-prompts.ts';
import {opencodeService} from '../source/opencode-service.ts';
import type {PendingPrompt} from '../source/pending-prompt.ts';
import {installedAgent} from './installed-agent.ts';

assert.ok(
	process.argv.includes('--live'),
	'Pass --live to run a real OpenCode',
);

// A mise shim refuses to run once XDG_CONFIG_HOME moves, so the isolated
// runs below need the binary it points at.
const opencodeBin = process.env['OPENCODE_BIN'] ?? installedAgent('opencode');
assert.ok(opencodeBin, 'opencode is not installed');
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'prompts-oc-')));
const project = path.join(root, 'project');
const xdg = (name: string) => path.join(root, 'xdg', name);
const env = {
	...process.env,
	XDG_CONFIG_HOME: xdg('config'),
	XDG_DATA_HOME: xdg('data'),
	XDG_STATE_HOME: xdg('state'),
	XDG_CACHE_HOME: xdg('cache'),
};
const socket = path.join(root, 'tmux.sock');
const tmux = (...args: string[]) =>
	execFileSync('tmux', ['-S', socket, ...args], {encoding: 'utf8'});
const opencode = (...args: string[]) =>
	execFileSync(opencodeBin, args, {encoding: 'utf8', env, cwd: project});

function userProviders(): Record<string, unknown> {
	const dir = path.join(
		process.env['XDG_CONFIG_HOME'] ?? path.join(homedir(), '.config'),
		'opencode',
	);
	for (const name of ['opencode.jsonc', 'opencode.json']) {
		const file = path.join(dir, name);
		if (existsSync(file)) {
			const config = Bun.JSONC.parse(readFileSync(file, 'utf8')) as Record<
				string,
				unknown
			>;
			return Object.fromEntries(
				Object.entries(config).filter(([key]) =>
					['provider', 'providers'].includes(key),
				),
			);
		}
	}

	return {};
}

// Only the user's provider settings are kept: their MCP servers (Pappardelle's
// own among them) have no place in a throwaway agent, and their default model
// may not answer.
const model = process.env['OPENCODE_MODEL'] ?? 'anthropic/claude-haiku-5-5';
const [provider] = model.split('/');

function askingConfig(): string {
	return JSON.stringify({
		$schema: 'https://opencode.ai/config.json',
		autoupdate: false,
		...userProviders(),
		model,
		permission: {bash: 'ask', edit: 'ask', webfetch: 'ask'},
	});
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, '127.0.0.1', () => {
			const {port} = server.address() as {port: number};
			server.close(() => {
				resolve(port);
			});
		});
		server.on('error', reject);
	});
}

async function until(
	what: string,
	check: () => Promise<boolean> | boolean,
	ms = 120_000,
) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check()) return;
		await delay(1000);
	}

	throw new Error(
		`timed out waiting for ${what}\n${tmux('capture-pane', '-p', '-t', 'oc')}`,
	);
}

function ask(text: string) {
	tmux('send-keys', '-t', 'oc', '-l', text);
	tmux('send-keys', '-t', 'oc', 'Enter');
}

const nothingShown = {permission: null, question: null};

async function pendingPrompt(prompts: AgentPrompts): Promise<PendingPrompt> {
	let found: PendingPrompt | undefined;
	await until('a pending prompt', async () => {
		const lookup = await prompts.read(nothingShown);
		if (lookup.kind === 'prompt') found = lookup.prompt;
		return found !== undefined;
	});
	return found!;
}

try {
	mkdirSync(project, {recursive: true});
	mkdirSync(path.join(xdg('config'), 'opencode'), {recursive: true});
	writeFileSync(
		path.join(xdg('config'), 'opencode', 'opencode.jsonc'),
		askingConfig(),
	);
	opencode('service', 'set', 'port', String(await freePort()));
	opencode('service', 'start');
	const version = opencode('--version').trim();
	console.log(`OpenCode ${version} in ${root}`);

	tmux(
		'new-session',
		'-d',
		'-s',
		'oc',
		'-x',
		'140',
		'-y',
		'45',
		'-c',
		project,
		...Object.entries(env)
			.filter(([key]) => key.startsWith('XDG_'))
			.flatMap(([key, value]) => ['-e', `${key}=${value}`]),
		opencodeBin,
	);
	// The TUI shows a model of its own for a few seconds before it takes up
	// the configured one; a message sent sooner goes to that model.
	await until('the TUI on the configured model', () =>
		tmux('capture-pane', '-p', '-t', 'oc')
			.split('\n')
			.some(
				line =>
					line.includes('Build ·') &&
					line.trimEnd().toLowerCase().endsWith(provider!),
			),
	);

	const prompts = opencodePrompts({
		service: opencodeService({
			command: {executable: opencodeBin, env, cwd: project},
			turn: null,
		}),
		cwd: project,
	});
	// No session until the first message.
	const before = await prompts.read(nothingShown);
	assert.equal(before.kind, 'unavailable');

	ask('Run the shell command `touch d.txt` now. Do nothing else.');
	const approval = await pendingPrompt(prompts);
	assert.equal(approval.kind, 'approval');
	assert.equal(approval.source.kind, 'structured');
	assert.deepEqual(approval.kind === 'approval' ? approval.action : null, {
		kind: 'command',
		command: 'touch d.txt',
		cwd: project,
		joined: null,
	});
	assert.deepEqual(
		await prompts.reply!(approval, {kind: 'approval', grant: 'once'}),
		{kind: 'replied'},
	);
	await until('d.txt', () => existsSync(path.join(project, 'd.txt')));
	assert.deepEqual(
		await prompts.reply!(approval, {kind: 'approval', grant: 'once'}),
		{kind: 'changed'},
	);
	console.log('Shell permission read and approved through the API');

	ask(
		'Use your question tool once to ask me two questions: "Favorite color?" with options Red and Blue, and "Pets?" allowing several of Cat and Dog. Then reply with my answers.',
	);
	const form = await pendingPrompt(prompts);
	assert.equal(form.kind, 'question');
	assert.equal(form.kind === 'question' ? form.questions.length : 0, 2);
	assert.deepEqual(
		await prompts.reply!(form, {
			kind: 'question',
			answers: [
				{picks: ['Blue'], text: null},
				{picks: ['Cat', 'Dog'], text: null},
			],
		}),
		{kind: 'replied'},
	);
	await until('the form to close', async () => {
		const lookup = await prompts.read(nothingShown);
		return lookup.kind === 'none';
	});
	await until('the answers in the transcript', () =>
		tmux('capture-pane', '-p', '-t', 'oc', '-S', '-200').includes('Blue'),
	);
	console.log(
		'Question form read and answered through the API, every question at once',
	);
} finally {
	try {
		tmux('kill-server');
	} catch {}

	try {
		opencode('service', 'stop');
	} catch {}

	rmSync(root, {recursive: true, force: true});
}

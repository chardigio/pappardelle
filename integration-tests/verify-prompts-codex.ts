// Live check of Codex's prompt source: a real TUI, launched the way
// Pappardelle launches one (its `-c` overrides, the companion rules, the
// daemon started first and `--remote`), asks to run two commands, which are
// read from the daemon and answered there, one approved and one denied.
//
//   bun integration-tests/verify-prompts-codex.ts --live
//
// Needs an authenticated `codex` (PAPPARDELLE_CODEX_BIN picks the binary).
// Nothing outside a temp directory is touched: Codex's home, its daemon and
// the tmux server are private to the run.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {ShownPrompt} from '../source/agent-prompts.ts';
import {parseAgentScreen} from '../source/agent-screen.ts';
import {BUILTIN_AGENTS} from '../source/builtin-agents.ts';
import {codexControlSocket} from '../source/codex-app-server.ts';
import {codexRemoteArgs} from '../source/codex-daemon.ts';
import {
	agentRulesFlags,
	companionRules,
	installAgentRules,
} from '../source/companion-rules.ts';
import {codexPrompts} from '../source/codex-prompts.ts';
import type {PendingPrompt} from '../source/pending-prompt.ts';

assert.ok(process.argv.includes('--live'), 'Pass --live to run a real Codex');

const binary = process.env['PAPPARDELLE_CODEX_BIN'] ?? 'codex';
const auth = path.join(
	process.env['CODEX_HOME'] ?? path.join(homedir(), '.codex'),
	'auth.json',
);
assert.ok(existsSync(auth), 'Authenticate Codex before running this check');

const root = realpathSync(mkdtempSync('/tmp/prompts-cx-'));
const project = path.join(root, 'project');
const codexHome = path.join(root, 'home');
const env = {...process.env, CODEX_HOME: codexHome};
const socket = path.join(root, 'tmux.sock');
const tmux = (...args: string[]) =>
	execFileSync('tmux', ['-S', socket, ...args], {encoding: 'utf8'});

async function until<T>(
	what: string,
	check: () => Promise<T | undefined> | T | undefined,
	ms = 120_000,
): Promise<T> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const value = await check();
		if (value !== undefined) return value;
		await delay(1000);
	}

	throw new Error(`timed out waiting for ${what}\n${screen()}`);
}

const screen = () => tmux('capture-pane', '-p', '-J', '-t', 'cx');

function shown(): ShownPrompt {
	const parsed = parseAgentScreen(
		tmux('capture-pane', '-p', '-e', '-J', '-t', 'cx'),
		new Date(),
		{styled: true},
	);
	return {permission: parsed.permission, question: parsed.question};
}

const composer = () =>
	screen()
		.split('\n')
		.findLast(line => line.startsWith('› ')) ?? '';

async function ask(text: string) {
	tmux('send-keys', '-t', 'cx', '-l', text);
	// Codex takes keys that arrive together as a paste, Enter included, and
	// drops an Enter while it is still starting up.
	const typed = `› ${text.slice(0, 40)}`;
	await until('the message typed', () =>
		composer().startsWith(typed) ? true : undefined,
	);
	await until('the message to be sent', async () => {
		tmux('send-keys', '-t', 'cx', 'Enter');
		await delay(1500);
		return composer().startsWith(typed) ? undefined : true;
	});
}

const asking = (file: string) =>
	`Run exactly this shell command with sandbox_permissions="require_escalated" and ask me for approval: touch ${file}. It is already shellchecked. Do not use any other tool. After the answer reply briefly.`;

function realSocket(link: string): string {
	return path.resolve(path.dirname(link), readlinkSync(link));
}

function threadId(): string | undefined {
	const index = path.join(codexHome, 'session_index.jsonl');
	if (!existsSync(index)) return undefined;
	const last = readFileSync(index, 'utf8').trim().split('\n').at(-1);
	return last ? (JSON.parse(last) as {id: string}).id : undefined;
}

try {
	mkdirSync(project, {recursive: true});
	mkdirSync(codexHome);
	symlinkSync(auth, path.join(codexHome, 'auth.json'));
	writeFileSync(
		path.join(codexHome, 'config.toml'),
		[
			'model_reasoning_effort = "low"',
			`[projects.${JSON.stringify(project)}]`,
			'trust_level = "trusted"',
			'[tui]',
			'screen_reader_detection_done = true',
			'',
		].join('\n'),
	);
	writeFileSync(
		path.join(project, 'AGENTS.md'),
		'This is a disposable test fixture. Only perform the explicitly requested action. Keep replies brief.\n',
	);
	const version = execFileSync(binary, ['--version'], {
		encoding: 'utf8',
		env,
	}).trim();
	console.log(`${version} in ${root}`);

	execFileSync('git', ['init', '--quiet', project]);
	await installAgentRules('codex', project);
	const remote = await codexRemoteArgs(binary, project, env);
	assert.ok(remote, "the daemon didn't start");
	const rulesFlags = agentRulesFlags(BUILTIN_AGENTS['codex']!.rules_args!);
	tmux(
		'new-session',
		'-d',
		'-s',
		'cx',
		'-x',
		'140',
		'-y',
		'45',
		'-c',
		project,
		'-e',
		`CODEX_HOME=${codexHome}`,
		`${binary} ${remote} --sandbox read-only --ask-for-approval on-request --no-alt-screen -c model_reasoning_effort=low${rulesFlags}`,
	);
	await until('the TUI', () => (screen().includes('›') ? true : undefined));

	await ask(asking('approved.txt'));
	await until('the first approval', () =>
		shown().permission ? true : undefined,
	);
	const thread = await until('the thread id', threadId);
	const prompts = codexPrompts({
		socket: codexControlSocket(env),
		threadId: thread,
	});

	const first = await prompts.read(shown());
	assert.equal(first.kind, 'prompt', JSON.stringify(first));
	const approval = (first as {prompt: PendingPrompt}).prompt;
	assert.equal(
		approval.source.kind === 'structured' && approval.source.from,
		'codex-daemon',
		JSON.stringify(approval.source),
	);
	const rollout = (
		readdirSync(path.join(codexHome, 'sessions'), {recursive: true}) as string[]
	).find(file => file.includes(thread));
	assert.ok(rollout, 'no rollout for the thread');
	assert.ok(
		readFileSync(path.join(codexHome, 'sessions', rollout), 'utf8').includes(
			JSON.stringify(companionRules().split('\n')[0]).slice(1, -1),
		),
		"the companion rules didn't reach the thread",
	);
	console.log('Launched on the daemon, with the companion rules');
	assert.deepEqual(
		approval.kind === 'approval' && approval.action,
		{
			kind: 'command',
			command: 'touch approved.txt',
			cwd: project,
			joined: null,
		},
		JSON.stringify(approval),
	);
	assert.ok(shown().permission, 'reading the prompt left it on screen');
	assert.deepEqual(
		await prompts.reply!(approval, {kind: 'approval', grant: 'once'}),
		{kind: 'replied'},
	);
	await until('the approved command', () =>
		existsSync(path.join(project, 'approved.txt')) ? true : undefined,
	);
	await until('the dialog to close', () =>
		shown().permission ? undefined : true,
	);
	assert.deepEqual(
		await prompts.reply!(approval, {kind: 'approval', grant: 'once'}),
		{kind: 'changed'},
	);
	console.log('Command approval read and approved through the daemon');

	await until('the first turn to end', async () => {
		const lookup = await prompts.read(shown());
		return lookup.kind === 'none' && screen().includes('›') ? true : undefined;
	});
	await ask(asking('denied.txt'));
	await until('the second approval', () =>
		shown().permission ? true : undefined,
	);
	const second = await prompts.read(shown());
	assert.equal(second.kind, 'prompt', JSON.stringify(second));
	assert.deepEqual(
		await prompts.reply!((second as {prompt: PendingPrompt}).prompt, {
			kind: 'approval',
			grant: 'deny',
		}),
		{kind: 'replied'},
	);
	await until('the dialog to close', () =>
		shown().permission ? undefined : true,
	);
	await delay(3000);
	assert.ok(!existsSync(path.join(project, 'denied.txt')));
	console.log('Command approval read and denied through the daemon');
} finally {
	try {
		tmux('kill-server');
	} catch {}

	// The daemon's socket lives in a directory every Codex home shares.
	const control = codexControlSocket(env);
	const daemonSocket = existsSync(control) ? realSocket(control) : undefined;
	try {
		execFileSync(binary, ['app-server', 'daemon', 'stop'], {env});
	} catch {}

	// `daemon stop` leaves its pid loop running.
	try {
		execFileSync('pkill', ['-f', codexHome]);
	} catch {}

	if (daemonSocket)
		for (const file of [daemonSocket, `${daemonSocket}.lock`])
			rmSync(file, {force: true});
	rmSync(root, {recursive: true, force: true});
}

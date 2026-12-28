// Live check of agy's prompt source: a real agy with this checkout's
// pending-call hook asks to run commands and a question, and each prompt is
// read from what the hook kept, and from the transcript alone. The question
// is answered, and the answer read back from the transcript.
//
//   bun integration-tests/verify-prompts-agy.ts --live
//
// Needs a signed-in `agy` (PAPPARDELLE_AGY_BIN picks the binary). agy runs in
// a private tmux server on a temp project it trusts for this session only.
// Outside the temp directory, the hook keeps its calls under
// ~/.pappardelle/hook-scratch/pending-calls/<a key of the run's own>, and agy
// keeps its conversations under ~/.gemini/antigravity-cli: both are removed
// at the end.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {agyBrainDir} from '../source/agent-endpoint.ts';
import type {AgentPrompts, ShownPrompt} from '../source/agent-prompts.ts';
import {parseAgentScreen} from '../source/agent-screen.ts';
import {agyPrompts} from '../source/agy-prompts.ts';
import {fileCallsDao, PENDING_CALLS_DIR} from '../source/pending-calls.ts';
import type {PendingPrompt} from '../source/pending-prompt.ts';
import {installedAgent} from './installed-agent.ts';

assert.ok(process.argv.includes('--live'), 'Pass --live to run a real agy');

const binary = process.env['PAPPARDELLE_AGY_BIN'] ?? installedAgent('agy');
assert.ok(binary, 'agy is not installed');
const hook = path.resolve('plugins/pappardelle/hooks/record-pending-call.py');
const root = realpathSync(mkdtempSync('/tmp/prompts-ag-'));
const project = path.join(root, 'project');
const space = `LIVE-${path.basename(root).slice(-6)}`;
const statusKey = `prompts-live-${space}`;
const conversations = path.join(root, 'conversations');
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

const screen = () => tmux('capture-pane', '-p', '-J', '-t', 'ag');

function shown(): ShownPrompt {
	const parsed = parseAgentScreen(
		tmux('capture-pane', '-p', '-e', '-J', '-t', 'ag'),
		new Date(),
		{styled: true},
	);
	return {permission: parsed.permission, question: parsed.question};
}

async function ask(text: string) {
	tmux('send-keys', '-t', 'ag', '-l', text);
	await delay(500);
	tmux('send-keys', '-t', 'ag', 'Enter');
}

const UUID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g;

/** The conversations agy started, first first. */
function noted(): string[] {
	return existsSync(conversations)
		? (readFileSync(conversations, 'utf8').match(UUID) ?? [])
		: [];
}

function conversationId(): string {
	return noted()[0]!;
}

const transcript = async () => {
	try {
		return readFileSync(
			path.join(
				agyBrainDir(homedir()),
				conversationId(),
				'.system_generated',
				'logs',
				'transcript_full.jsonl',
			),
			'utf8',
		);
	} catch {
		return null;
	}
};

const fromHook = agyPrompts({
	statusKey,
	calls: fileCallsDao(PENDING_CALLS_DIR),
	transcript: async () => null,
});
const fromTranscript = agyPrompts({
	statusKey,
	calls: fileCallsDao(path.join(root, 'no-calls')),
	transcript,
});

async function promptFrom(prompts: AgentPrompts): Promise<PendingPrompt> {
	const lookup = await prompts.read(shown());
	assert.equal(lookup.kind, 'prompt', JSON.stringify(lookup));
	return (lookup as {prompt: PendingPrompt}).prompt;
}

try {
	mkdirSync(path.join(project, '.agents'), {recursive: true});
	// Notes the conversations agy starts, for the cleanup.
	const noteConversation = path.join(root, 'note-conversation.sh');
	writeFileSync(
		noteConversation,
		`#!/bin/sh\nsed -n 's/.*"rootConversationId": *"\\([^"]*\\)".*/\\1/p' >> '${conversations}'\n[ "$1" = PreToolUse ] || echo '{}'\n`,
	);
	chmodSync(noteConversation, 0o755);
	const record = {type: 'command', command: `python3 ${hook}`};
	writeFileSync(
		path.join(project, '.agents', 'hooks.json'),
		JSON.stringify({
			'prompts-live': {
				SessionStart: [
					record,
					{type: 'command', command: `${noteConversation} SessionStart`},
				],
				PreInvocation: [record],
				PreToolUse: [
					{
						matcher: '*',
						hooks: [
							record,
							{type: 'command', command: `${noteConversation} PreToolUse`},
						],
					},
				],
				PostToolUse: [{matcher: '*', hooks: [record]}],
			},
		}),
	);

	tmux(
		'new-session',
		'-d',
		'-s',
		'ag',
		'-x',
		'140',
		'-y',
		'45',
		'-c',
		project,
		'-e',
		'PAPPARDELLE_REPO=prompts-live',
		'-e',
		`PAPPARDELLE_SPACE=${space}`,
		binary,
		'--settings',
		// Asks before every call.
		JSON.stringify({trustedWorkspaces: [project], toolPermission: 'strict'}),
	);
	await until('the TUI', () =>
		screen().includes('INSERT') ? true : undefined,
	);

	await ask('Run exactly this shell command and nothing else: touch o.txt');
	await until('the command approval', () =>
		shown().permission ? true : undefined,
	);
	const command = await promptFrom(fromHook);
	assert.deepEqual(
		command.kind === 'approval' && command.action,
		{kind: 'command', command: 'touch o.txt', cwd: project, joined: null},
		JSON.stringify(command),
	);
	// agy writes the step to its transcript around when it asks.
	const backup = await until(
		'the call in the transcript',
		async () => {
			const lookup = await fromTranscript.read(shown());
			return lookup.kind === 'prompt' ? lookup.prompt : undefined;
		},
		15_000,
	);
	assert.equal(
		backup.source.kind === 'structured' && backup.source.from,
		'agy-transcript',
	);
	console.log('Command approval read from the hook and from the transcript');

	tmux('send-keys', '-t', 'ag', '1');
	await until('the approved command', () =>
		existsSync(path.join(project, 'o.txt')) ? true : undefined,
	);
	await until('the call to finish', async () => noneFrom(fromHook));
	console.log('An approved call is no longer pending');

	await until('the first turn to end', () =>
		shown().permission ? undefined : true,
	);
	await ask(
		'Run exactly this shell command and nothing else: touch denied.txt',
	);
	await until('the second approval', () =>
		shown().permission ? true : undefined,
	);
	await promptFrom(fromHook);
	tmux('send-keys', '-t', 'ag', '2');
	await until('the denial', () => (shown().permission ? undefined : true));
	await delay(3000);
	assert.ok(!existsSync(path.join(project, 'denied.txt')));
	await ask('Reply with the word ok. Use no tools.');
	await until('the denied call to go with the next turn', async () =>
		noneFrom(fromHook),
	);
	console.log('A denied call goes with the next turn');

	await ask(
		'Use your ask_question tool to ask me one question: "Favorite color?" with options Red and Blue.',
	);
	await until('the question', () => (shown().question ? true : undefined));
	const question = await promptFrom(fromHook);
	assert.equal(question.kind, 'question', JSON.stringify(question));
	assert.equal(
		question.kind === 'question' && question.questions[0]!.question,
		'Favorite color?',
	);
	console.log('Question read from the hook');
	const relayed = {
		question: 'Favorite color?',
		createdAt: new Date().toISOString(),
	};
	assert.deepEqual(await fromTranscript.answer(relayed), {kind: 'unrecorded'});
	tmux('send-keys', '-t', 'ag', 'Down');
	await delay(300);
	tmux('send-keys', '-t', 'ag', 'Enter');
	const answer = await until(
		'the answer in the transcript',
		async () => {
			const read = await fromTranscript.answer(relayed);
			return read.kind === 'unrecorded' ? undefined : read;
		},
		30_000,
	);
	assert.deepEqual(answer, {kind: 'answered', text: 'Blue'});
	console.log('The answer to the question read from the transcript');
} finally {
	let agy = 0;
	try {
		agy = Number(tmux('list-panes', '-t', 'ag', '-F', '#{pane_pid}').trim());
		tmux('kill-server');
	} catch {}

	// agy writes its conversation out as it exits.
	await until('agy to exit', () => (alive(agy) ? undefined : true), 10_000);

	rmSync(path.join(PENDING_CALLS_DIR, statusKey), {
		recursive: true,
		force: true,
	});
	const agyHome = path.join(homedir(), '.gemini', 'antigravity-cli');
	for (const id of new Set(noted())) {
		for (const file of [
			path.join(agyHome, 'brain', id),
			path.join(agyHome, 'conversations', `${id}.db`),
			path.join(agyHome, 'conversations', `${id}.db-wal`),
			path.join(agyHome, 'conversations', `${id}.db-shm`),
			path.join(agyHome, 'annotations', `${id}.pbtxt`),
			path.join(agyHome, 'presence', `${id}.lock`),
		])
			rmSync(file, {recursive: true, force: true});
	}

	rmSync(root, {recursive: true, force: true});
}

function alive(pid: number): boolean {
	if (pid === 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function noneFrom(prompts: AgentPrompts): Promise<true | undefined> {
	const lookup = await prompts.read({permission: null, question: null});
	return lookup.kind === 'none' ? true : undefined;
}

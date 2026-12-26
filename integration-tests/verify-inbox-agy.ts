// Checks the format of agy's message inbox, whose files `agyInboxChannel`
// writes. The format is agy's own and undocumented, so this fails when an agy
// release reads or writes the inbox differently.
//
//   bun integration-tests/verify-inbox-agy.ts
//
// Needs `agy` (PAPPARDELLE_AGY_BIN picks the binary) and no account: a real
// agy takes one turn in a throwaway HOME, with a stub Gemini API as its model
// and every other request refused. During that turn the channel drops a
// message in agy's inbox, and then the stub has agy send one with its own
// `send_message`. Skips when agy isn't installed.
//
// The turn is a `--print` one, so it can't see a format agy uses only in its
// TUI or only for signed-in accounts.

import assert from 'node:assert/strict';
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {agyBrainDir} from '../source/agent-endpoint.ts';
import {agyInboxChannel} from '../source/space-message-channels.ts';
import {
	processFailure,
	runProcess,
	succeeded,
	type ProcessOutcome,
} from '../source/subprocess.ts';
import {makeThrowawayHome} from '../test/helpers/env.ts';
import {reportOf} from '../test/helpers/relay-screens.ts';
import {installedAgent} from './installed-agent.ts';

type ReplyPart =
	| {text: string}
	| {functionCall: {name: string; args: Record<string, string>}};

/** A request agy made of its model, held until it gets its reply. */
type ModelCall = {contents: string; reply: (part: ReplyPart) => void};

// Nothing listens on the discard port, so a request through it fails at once.
const REFUSING_PROXY = 'http://127.0.0.1:9';

const TURN_TIMEOUT_MS = 60_000;

function stubGemini() {
	let calls!: ReadableStreamDefaultController<ModelCall>;
	const stream = new ReadableStream<ModelCall>({
		start(controller) {
			calls = controller;
		},
	});
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			if (!request.url.includes(':streamGenerateContent'))
				return new Response(null, {status: 404});
			const {contents} = (await request.json()) as {contents: unknown};
			const {promise, resolve} = Promise.withResolvers<Response>();
			calls.enqueue({
				contents: JSON.stringify(contents),
				reply(part) {
					resolve(streamed(part));
				},
			});
			return promise;
		},
	});
	return {
		url: server.url.origin,
		calls: stream.getReader(),
		/** Ends `calls`, once nothing is left to make one. */
		async stop() {
			calls.close();
			await server.stop(true);
		},
	};
}

function streamed(part: ReplyPart): Response {
	const reply = {
		candidates: [
			{content: {role: 'model', parts: [part]}, finishReason: 'STOP', index: 0},
		],
	};
	return new Response(`data: ${JSON.stringify(reply)}\n\n`, {
		headers: {'content-type': 'text/event-stream'},
	});
}

/** The keys of a message file and the type of each value. */
function shapeOf(value: unknown): unknown {
	return typeof value === 'object' && value !== null
		? Object.fromEntries(
				Object.entries(value).map(([key, inner]) => [key, shapeOf(inner)]),
			)
		: typeof value;
}

async function checkInbox(agy: string, home: string) {
	const project = path.join(home, 'project');
	const settings = path.join(home, '.gemini', 'antigravity-cli');
	mkdirSync(settings, {recursive: true});
	mkdirSync(project);
	writeFileSync(
		path.join(settings, 'settings.json'),
		JSON.stringify({modelProvider: 'gemini'}),
	);

	const gemini = stubGemini();
	const ending = new AbortController();
	// Nothing of the user's environment, so nothing leads to their login.
	const turn = runProcess(
		agy,
		['--no-server', '--print', 'Send yourself a message.'],
		{
			cwd: project,
			env: {
				PATH: '/usr/bin:/bin',
				HOME: home,
				GEMINI_API_KEY: 'stub',
				GOOGLE_GEMINI_BASE_URL: gemini.url,
				HTTP_PROXY: REFUSING_PROXY,
				HTTPS_PROXY: REFUSING_PROXY,
				NO_PROXY: '127.0.0.1',
				AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
			},
			timeoutMs: TURN_TIMEOUT_MS,
			signal: ending.signal,
		},
	).finally(gemini.stop);
	try {
		await checkTurn(turn, gemini.calls, agyBrainDir(home));
	} finally {
		// A check that failed mid-turn leaves agy waiting for its reply.
		ending.abort();
		await turn;
	}
}

async function checkTurn(
	turn: Promise<ProcessOutcome>,
	calls: ReadableStreamDefaultReader<ModelCall>,
	brainDir: string,
) {
	const first = await calls.read();
	if (first.done)
		assert.fail(`agy never called the model: ${processFailure(await turn)}`);

	const [conversationId] = readdirSync(brainDir);
	assert.ok(conversationId, `agy keeps no conversation in ${brainDir}`);
	const messages = path.join(
		brainDir,
		conversationId,
		'.system_generated',
		'messages',
	);
	const readMessage = (id: string) =>
		JSON.parse(
			readFileSync(path.join(messages, `${id}.json`), 'utf8'),
		) as Record<string, unknown>;

	const dropped = {id: crypto.randomUUID(), text: 'dropped by the channel'};
	const delivery = await agyInboxChannel({
		brainDir,
		conversationId,
		sender: 'check',
		newId: () => dropped.id,
	}).deliver(dropped.text, reportOf('check', '', 'working'));
	assert.deepEqual(delivery, {kind: 'delivered'});

	// agy reads its inbox before it ends the turn.
	first.value.reply({text: 'Done.'});
	const {value: second} = await calls.read();
	const unread =
		'agy did not read the message the channel dropped in its inbox';
	assert.ok(second, unread);
	assert.ok(second.contents.includes(dropped.text), unread);

	const sent = 'sent by agy';
	second.reply({
		functionCall: {
			name: 'send_message',
			args: {Recipient: conversationId, Message: sent},
		},
	});
	let answers = '';
	for (;;) {
		const call = await calls.read();
		if (call.done) break;
		answers += call.value.contents;
		call.value.reply({text: 'Done.'});
	}

	const outcome = await turn;
	assert.ok(succeeded(outcome), `agy failed: ${processFailure(outcome)}`);

	assert.deepEqual(
		readdirSync(path.join(messages, 'undelivered')),
		[],
		'agy left the marker of a message it read',
	);

	const known = new Set([`${dropped.id}.json`, 'read.json', 'undelivered']);
	const added = readdirSync(messages).filter(name => !known.has(name));
	assert.equal(
		added.length,
		1,
		`agy's own message is not one file: ${added}\nagy after send_message: ${answers}`,
	);
	const sentId = path.basename(added[0]!, '.json');
	// `sourceMetadata` names the tool call that sent it. The channel has none.
	const {sourceMetadata: _, ...written} = readMessage(sentId);
	const ours = readMessage(dropped.id);
	assert.deepEqual(
		shapeOf(written),
		shapeOf(ours),
		'agy writes other fields in a message than the channel does',
	);
	assert.deepEqual(
		{...written, timestamp: '', renderDetails: ''},
		{
			id: sentId,
			recipient: conversationId,
			sender: conversationId,
			priority: ours['priority'],
			timestamp: '',
			renderDetails: '',
			content: sent,
		},
	);
}

const agy = process.env['PAPPARDELLE_AGY_BIN'] ?? installedAgent('agy');
if (agy) {
	const home = makeThrowawayHome();
	try {
		await checkInbox(agy, home);
		console.log('agy reads and writes its inbox the way the channel does');
	} finally {
		rmSync(home, {recursive: true, force: true});
	}
} else {
	console.log('Skipped: agy is not installed');
}

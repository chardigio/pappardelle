import {readFileSync} from 'node:fs';
import {expect, test} from 'bun:test';
import {promptsContract} from '../test/helpers/prompts-contract.ts';
import type {ChannelRun, ChannelRunResult} from './agent-endpoint.ts';
import {opencodePrompts} from './opencode-prompts.ts';
import {opencodeService} from './opencode-service.ts';
import type {PendingPrompt} from './pending-prompt.ts';

const CWD = '/Users/someone/project';
const SESSION = '/api/session/ses_d98ecad78ffembf1UhcgFS3zOE';
const recorded = (name: string) =>
	readFileSync(`test/fixtures/agent-prompts/${name}`, 'utf8');
const ok = (stdout: string): ChannelRunResult => ({
	kind: 'exited',
	code: 0,
	stdout,
	stderr: '',
});
const NONE = ok('{"data":[]}');

/**
 * OpenCode's service as `opencode` answers for it: `routes` by method and
 * path, after a running service and the recorded session listing.
 */
function service(routes: Record<string, ChannelRunResult>) {
	const calls: string[][] = [];
	const run: ChannelRun = async (_executable, args) => {
		calls.push([...args]);
		if (args[0] === 'service') return ok('http://127.0.0.1:4096\n');
		const route = `${args[1]} ${args[2]}`;
		if (route === 'GET /api/session')
			return ok(recorded('opencode-session-list.json'));
		const answer = routes[route];
		if (!answer) throw new Error(`unexpected ${route}`);
		return answer;
	};

	return {
		prompts: opencodePrompts({
			service: opencodeService(
				{executable: 'opencode', env: {}, cwd: CWD},
				run,
			),
			cwd: CWD,
			ownServer: false,
		}),
		calls,
	};
}

const nothingShown = {permission: null, question: null};

test('a pending shell permission is a command in the session directory', async () => {
	const {prompts} = service({
		[`GET ${SESSION}/permission`]: ok(
			recorded('opencode-permission-shell.json'),
		),
		[`GET ${SESSION}/form`]: NONE,
	});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'approval',
			source: {
				kind: 'structured',
				from: 'opencode-api',
				id: 'per_26713eb81001Q3W1uF1s2ag8KM',
			},
			tool: 'shell',
			subagent: null,
			description: '',
			action: {kind: 'command', command: 'touch d.txt', cwd: CWD, joined: null},
		},
	});
});

test("a pending edit names its files, resolved against the session's directory", async () => {
	const {prompts} = service({
		[`GET ${SESSION}/permission`]: ok(
			recorded('opencode-permission-edit.json'),
		),
		[`GET ${SESSION}/form`]: NONE,
	});
	expect(await prompts.read(nothingShown)).toMatchObject({
		prompt: {
			tool: 'edit',
			action: {kind: 'files', files: [`${CWD}/a.txt`], reading: false},
		},
	});
});

test('a pending form is its questions, each with its own options and a typed answer where custom', async () => {
	const {prompts} = service({
		[`GET ${SESSION}/permission`]: NONE,
		[`GET ${SESSION}/form`]: ok(recorded('opencode-form-question.json')),
	});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'question',
			source: {
				kind: 'structured',
				from: 'opencode-api',
				id: 'frm_267150933001W604W5r2VMnMzW',
			},
			questions: [
				{
					header: 'Favorite color',
					question: 'Favorite color?',
					options: [
						{label: 'Red', description: 'Choose red'},
						{label: 'Blue', description: 'Choose blue'},
					],
					multiSelect: false,
					other: true,
				},
				{
					header: 'Pet',
					question: 'Pet?',
					options: [
						{label: 'Cat', description: 'Choose cat'},
						{label: 'Dog', description: 'Choose dog'},
					],
					multiSelect: true,
					other: true,
				},
			],
		},
	});
});

test('nothing pending is none, and a TUI with its own server is out of reach', async () => {
	const {prompts} = service({
		[`GET ${SESSION}/permission`]: NONE,
		[`GET ${SESSION}/form`]: NONE,
	});
	expect(await prompts.read(nothingShown)).toEqual({kind: 'none'});

	const own = opencodePrompts({
		service: opencodeService(
			{executable: 'opencode', env: {}, cwd: CWD},
			async () => {
				throw new Error('a TUI with its own server is never asked');
			},
		),
		cwd: CWD,
		ownServer: true,
	});
	expect(await own.read(nothingShown)).toMatchObject({kind: 'unavailable'});
});

test('with no service running the prompts are unavailable, and no service is started', async () => {
	const calls: string[][] = [];
	const prompts = opencodePrompts({
		service: opencodeService(
			{executable: 'opencode', env: {}, cwd: CWD},
			async (_e, args) => {
				calls.push([...args]);
				return ok('stopped\n');
			},
		),
		cwd: CWD,
		ownServer: false,
	});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'unavailable',
		reason: 'no OpenCode service is running',
	});
	expect(calls).toStrictEqual([['service', 'status']]);
});

test('an approval is replied to once, or rejected', async () => {
	for (const [grant, decision] of [
		['once', 'once'],
		['deny', 'reject'],
	] as const) {
		const {prompts, calls} = service({
			[`GET ${SESSION}/permission`]: ok(
				recorded('opencode-permission-shell.json'),
			),
			[`GET ${SESSION}/form`]: NONE,
			[`POST ${SESSION}/permission/per_26713eb81001Q3W1uF1s2ag8KM/reply`]:
				ok('{"data":true}'),
		});
		const read = await prompts.read(nothingShown);
		const {prompt} = read as {prompt: PendingPrompt};
		expect(await prompts.reply!(prompt, {kind: 'approval', grant})).toEqual({
			kind: 'replied',
		});
		const posted = calls.at(-1)!;
		expect(posted.slice(0, 3)).toEqual([
			'api',
			'POST',
			`${SESSION}/permission/per_26713eb81001Q3W1uF1s2ag8KM/reply`,
		]);
		expect(JSON.parse(posted[4]!)).toEqual({decision});
	}
});

test('every question of a form is answered at once, by option value, with typed text where asked', async () => {
	const {prompts, calls} = service({
		[`GET ${SESSION}/permission`]: NONE,
		[`GET ${SESSION}/form`]: ok(recorded('opencode-form-question.json')),
		[`POST ${SESSION}/form/frm_267150933001W604W5r2VMnMzW/reply`]:
			ok('{"data":true}'),
	});
	const {prompt} = (await prompts.read(nothingShown)) as {
		prompt: PendingPrompt;
	};
	expect(
		await prompts.reply!(prompt, {
			kind: 'question',
			answers: [
				{picks: [], text: 'Green'},
				{picks: ['Cat', 'Dog'], text: null},
			],
		}),
	).toEqual({kind: 'replied'});
	expect(JSON.parse(calls.at(-1)![4]!)).toEqual({
		answer: {q0: 'Green', q1: ['Cat', 'Dog']},
	});

	expect(
		await prompts.reply!(prompt, {
			kind: 'question',
			answers: [
				{picks: ['Purple'], text: null},
				{picks: [], text: null},
			],
		}),
	).toEqual({
		kind: 'refused',
		reason: '"Purple" isn\'t an option of Favorite color',
	});
	expect(
		await prompts.reply!(prompt, {
			kind: 'question',
			answers: [{picks: ['Red'], text: null}],
		}),
	).toEqual({kind: 'refused', reason: 'the form asks 2 questions; 1 answered'});
});

test('a reply to a request that is no longer pending answers nothing and says it changed', async () => {
	const shell = recorded('opencode-permission-shell.json');
	const gone = service({
		[`GET ${SESSION}/permission`]: NONE,
		[`GET ${SESSION}/form`]: NONE,
	});
	const {prompt} = (await service({
		[`GET ${SESSION}/permission`]: ok(shell),
		[`GET ${SESSION}/form`]: NONE,
	}).prompts.read(nothingShown)) as {prompt: PendingPrompt};
	expect(
		await gone.prompts.reply!(prompt, {kind: 'approval', grant: 'once'}),
	).toEqual({
		kind: 'changed',
	});
	expect(gone.calls.some(call => call[1] === 'POST')).toBe(false);

	// Answered in the TUI between the listing and the reply.
	const raced = service({
		[`GET ${SESSION}/permission`]: ok(shell),
		[`GET ${SESSION}/form`]: NONE,
		[`POST ${SESSION}/permission/per_26713eb81001Q3W1uF1s2ag8KM/reply`]: {
			kind: 'exited',
			code: 1,
			stdout: recorded('opencode-reply-not-found.txt'),
			stderr: '',
		},
	});
	expect(
		await raced.prompts.reply!(prompt, {kind: 'approval', grant: 'once'}),
	).toEqual({
		kind: 'changed',
	});
});

promptsContract('OpenCode', {
	from: 'opencode-api',
	byApi: true,
	command: 'touch d.txt',
	async pendingCommand() {
		return service({
			[`GET ${SESSION}/permission`]: ok(
				recorded('opencode-permission-shell.json'),
			),
			[`GET ${SESSION}/form`]: NONE,
		}).prompts;
	},
	async nothingPending() {
		return service({
			[`GET ${SESSION}/permission`]: NONE,
			[`GET ${SESSION}/form`]: NONE,
		}).prompts;
	},
});

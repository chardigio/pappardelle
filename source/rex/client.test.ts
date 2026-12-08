import {expect, test} from 'bun:test';
import {classifyRexCliError, rexCliClient} from './client.ts';

const output = {stdout: '', stderr: ''};

test('a rex that is not on PATH is rex_missing', () => {
	expect(
		classifyRexCliError('send-key', ['send-key'], {kind: 'not-found'}).kind,
	).toBe('rex_missing');
});

test('a rex run that timed out failed in transport', () => {
	const failure = classifyRexCliError('send-key', ['send-key'], {
		kind: 'timed-out',
		...output,
	});
	expect([failure.kind, failure.transport]).toEqual(['transport', 'timeout']);
});

test('a rex run that wrote too much reached the server', () => {
	const failure = classifyRexCliError('send-key', ['send-key'], {
		kind: 'output-too-large',
		stream: 'stdout',
		...output,
	});
	expect([failure.kind, failure.transport, failure.message]).toEqual([
		'other',
		null,
		'stdout maxBuffer length exceeded',
	]);
});

test("a rex run's stderr decides what failed", () => {
	const failure = classifyRexCliError('send-key', ['send-key'], {
		kind: 'exited',
		code: 1,
		stdout: '',
		stderr: 'block "x" (status=404 code=not_found)\n',
	});
	expect(failure.kind).toBe('not_found');
});

const noRex = () =>
	rexCliClient({server: null, env: {...process.env, PATH: '/nonexistent'}});

test('a call with no rex installed fails as rex_missing', async () => {
	const result = await noRex().call('session.list');
	expect(result.ok ? undefined : result.failure.kind).toBe('rex_missing');
});

test('an event stream with no rex installed ends once, saying why', async () => {
	const reasons: string[] = [];
	noRex().streamEvents(
		{all: true},
		{
			onEvent() {},
			onEnd(reason) {
				reasons.push(reason);
			},
		},
	);
	await Bun.sleep(10);
	expect(reasons).toEqual(['Executable not found in $PATH: "rex"']);
});

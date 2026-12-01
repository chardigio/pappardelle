import {Buffer} from 'node:buffer';
import {test, expect} from 'bun:test';
import {
	encodeProgramReport,
	parseProgramReport,
	ProgramStatusStore,
	TerminalStatusParser,
	type ProgramReport,
	type TerminalStatusEvent,
} from './program-status.ts';

const osc = (body: string, end = '\x1b\\') =>
	Buffer.from(`\x1b]7501;${body}${end}`);
const text = (value: string) => Buffer.from(value).toString('base64');

test('malformed pairs are skipped, unknown keys ignored and the last valid duplicate wins', () => {
	expect(
		parseProgramReport(
			' state = working :bad:STATE=error:x=ok:state=blocked:kind=question:progress=42:app=claude-code',
		),
	).toStrictEqual({
		state: 'blocked',
		id: '',
		kind: 'question',
		progress: 42,
		app: 'claude-code',
	});
	expect(parseProgramReport('app=claude-code')).toBe(null);
	expect(parseProgramReport('state=future')).toBe(null);
	expect(
		parseProgramReport('state=done:kind=question:progress=30'),
	).toStrictEqual({
		state: 'done',
		id: '',
	});
	expect(
		parseProgramReport('state=working:app=bad/name:progress=1.2'),
	).toStrictEqual({
		state: 'working',
		id: '',
	});
});

test('text validation rejects the whole report even when the invalid field is overwritten', () => {
	expect(
		parseProgramReport(`state=working:msg=${text('héllo').replace(/=+$/, '')}`),
	).toStrictEqual({state: 'working', id: '', message: 'héllo'});
	for (const value of [
		'a',
		'====',
		'/w==',
		text('bad\ntext'),
		text('\u0085'),
		text('\x7f'),
	]) {
		expect(
			parseProgramReport(`state=working:msg=${value}:msg=${text('good')}`),
			`Invalid text ${value}`,
		).toBe(null);
	}
	expect(parseProgramReport(`state=done:title=${text('x'.repeat(193))}`)).toBe(
		null,
	);
	expect(parseProgramReport(`state=done:msg=${text('x'.repeat(2049))}`)).toBe(
		null,
	);
});

test('limits and id grammar are enforced before replacing any record', () => {
	for (const id of [
		'/',
		'a//b',
		'a/',
		'x'.repeat(33),
		Array.from({length: 9}, () => 'a').join('/'),
		Array.from({length: 5}, () => 'a'.repeat(32)).join('/'),
	]) {
		expect(
			parseProgramReport(`state=working:id=${id}`),
			`Invalid id ${id}`,
		).toBe(null);
	}
	expect(parseProgramReport(`state=done:${'x'.repeat(17)}=value`)).toBe(null);
	expect(parseProgramReport(`state=done:app=${'x'.repeat(33)}`)).toBe(null);
	expect(parseProgramReport(`state=done:${'x=value:'.repeat(600)}`)).toBe(null);
});

test('complete sequence limits include the actual terminator and tmux wrapping', () => {
	for (const terminator of ['\x07', '\x1b\\']) {
		const prefix = '\x1b]7501;state=done:x=';
		const sequence =
			prefix +
			'a'.repeat(4096 - prefix.length - terminator.length) +
			terminator;
		const events: TerminalStatusEvent[] = [];
		const parser = new TerminalStatusParser(event => events.push(event));
		parser.feed(Buffer.from(sequence));
		parser.feed(Buffer.from(sequence.replace('state=done', 'state=donea')));
		parser.feed(
			Buffer.from(`\x1bPtmux;${sequence.replaceAll('\x1b', '\x1b\x1b')}\x1b\\`),
		);
		expect(events).toStrictEqual([
			{type: 'report', report: {state: 'done', id: ''}},
			{type: 'report', report: {state: 'done', id: ''}},
		]);
	}
});

test('reports replace records, children inherit app, and clearing follows segment boundaries', () => {
	const store = new ProgramStatusStore();
	store.apply(parseProgramReport('state=working:app=claude-code')!);
	store.apply(parseProgramReport('state=blocked:id=worker:kind=question')!);
	store.apply(parseProgramReport('state=done:id=worker/test')!);
	store.apply(parseProgramReport('state=error:id=workers')!);
	expect(store.status()).toStrictEqual({
		status: 'blocked',
		id: 'worker',
		app: 'claude-code',
		kind: 'question',
	});
	store.apply(parseProgramReport('state=working:id=worker')!);
	expect(store.records().find(r => r.id === 'worker')?.kind).toBe(undefined);
	store.apply(parseProgramReport('state=clear:id=worker')!);
	expect(store.records().map(r => r.id)).toStrictEqual(['', 'workers']);
	expect(store.status().status).toBe('error');
	store.apply(parseProgramReport('state=clear')!);
	expect(store.status()).toStrictEqual({status: 'unknown'});
	expect(store.authoritative).toBe(true);
});

test('blocked outranks error and working; ties prefer root then latest update', () => {
	const store = new ProgramStatusStore();
	for (const body of [
		'state=working',
		'state=error:id=x',
		'state=blocked:id=a',
		'state=blocked:id=b',
	])
		store.apply(parseProgramReport(body)!);
	expect(store.status().id).toBe('b');
	store.apply(parseProgramReport('state=blocked')!);
	expect(store.status().id).toBe('');
});

test('prompt and process exit drop active and idle records, not completion; no clock expiry', () => {
	const store = new ProgramStatusStore();
	for (const body of [
		'state=working',
		'state=blocked:id=a',
		'state=done:id=b',
		'state=error:id=c',
		'state=idle:id=d',
	])
		store.apply(parseProgramReport(body)!);
	store.processExit();
	expect(store.records().map(r => r.id)).toStrictEqual(['b', 'c']);
	expect(store.status().status).toBe('error');
	store.reset();
	expect(store.authoritative).toBe(true);
	expect(store.status().status).toBe('unknown');

	// Agy emits idle on /exit; returning to the shell prompt must clear it.
	store.apply(parseProgramReport('state=idle:app=antigravity')!);
	store.processExit();
	expect(store.status()).toStrictEqual({status: 'unknown'});
});

test('record cap evicts the least recently updated record', () => {
	const store = new ProgramStatusStore();
	for (let i = 0; i < 256; i++)
		store.apply(parseProgramReport(`state=working:id=r${i}`)!);
	store.apply(parseProgramReport('state=done:id=r0')!);
	store.apply(parseProgramReport('state=done:id=new')!);
	expect(store.records().length).toBe(256);
	expect(store.records().some(r => r.id === 'r0')).toBe(true);
	expect(store.records().some(r => r.id === 'r1')).toBe(false);
});

test('streaming parser handles every byte boundary and both terminators', () => {
	for (const end of ['\x07', '\x1b\\']) {
		const input = Buffer.concat([
			Buffer.from('screen output'),
			osc('state=working', end),
			osc('state=blocked:kind=auth', end),
		]);
		for (let i = 0; i <= input.length; i++) {
			const events: string[] = [];
			const parser = new TerminalStatusParser(event =>
				events.push(event.type === 'report' ? event.report.state : event.type),
			);
			parser.feed(input.subarray(0, i));
			parser.feed(input.subarray(i));
			expect(events).toStrictEqual(['working', 'blocked']);
		}
	}
});

test('queries, shell prompts, full resets and tmux passthrough are parsed; other strings are opaque', () => {
	const events: string[] = [];
	const parser = new TerminalStatusParser(event => events.push(event.type));
	parser.feed(
		Buffer.concat([
			osc('?'),
			Buffer.from('\x1b]133;A;redraw=0\x07\x1bc'),
			Buffer.from('\x1b[!p\x1b[?1049h'),
		]),
	);
	parser.feed(Buffer.from('\x1bPopaque\x1b]7501;state=error\x07\x1b\\'));
	parser.feed(
		Buffer.from('\x1bPtmux;\x1b\x1b]7501;state=done\x1b\x1b\\\x1b\\'),
	);
	expect(events).toStrictEqual(['query', 'prompt', 'reset', 'report']);
});

test('cancellation and oversized streams recover without retaining screen output', () => {
	const reports: string[] = [];
	const parser = new TerminalStatusParser(event => {
		if (event.type === 'report') reports.push(event.report.state);
	});
	parser.feed(Buffer.from('\x1b]7501;state=error\x18'));
	parser.feed(Buffer.from(`\x1b]7501;msg=${'a'.repeat(20000)}\x07`));
	parser.feed(Buffer.from(`\x1b]7501;state=error\x1b]7501;state=done\x07`));
	parser.feed(Buffer.alloc(100000, 65));
	expect(reports).toStrictEqual(['done']);
	expect(parser.bufferedBytes).toBe(0);
});

function readBack(sequence: string): ProgramReport[] {
	const events: TerminalStatusEvent[] = [];
	new TerminalStatusParser(event => events.push(event)).feed(
		Buffer.from(sequence),
	);
	return events.flatMap(event =>
		event.type === 'report' ? [event.report] : [],
	);
}

test('an encoded report reads back as the same report', () => {
	const reports: ProgramReport[] = [
		{state: 'idle', id: ''},
		{state: 'working', id: 'STA-12', app: 'codex', progress: 40},
		{
			state: 'blocked',
			id: 'STA-12',
			app: 'claude-code',
			kind: 'permission',
			title: 'STA-12 Fix the 🍝 rail',
			message: 'Approve rm -rf build/ — ça va?',
		},
		{state: 'done', id: 'main', title: 'main', message: 'Finished'},
		{state: 'error', id: ''},
		{state: 'clear', id: 'STA-12'},
	];
	for (const report of reports)
		expect(readBack(encodeProgramReport(report))).toStrictEqual([report]);
});

test('an over-long title is cut at a whole character and still reads back', () => {
	// 63 three-byte characters fill 189 of the 192 bytes; the 4-byte emoji
	// that follows does not fit.
	const title = `${'語'.repeat(63)}🍝🍝`;
	const [report] = readBack(
		encodeProgramReport({state: 'idle', id: '', title}),
	);
	expect(report?.title).toBe('語'.repeat(63));
});

test('control characters in titles and messages are dropped instead of the report', () => {
	const [report] = readBack(
		encodeProgramReport({
			state: 'done',
			id: '',
			title: 'two\nlines',
			message: 'tab\there\u0007',
		}),
	);
	expect(report?.title).toBe('twolines');
	expect(report?.message).toBe('tabhere');
});

test('OSC 7577 bodies are passed on whole, across split reads, both terminators and tmux passthrough', () => {
	const events: TerminalStatusEvent[] = [];
	const parser = new TerminalStatusParser(event => events.push(event));
	const body = `pid=7:time=1:argv=${text('vim')}:mac=${'a'.repeat(64)}`;
	const sequence = Buffer.from(`\u001B]7577;${body}\u001B\\`);
	for (const byte of sequence) parser.feed(Uint8Array.of(byte));
	parser.feed(Buffer.from(`\u001B]7577;${body}\u0007`));
	parser.feed(
		Buffer.from(`\u001BPtmux;\u001B\u001B]7577;${body}\u0007\u001B\\`),
	);
	parser.feed(Buffer.from('\u001B]7577;?\u0007'));
	expect(events).toStrictEqual([
		{type: 'resume', body},
		{type: 'resume', body},
		{type: 'resume', body},
		{type: 'resume', body: '?'},
	]);
});

test('an OSC 7577 body past the parser limit is dropped, not cut short', () => {
	const events: TerminalStatusEvent[] = [];
	const parser = new TerminalStatusParser(event => events.push(event));
	const fits = `pid=7:time=1:argv=${'A'.repeat(2048 - 31)}`;
	parser.feed(Buffer.from(`\u001B]7577;${fits}\u0007`));
	parser.feed(Buffer.from(`\u001B]7577;${'A'.repeat(5000)}\u0007`));
	parser.feed(Buffer.from(`\u001B]7577;pid=\u00FF\u0007`));
	expect(events).toStrictEqual([{type: 'resume', body: fits}]);
});

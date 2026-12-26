import path from 'node:path';
import {CoreConnection} from '../../source/herdr/client.ts';
import {succeeded} from '../../source/herdr/failure.ts';
import {startFakeCore} from './fake-hc.ts';
import {teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';

export type FakeTerminal = {
	address: string;
	name: string;
	cwd: string;
	state: 'live' | 'finished';
	labels: Record<string, string>;
	argv?: readonly string[];
	keep?: boolean;
	reason?: string | null;
	created_ms?: number;
	foreground?: {name: string; cwd: string} | null;
	/** What the program reported of itself over OSC 7501; set by a test. */
	reported?: boolean;
	status?: {state: string; app?: string; kind?: string} | null;
	status_ms?: number | null;
	/** What `terminal.read` returns; set by a test. */
	screen?: string;
};

/**
 * The program hc would see in a terminal's foreground: the first word of the
 * command a launch shell runs (`launchArgv`), else the argv's own program.
 */
function foregroundName(argv: readonly string[] | undefined): string {
	if (!argv) return 'zsh';
	const shell = argv.indexOf('sh');
	const command =
		argv[0] === '/bin/sh' && shell === 3 ? argv[shell + 2]?.trim() : undefined;
	return path.basename(
		command ? command.split(/\s+/)[0]! : (argv[shell === 3 ? 4 : 0] ?? 'zsh'),
	);
}

/**
 * A core that keeps terminals the way hc does: a live terminal holds its name,
 * a finished one keeps its record but not its name, a name resolves to the
 * newest terminal, `rm` refuses a live one, and a send to a program that
 * reported itself blocked is refused. Text sent to a live terminal is kept in
 * `sent`, keys pressed in `pressed`, and every method called in `methods`.
 * With `echo`, every program shows the text sent to it, as `cat` would.
 * `restart` stops and starts the core as `hc server stop` and the next call
 * do: a terminal run with `keep` comes back at its address as a login shell,
 * any other finishes. A client subscribed with `events.subscribe` hears what
 * changes, as hc's events, until `drop`.
 */
export async function terminalCore(
	seed: Array<Omit<FakeTerminal, 'address'>> = [],
	options: {echo?: boolean} = {},
) {
	const terminals: FakeTerminal[] = [];
	const sent: Array<{name: string; text: string}> = [];
	const pressed: Array<{name: string; keys: string[]}> = [];
	const methods: string[] = [];
	let next = 1;
	const add = (terminal: Omit<FakeTerminal, 'address'>) => {
		const added = {...terminal, address: `t${next++}`};
		terminals.push(added);
		return added;
	};

	for (const terminal of seed) add(terminal);
	const byRef = (ref: unknown) =>
		terminals.findLast(t => t.address === ref || t.name === ref);
	const notFound = {error: {kind: 'not_found', message: 'no such terminal'}};

	const subscriptions: Array<Record<string, string>> = [];
	const matches = (terminal: FakeTerminal, labels: Record<string, string>) =>
		Object.entries(labels).every(([k, v]) => terminal.labels[k] === v);
	const emit = (terminal: FakeTerminal, type: string, data: unknown = {}) => {
		if (subscriptions.some(labels => matches(terminal, labels))) {
			fake.notify('event', {terminal: terminal.address, type, data});
		}
	};

	const socket = path.join(tempDir('hcs-'), 'core.sock');
	const fake = await startFakeCore(socket, (method, params) => {
		methods.push(method);
		switch (method) {
			case 'events.subscribe': {
				const labels = (params['labels'] ?? {}) as Record<string, string>;
				subscriptions.push(labels);
				return {
					result: {
						terminals: terminals.filter(
							t => t.state === 'live' && matches(t, labels),
						),
					},
				};
			}

			case 'terminal.run': {
				const name = String(params['name']);
				if (terminals.some(t => t.name === name && t.state === 'live')) {
					return {error: {kind: 'name_taken', message: name}};
				}

				const cwd = String(params['cwd']);
				const argv = params['argv'] as string[] | undefined;
				const terminal = add({
					name,
					cwd,
					state: 'live',
					labels: params['labels'] as Record<string, string>,
					...(argv ? {argv} : {}),
					keep: params['keep'] === true,
					created_ms: Date.now(),
					foreground: {name: foregroundName(argv), cwd},
				});
				emit(terminal, 'created', terminal);
				return {result: terminal};
			}

			case 'terminal.get': {
				return byRef(params['terminal'])
					? {result: byRef(params['terminal'])}
					: notFound;
			}

			case 'terminal.list': {
				const labels = params['labels'] as Record<string, string>;
				return {
					result: {
						terminals: terminals.filter(
							t =>
								(params['all'] === true || t.state === 'live') &&
								Object.entries(labels).every(([k, v]) => t.labels[k] === v),
						),
					},
				};
			}

			case 'terminal.send': {
				const terminal = byRef(params['terminal']);
				if (terminal?.state !== 'live') return notFound;
				if (terminal.status?.state === 'blocked' && params['force'] !== true) {
					return {error: {kind: 'blocked', message: terminal.address}};
				}

				sent.push({name: terminal.name, text: String(params['text'])});
				if (options.echo) {
					terminal.screen = `${terminal.screen ?? ''}${String(params['text'])}\n`;
				}

				return {result: {}};
			}

			case 'terminal.keys': {
				const terminal = byRef(params['terminal']);
				if (terminal?.state !== 'live') return notFound;
				pressed.push({name: terminal.name, keys: params['keys'] as string[]});
				return {result: {}};
			}

			case 'terminal.read': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				return {result: {text: terminal.screen ?? ''}};
			}

			case 'terminal.kill': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				terminal.state = 'finished';
				terminal.foreground = null;
				terminal.status = null;
				emit(terminal, 'finished');
				return {result: terminal};
			}

			case 'terminal.label': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				Object.assign(terminal.labels, params['labels']);
				return {result: {}};
			}

			case 'terminal.rm': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				if (terminal.state === 'live') {
					return {error: {kind: 'live', message: terminal.address}};
				}

				terminals.splice(terminals.indexOf(terminal), 1);
				emit(terminal, 'removed');
				return {result: {removed: terminal.address}};
			}

			default: {
				return {error: {kind: 'unknown_method', message: method}};
			}
		}
	});

	const restart = () => {
		for (const terminal of terminals) {
			if (terminal.state !== 'live') continue;
			if (terminal.keep) {
				Object.assign(terminal, {
					argv: ['/bin/zsh', '-l'],
					foreground: {name: 'zsh', cwd: terminal.cwd},
					reported: false,
					status: null,
				});
			} else {
				Object.assign(terminal, {
					state: 'finished',
					reason: 'server_stop',
					foreground: null,
					status: null,
				});
			}
		}
	};

	/** Ends every connection and subscription, as a core that went away does. */
	const drop = () => {
		subscriptions.length = 0;
		fake.dropClients();
	};

	/** The program in terminal `ref` reports `status` over OSC 7501. */
	const report = (ref: string, status: FakeTerminal['status']) => {
		const terminal = byRef(ref);
		if (!terminal) throw new Error(`no terminal ${ref}`);
		Object.assign(terminal, {reported: true, status, status_ms: Date.now()});
		emit(terminal, 'status', {reported: true, status});
	};

	return {
		terminals,
		sent,
		pressed,
		methods,
		socket,
		restart,
		drop,
		report,
		subscriberCount: fake.subscriberCount,
		core: connection(socket),
	};
}

/** A connection to `socket` whose core start does nothing, closed when the test ends. */
export function connection(socket: string): CoreConnection {
	const core = new CoreConnection({
		socket,
		start: async () => succeeded(undefined),
	});
	teardown(() => {
		core.close();
	});
	return core;
}

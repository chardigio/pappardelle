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
};

/**
 * A core that keeps terminals the way hc does: a live terminal holds its name,
 * a finished one keeps its record but not its name, a name resolves to the
 * newest terminal, and `rm` refuses a live one. Text sent to a live terminal
 * is kept in `sent`.
 */
export async function terminalCore(
	seed: Array<Omit<FakeTerminal, 'address'>> = [],
) {
	const terminals: FakeTerminal[] = [];
	const sent: Array<{name: string; text: string}> = [];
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

	const socket = path.join(tempDir('hcs-'), 'core.sock');
	await startFakeCore(socket, (method, params) => {
		switch (method) {
			case 'terminal.run': {
				const name = String(params['name']);
				if (terminals.some(t => t.name === name && t.state === 'live')) {
					return {error: {kind: 'name_taken', message: name}};
				}

				return {
					result: add({
						name,
						cwd: String(params['cwd']),
						state: 'live',
						labels: params['labels'] as Record<string, string>,
					}),
				};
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
				sent.push({name: terminal.name, text: String(params['text'])});
				return {result: {}};
			}

			case 'terminal.kill': {
				const terminal = byRef(params['terminal']);
				if (!terminal) return notFound;
				terminal.state = 'finished';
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
				return {result: {removed: terminal.address}};
			}

			default: {
				return {error: {kind: 'unknown_method', message: method}};
			}
		}
	});

	return {terminals, sent, socket, core: connection(socket)};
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

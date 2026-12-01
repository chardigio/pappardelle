import {expect, test} from 'bun:test';
import {readBackendEnv} from './backends.ts';

test('the core socket follows HC_SOCKET, else the session under the state dir', () => {
	expect(
		readBackendEnv({HC_SOCKET: '/tmp/x.sock', HC_SESSION: 'p'}).core.socket,
	).toBe('/tmp/x.sock');
	expect(
		readBackendEnv({HC_SESSION: 'probe', XDG_STATE_HOME: '/s', HOME: '/h'}).core
			.socket,
	).toBe('/s/herdr-core/probe/probe.sock');
	expect(readBackendEnv({HOME: '/h'}).core.socket).toBe(
		'/h/.local/state/herdr-core/default/default.sock',
	);
});

test('the herdr socket follows HERDR_SOCKET_PATH, else the named session, else the default one', () => {
	expect(
		readBackendEnv({HERDR_SOCKET_PATH: '/tmp/h.sock', HERDR_SESSION: 's'}).herdr
			.socket,
	).toBe('/tmp/h.sock');
	expect(
		readBackendEnv({HERDR_SESSION: 'e2e', XDG_CONFIG_HOME: '/c', HOME: '/h'})
			.herdr.socket,
	).toBe('/c/herdr/sessions/e2e/herdr.sock');
	expect(readBackendEnv({HOME: '/h'}).herdr.socket).toBe(
		'/h/.config/herdr/herdr.sock',
	);
});

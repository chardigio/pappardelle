import {expect, test} from 'bun:test';
import {fixedConfig} from '../test/helpers/memory-config-source.ts';
import {testState} from '../test/helpers/state.ts';
import {
	processBackendDeps,
	readBackendEnv,
	readSettings,
	withRailRexServer,
} from './backends.ts';

async function sockets(env: NodeJS.ProcessEnv) {
	const {core, herdr} = await readBackendEnv(env);
	return {core: core.socket, herdr: herdr.socket};
}

test('the core socket follows HC_SOCKET, else the session under the state dir', async () => {
	expect(
		await sockets({HC_SOCKET: '/tmp/x.sock', HC_SESSION: 'p'}),
	).toMatchObject({core: '/tmp/x.sock'});
	expect(
		await sockets({HC_SESSION: 'probe', XDG_STATE_HOME: '/s', HOME: '/h'}),
	).toMatchObject({core: '/s/herdr-core/probe/probe.sock'});
	expect(await sockets({HOME: '/h'})).toMatchObject({
		core: '/h/.local/state/herdr-core/default/default.sock',
	});
});

test('the herdr socket follows HERDR_SOCKET_PATH, else the named session, else the default one', async () => {
	expect(
		await sockets({HERDR_SOCKET_PATH: '/tmp/h.sock', HERDR_SESSION: 's'}),
	).toMatchObject({herdr: '/tmp/h.sock'});
	expect(
		await sockets({HERDR_SESSION: 'e2e', XDG_CONFIG_HOME: '/c', HOME: '/h'}),
	).toMatchObject({herdr: '/c/herdr/sessions/e2e/herdr.sock'});
	expect(await sockets({HOME: '/h'})).toMatchObject({
		herdr: '/h/.config/herdr/herdr.sock',
	});
});

test('a supervised backend never ends a tmux server or session, on any server it reaches', async () => {
	const {daos} = await testState();
	const {tmux} = await processBackendDeps(daos, {
		supervised: true,
		settings: await readSettings({}),
		config: fixedConfig(),
		checkout: {repoName: 'repo'},
	});
	for (const run of [tmux.inner, tmux.outer, tmux.server!]) {
		for (const verb of ['kill-server', 'kill-session']) {
			expect(() => run([verb])).toThrow(`Supervision never runs tmux ${verb}`);
		}
	}
});

test("a hard restart asks its own Rex server, else the rail's, else the default one", async () => {
	const rail = (backendEnv: Record<string, string> | null) => ({
		pid: 1,
		cliPath: '/',
		sha: 'x',
		paneId: 'block:rail',
		startedAt: 1,
		backendEnv,
	});
	const server = async (
		env: NodeJS.ProcessEnv,
		marker: Parameters<typeof withRailRexServer>[1],
	) => withRailRexServer(await readSettings(env), marker).backend.rex.server;

	const recorded = rail({REX_SERVER: 'unix:///rail.sock'});
	expect(await server({REX_SERVER: 'unix:///own.sock'}, recorded)).toBe(
		'unix:///own.sock',
	);
	expect(await server({}, recorded)).toBe('unix:///rail.sock');
	expect(await server({}, rail({}))).toBeNull();
	expect(await server({}, null)).toBeNull();
});

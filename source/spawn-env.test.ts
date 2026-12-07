import {test, expect} from 'bun:test';
import {agentSessionEnv, buildSpawnEnv, sessionEnv} from './spawn-env.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';

test('buildSpawnEnv includes PAPPARDELLE_PROJECT_ROOT', () => {
	const env = buildSpawnEnv('/tmp/fake-project', '/tmp/fake-main', 'tmux');
	expect(env['PAPPARDELLE_PROJECT_ROOT']).toBe('/tmp/fake-project');
});

test('buildSpawnEnv preserves existing env vars', () => {
	const env = buildSpawnEnv('/tmp/fake-project', '/tmp/fake-main', 'tmux');
	// Should still have PATH from process.env
	expect(env['PATH']).toBeTruthy();
});

test('buildSpawnEnv does not mutate process.env', () => {
	const before = process.env['PAPPARDELLE_PROJECT_ROOT'];
	buildSpawnEnv('/tmp/fake-project', '/tmp/fake-main', 'tmux');
	expect(process.env['PAPPARDELLE_PROJECT_ROOT']).toBe(before);
});

test('buildSpawnEnv passes the main repo root', () => {
	const env = buildSpawnEnv('/tmp/fake-project', '/tmp/fake-main', 'tmux');
	expect(env['PAPPARDELLE_MAIN_REPO_ROOT']).toBe('/tmp/fake-main');
});

// idow records the space before it starts any session only when it is told
// a Pappardelle that lists spaces started it.
test('buildSpawnEnv tells idow to record the space', () => {
	const before = process.env['PAPPARDELLE_REGISTER_SPACE'];
	delete process.env['PAPPARDELLE_REGISTER_SPACE'];
	try {
		expect(
			buildSpawnEnv('/tmp/fake-project', '/tmp/fake-main', 'tmux')[
				'PAPPARDELLE_REGISTER_SPACE'
			],
		).toBe('1');
	} finally {
		if (before !== undefined)
			process.env['PAPPARDELLE_REGISTER_SPACE'] = before;
	}
});

test('sessionEnv names the space, its repo and the backend for an issue space', () => {
	expect(sessionEnv('STA-42', 'repo', undefined, 'herdr')).toStrictEqual({
		PAPPARDELLE_REPO: 'repo',
		PAPPARDELLE_SPACE: 'STA-42',
		PAPPARDELLE_BACKEND: 'herdr',
	});
});

test('sessionEnv adds the main repo root when given one', () => {
	expect(
		sessionEnv('STA-42', 'repo', '/tmp/fake-main', 'tmux')[
			'PAPPARDELLE_MAIN_REPO_ROOT'
		],
	).toBe('/tmp/fake-main');
});

test('sessionEnv names no space for main, even over one the server inherited', () => {
	// The hook finds main from its stored worktree.
	const env = {
		PAPPARDELLE_SPACE: 'STA-9',
		...sessionEnv(MAIN_WORKTREE_KEY, 'repo', '/tmp/fake-main', 'tmux'),
	};
	expect(env.PAPPARDELLE_SPACE.trim()).toBeFalsy();
});

const pappardelle = {
	stateDb: '/home/me/.pappardelle/state.db',
	userHome: '/home/me',
};

test("agentSessionEnv points a profile that sets HOME at pappardelle's database and the user's home", () => {
	expect(
		agentSessionEnv({HOME: '/tmp/profile-home'}, pappardelle),
	).toMatchObject({
		HOME: '/tmp/profile-home',
		PAPPARDELLE_STATE_DB: '/home/me/.pappardelle/state.db',
		PAPPARDELLE_USER_HOME: '/home/me',
	});
	const kept = agentSessionEnv({CODE_MODE: '1'}, pappardelle);
	expect(kept).not.toHaveProperty('PAPPARDELLE_STATE_DB');
	expect(kept).not.toHaveProperty('PAPPARDELLE_USER_HOME');
});

test("agentSessionEnv lets pappardelle's own variables win over the profile's", () => {
	expect(
		agentSessionEnv({CODE_MODE: '1', PI_PROGRAM_STATUS: '0'}, pappardelle),
	).toStrictEqual({
		CODE_MODE: '1',
		PI_PROGRAM_STATUS: '1',
		AGY_CLI_OSC7501: 'on',
	});
});

import {test, expect} from 'bun:test';
import {callerFromEnv, callerLabel} from './supervise-log.ts';

test("the caller is the agent's space, main for the main space's agent, else the user", () => {
	expect(
		callerFromEnv({PAPPARDELLE_SPACE: 'STA-1', PAPPARDELLE_REPO: 'r'}),
	).toStrictEqual({kind: 'space', key: 'STA-1'});
	expect(callerFromEnv({PAPPARDELLE_REPO: 'r'})).toStrictEqual({
		kind: 'space',
		key: 'main',
	});
	expect(callerFromEnv({})).toStrictEqual({kind: 'user'});
});

test('a log line names a space by its key, a timer by its job and the chef as the user', () => {
	expect(callerLabel({kind: 'space', key: 'STA-1'})).toBe('STA-1');
	expect(callerLabel({kind: 'timer', id: 'j1'})).toBe('timer:j1');
	expect(callerLabel({kind: 'user'})).toBe('user');
});

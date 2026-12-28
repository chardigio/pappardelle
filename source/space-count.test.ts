import {test, expect} from 'bun:test';
import {testState} from '../test/helpers/state.ts';
import {getActiveSpaceCount} from './tmux.ts';

// ============================================================================
// getActiveSpaceCount uses the space registry (not tmux sessions)
// ============================================================================

test('returns 0 when registry is empty', async () => {
	const {daos} = await testState({spaces: []});
	expect(getActiveSpaceCount(daos.registry)).toBe(0);
});

test('returns count of registered spaces', async () => {
	const {daos} = await testState({spaces: ['STA-100', 'STA-200', 'STA-300']});
	expect(getActiveSpaceCount(daos.registry)).toBe(3);
});

test('returns 1 for a single registered space', async () => {
	const {daos} = await testState({spaces: ['STA-100']});
	expect(getActiveSpaceCount(daos.registry)).toBe(1);
});

test('returns the count after a space opens', async () => {
	const {daos} = await testState({spaces: ['STA-100']});
	expect(getActiveSpaceCount(daos.registry)).toBe(1);
	await daos.registry.add('STA-200');
	expect(getActiveSpaceCount(daos.registry)).toBe(2);
});

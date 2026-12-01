import {test, expect} from 'bun:test';
import {BACKEND_NAMES, parseBackendName, selectBackend} from './backend.ts';

test('parseBackendName accepts exactly the three backend names', () => {
	for (const name of BACKEND_NAMES) {
		expect(parseBackendName(name)).toBe(name);
	}
});

test('parseBackendName rejects anything else', () => {
	for (const value of [
		undefined,
		'',
		'screen',
		'HERDR',
		'  herdr  ',
		'Herdr-App',
		'herdr-core',
		'hc',
		'herdr-desktop',
		'desktop',
	]) {
		expect(parseBackendName(value)).toBe(null);
	}
});

test('selectBackend defaults to tmux', () => {
	expect(selectBackend({env: {}, configured: {kind: 'unnamed'}})).toEqual({
		kind: 'chosen',
		name: 'tmux',
	});
});

test('selectBackend reads the config when the environment is silent', () => {
	for (const env of [{}, {PAPPARDELLE_BACKEND: ''}]) {
		expect(
			selectBackend({env, configured: {kind: 'named', value: 'herdr-app'}}),
		).toEqual({
			kind: 'chosen',
			name: 'herdr-app',
		});
	}
});

test('selectBackend lets the environment override the config', () => {
	expect(
		selectBackend({
			env: {PAPPARDELLE_BACKEND: 'herdr-app'},
			configured: {kind: 'named', value: 'tmux'},
		}),
	).toEqual({kind: 'chosen', name: 'herdr-app'});
});

test('an unknown PAPPARDELLE_BACKEND is reported, not ignored', () => {
	expect(
		selectBackend({
			env: {PAPPARDELLE_BACKEND: 'screen'},
			configured: {kind: 'named', value: 'herdr'},
		}),
	).toEqual({kind: 'invalid-env', value: 'screen'});
});

test('an unknown configured backend is reported, not replaced by tmux', () => {
	expect(
		selectBackend({env: {}, configured: {kind: 'named', value: 'desktop'}}),
	).toEqual({
		kind: 'invalid-config',
		value: 'desktop',
	});
});

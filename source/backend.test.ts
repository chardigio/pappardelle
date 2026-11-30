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
	expect(selectBackend({env: {}}).name).toBe('tmux');
});

test('selectBackend reads the config when the environment is silent', () => {
	expect(selectBackend({env: {}, configured: 'herdr'}).name).toBe('herdr');
	expect(selectBackend({env: {}, configured: 'herdr-app'}).name).toBe(
		'herdr-app',
	);
});

test('selectBackend lets the environment override the config', () => {
	const selection = selectBackend({
		env: {PAPPARDELLE_BACKEND: 'herdr-app'},
		configured: 'tmux',
	});
	expect(selection.name).toBe('herdr-app');
});

test('selectBackend ignores an unknown environment value', () => {
	const selection = selectBackend({
		env: {PAPPARDELLE_BACKEND: 'screen'},
		configured: 'herdr',
	});
	expect(selection.name).toBe('herdr');
});

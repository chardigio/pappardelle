import {test, expect} from 'bun:test';
import {
	BACKEND_NAMES,
	backendIsDesktop,
	backendUsesCore,
	herdrAttachCommand,
	parseBackendName,
	selectBackend,
} from './backend.ts';

test('parseBackendName accepts the three backends, case-insensitively', () => {
	expect(parseBackendName('tmux')).toBe('tmux');
	expect(parseBackendName('HERDR')).toBe('herdr');
	expect(parseBackendName('  herdr  ')).toBe('herdr');
	expect(parseBackendName('herdr-app')).toBe('herdr-app');
	expect(parseBackendName('Herdr-App')).toBe('herdr-app');
});

test('parseBackendName understands the names people try', () => {
	expect(parseBackendName('herdr-core')).toBe('herdr');
	expect(parseBackendName('hc')).toBe('herdr');
	expect(parseBackendName('herdr-desktop')).toBe('herdr-app');
	expect(parseBackendName('desktop')).toBe('herdr-app');
});

test('parseBackendName rejects anything else', () => {
	expect(parseBackendName(undefined)).toBe(null);
	expect(parseBackendName('')).toBe(null);
	expect(parseBackendName('screen')).toBe(null);
	expect(parseBackendName('zellij')).toBe(null);
});

test('BACKEND_NAMES is what a config may say', () => {
	expect([...BACKEND_NAMES]).toStrictEqual(['tmux', 'herdr', 'herdr-app']);
	for (const name of BACKEND_NAMES) {
		expect(parseBackendName(name)).toBe(name);
	}
});

test('selectBackend defaults to tmux', () => {
	const selection = selectBackend({env: {}});
	expect(selection.name).toBe('tmux');
	expect(selection.source).toBe('default');
});

test('selectBackend reads the config when the environment is silent', () => {
	expect(selectBackend({env: {}, configured: 'herdr'}).name).toBe('herdr');
	const desktop = selectBackend({env: {}, configured: 'herdr-app'});
	expect(desktop.name).toBe('herdr-app');
	expect(desktop.source).toBe('config');
});

test('selectBackend lets the environment override the config', () => {
	const selection = selectBackend({
		env: {PAPPARDELLE_BACKEND: 'herdr-app'},
		configured: 'tmux',
	});
	expect(selection.name).toBe('herdr-app');
	expect(selection.source).toBe('env');
});

test('selectBackend ignores an unknown environment value', () => {
	const selection = selectBackend({
		env: {PAPPARDELLE_BACKEND: 'screen'},
		configured: 'herdr',
	});
	expect(selection.name).toBe('herdr');
	expect(selection.source).toBe('config');
});

// The two herdr backends share the core: they differ only in who owns panes.
test('backendUsesCore covers both herdr backends and not tmux', () => {
	expect(backendUsesCore({name: 'herdr', source: 'config'})).toBe(true);
	expect(backendUsesCore({name: 'herdr-app', source: 'config'})).toBe(true);
	expect(backendUsesCore({name: 'tmux', source: 'default'})).toBe(false);
});

test('backendIsDesktop is true only for the desktop app', () => {
	expect(backendIsDesktop({name: 'herdr-app', source: 'config'})).toBe(true);
	expect(backendIsDesktop({name: 'herdr', source: 'config'})).toBe(false);
	expect(backendIsDesktop({name: 'tmux', source: 'default'})).toBe(false);
});

test('herdrAttachCommand quotes what a shell would split', () => {
	expect(herdrAttachCommand('agent-repo-STA-1')).toBe(
		'hc attach agent-repo-STA-1',
	);
	expect(herdrAttachCommand('agent repo; rm -rf /')).toBe(
		`hc attach 'agent repo; rm -rf /'`,
	);
	expect(herdrAttachCommand(`it's`)).toBe(`hc attach 'it'\\''s'`);
});

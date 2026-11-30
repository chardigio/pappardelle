import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	SESSION_LABEL,
	envArgsToMap,
	terminalLabels,
	terminalName,
} from './terminals.ts';

// herdr refuses a name that is not 1-32 of [a-z0-9-_.], or that looks like a
// terminal address (`t7`). These are the shapes Pappardelle actually meets.
const LEGAL_NAME = /^[a-z0-9-_.]{1,32}$/;

test('terminalName makes a legal name out of a session name', () => {
	const name = terminalName('agent-pappa-chex-STA-313');
	expect(name).toMatch(LEGAL_NAME);
	expect(name.startsWith('agent-pappa-chex-sta-313')).toBe(true);
});

test('terminalName never returns something herdr reads as an address', () => {
	// A session name of exactly `t7` would otherwise be refused as an address.
	expect(terminalName('t7')).not.toBe('t7');
	expect(terminalName('t7')).toMatch(LEGAL_NAME);
	expect(terminalName('t7')).not.toMatch(/^t\d+$/);
});

test('terminalName is stable for one session name', () => {
	expect(terminalName('companion-repo-STA-1')).toBe(
		terminalName('companion-repo-STA-1'),
	);
});

test('terminalName tells apart names that fold to the same slug', () => {
	const dotted = terminalName('agent-repo-a.b');
	const dashed = terminalName('agent-repo-a-b');
	expect(dotted).not.toBe(dashed);
	expect(dotted).toMatch(LEGAL_NAME);
	expect(dashed).toMatch(LEGAL_NAME);
});

test('terminalName fits the 32-character ceiling', () => {
	const name = terminalName(
		'agent-a-really-long-repository-name-here-STA-12345',
	);
	expect(name.length <= 32, `got ${name.length}: ${name}`).toBe(true);
	expect(name).toMatch(LEGAL_NAME);
});

test('terminalName copes with a name that folds to nothing', () => {
	const name = terminalName('!!!');
	expect(name).toMatch(LEGAL_NAME);
	expect(name.length > 0).toBe(true);
});

test('terminalName drops characters hc would reject', () => {
	const name = terminalName('agent-repo-STA_313:x/y');
	expect(name).toMatch(LEGAL_NAME);
});

test('terminalLabels carries the session, kind and repo', () => {
	const labels = terminalLabels('agent-repo-STA-1', 'companion', 'repo');
	expect(labels[SESSION_LABEL]).toBe('agent-repo-STA-1');
	expect(labels['pappardelle.kind']).toBe('companion');
	expect(labels['pappardelle.repo']).toBe('repo');
});

test('envArgsToMap folds tmux -e pairs into a map', () => {
	expect(envArgsToMap(['-e', 'A=1', '-e', 'B=2'])).toStrictEqual({
		A: '1',
		B: '2',
	});
});

test('envArgsToMap keeps an equals sign inside a value', () => {
	expect(envArgsToMap(['-e', 'OPTS=a=b=c'])).toStrictEqual({OPTS: 'a=b=c'});
});

test('envArgsToMap ignores anything that is not a -e pair', () => {
	expect(envArgsToMap([])).toStrictEqual({});
	expect(envArgsToMap(['-d', '-s', 'name'])).toStrictEqual({});
	// An empty name would be meaningless in the environment.
	expect(envArgsToMap(['-e', '=value'])).toStrictEqual({});
});

test('consumePendingAgentCommand returns the recorded command once', async () => {
	const {consumePendingAgentCommand} = await import('./sessions.ts');
	const home = tempDir('pending-');
	const dir = path.join(home, '.pappardelle/repos/r/pending-agent');
	fs.mkdirSync(dir, {recursive: true});
	fs.writeFileSync(path.join(dir, 'K-1.cmd'), 'claude K-1');
	expect(consumePendingAgentCommand('r', 'K-1', home)).toBe('claude K-1');
	expect(consumePendingAgentCommand('r', 'K-1', home)).toBe(null);
});

import {test, expect} from 'bun:test';
import {controlClientSafe, tmuxVersionTooOld} from './tmux-version.ts';

test('releases before 3.4 are too old', () => {
	for (const version of ['3.3a', '3.3', '3.2a', '3.1c', '2.9', '1.8']) {
		expect(tmuxVersionTooOld(version), `version ${version}`).toBe(true);
	}
});

test('3.4 and later meet the floor', () => {
	for (const version of ['3.4', '3.5a', '3.6', '3.8', '3.10', '4.0']) {
		expect(tmuxVersionTooOld(version), `version ${version}`).toBe(false);
	}
});

test('preview builds compare by their release number', () => {
	expect(tmuxVersionTooOld('next-3.9')).toBe(false);
});

test('a version without a release number never blocks startup', () => {
	expect(tmuxVersionTooOld('master')).toBe(false);
	expect(tmuxVersionTooOld('')).toBe(false);
});

test('a control client is kept off servers that may be older than 3.7', () => {
	for (const version of ['3.4', '3.5a', '3.6', '3.6a', 'next-3.7', 'master'])
		expect(controlClientSafe(version), `version ${version}`).toBe(false);
	for (const version of ['3.7', '3.7c', '3.10', 'next-3.9', '4.0'])
		expect(controlClientSafe(version), `version ${version}`).toBe(true);
});

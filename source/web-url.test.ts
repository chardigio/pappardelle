import {test, expect} from 'bun:test';
import {isWebUrl} from './web-url.ts';

for (const url of [
	'https://github.com/org/repo',
	'http://gitlab.internal:8080/team/project',
	'HTTPS://example.com/pull/1',
]) {
	test(`${url} can go to the browser`, () => {
		expect(isWebUrl(url)).toBe(true);
	});
}

for (const value of [
	'',
	'org/repo',
	'/tmp/repo',
	'~/code',
	'file:///etc/hosts',
	'git@gitlab.com:team/project.git',
	'-a Finder',
	'https://',
	' https://example.com',
]) {
	test(`${JSON.stringify(value)} never reaches the opener`, () => {
		expect(isWebUrl(value)).toBe(false);
	});
}

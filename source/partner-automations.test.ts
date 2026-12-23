import {test, expect} from 'bun:test';
import {
	inWindow,
	parseAutomation,
	parseWindow,
	validateAutomations as validate,
	type AutomationWindow,
} from './partner-automations.ts';
import {configErrorText} from './config-errors.ts';

const validateAutomations = (...args: Parameters<typeof validate>) =>
	validate(...args).map(error => configErrorText(error));

const at = (text: string) => new Date(text);
// 2026-12-21 is a Monday.
const MONDAY = '2026-12-21';
const SATURDAY = '2026-12-26';

test('a valid list has no errors, and a multi-line run is fine', () => {
	expect(
		validateAutomations(
			[
				{
					name: 'review-poll',
					run: 'scripts/poll.py',
					every: '5m',
					when: 'weekdays 09:00-17:00',
				},
				{
					name: 'inbox',
					run: 'tail -F a.log\necho done\n',
					ignore: ['^bot: ', '\\d+ skipped'],
				},
			],
			['agents', 'x'],
		),
	).toEqual([]);
});

test('each broken field is named', () => {
	expect(
		validateAutomations(
			[
				{run: 'x'},
				{name: 'pappardelle', run: 'x'},
				{name: 'ok', run: ' '},
				{name: 'ok', run: 'x'},
				{name: 'fast', run: 'x', every: '5s'},
				{name: 'slow', run: 'x', every: '25h'},
				{name: 'bad', run: 'x', every: 'soon'},
				{name: 'stream', run: 'x', when: 'weekdays'},
				{name: 'odd', run: 'x', every: '1m', when: 'weekdays 17:00-09:00'},
				{name: '../up', run: 'x'},
				{name: 'one', run: 'x', ignore: 'bot'},
				{name: 'some', run: 'x', ignore: ['', '(bot', '\bbot\b', 7]},
			],
			['agents', 'x'],
		),
	).toEqual([
		'agents.x.automations[0].name: required: lowercase letters, digits, - or _, starting with a letter',
		'agents.x.automations[1].name: "pappardelle" is Pappardelle\'s own',
		'agents.x.automations[2].run: required non-empty string',
		'agents.x.automations[3].name: "ok" is used twice',
		'agents.x.automations[4].every: between 10s and 24h',
		'agents.x.automations[5].every: between 10s and 24h',
		'agents.x.automations[6].every: a duration such as 30s, 5m or 1h',
		'agents.x.automations[7].when: only a scheduled automation (one with every:) takes a window',
		'agents.x.automations[8].when: the hours must end after they start, on the same day',
		'agents.x.automations[9].name: required: lowercase letters, digits, - or _, starting with a letter',
		'agents.x.automations[10].ignore: must be a list',
		'agents.x.automations[11].ignore[0]: required non-empty regular expression',
		'agents.x.automations[11].ignore[1]: Invalid regular expression: missing )',
		'agents.x.automations[11].ignore[2]: has a control character, as "\\b" gives in double quotes; use single quotes',
		'agents.x.automations[11].ignore[3]: required non-empty regular expression',
	]);
	expect(validateAutomations({name: 'x'}, ['agents', 'x'])).toEqual([
		'agents.x.automations: must be a list',
	]);
});

test('windows parse days, hours or both, and reject the rest', () => {
	expect(parseWindow('weekdays 09:00-17:00')).toEqual({
		days: [1, 2, 3, 4, 5],
		hours: {start: 540, end: 1020},
	});
	expect(parseWindow('09:30-10:00')).toEqual({
		days: null,
		hours: {start: 570, end: 600},
	});
	expect(parseWindow('sat,mon')).toEqual({days: [1, 6], hours: null});
	expect(parseWindow('daily')).toEqual({days: null, hours: null});
	for (const bad of [
		'',
		'someday',
		'09:00-17:00 weekdays',
		'24:00-25:00',
		'9-17',
		'mon tue',
	])
		expect(parseWindow(bad)).toBeNull();
});

const workday: AutomationWindow = parseWindow('weekdays 09:00-17:00')!;

test('the window takes its start and leaves out its end', () => {
	expect(inWindow(workday, at(`${MONDAY}T08:59:59`))).toBe(false);
	expect(inWindow(workday, at(`${MONDAY}T09:00:00`))).toBe(true);
	expect(inWindow(workday, at(`${MONDAY}T16:59:59`))).toBe(true);
	expect(inWindow(workday, at(`${MONDAY}T17:00:00`))).toBe(false);
	expect(inWindow(workday, at(`${SATURDAY}T12:00:00`))).toBe(false);
});

test('an automation with every is scheduled, one without runs long', () => {
	expect(
		parseAutomation({name: 'a', run: 'x', every: '5m', when: 'daily'}).schedule,
	).toEqual({
		kind: 'scheduled',
		everySeconds: 300,
		window: {days: null, hours: null},
	});
	expect(parseAutomation({name: 'b', run: 'x'}).schedule).toEqual({
		kind: 'long-lived',
	});
});

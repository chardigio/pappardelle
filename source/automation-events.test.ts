import {expect, test} from 'bun:test';
import {
	encodeAutomationEvent,
	parseAutomationEvent,
	type AutomationEvent,
} from './automation-events.ts';

test('events read back as they were written', () => {
	const events: AutomationEvent[] = [
		{kind: 'raise', line: 'reviewer: automation poll failed (exit 1)'},
		{kind: 'dismiss', line: 'reviewer: automation poll failed (exit 1)'},
		{kind: 'start-partner', partner: 'reviewer', why: 'exited'},
	];
	expect(
		events.map(event => parseAutomationEvent(encodeAutomationEvent(event))),
	).toEqual(events);
});

test('a line that is not an event is no event', () => {
	for (const line of [
		'',
		'oops',
		'[]',
		'{"kind":"raise"}',
		'{"kind":"start-partner","partner":"x","why":"bored"}',
		'{"kind":"reboot"}',
	])
		expect(parseAutomationEvent(line)).toBeNull();
});

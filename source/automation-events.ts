// What the automations child tells the TUI that started it, one JSON object
// per line on its stdout: rail lines to show and take down, and partners to
// start, which only the TUI may do since it owns their sessions.

import type {StartReason} from './automation-delivery.ts';

export type AutomationEvent =
	| {kind: 'raise'; line: string}
	| {kind: 'dismiss'; line: string}
	| {kind: 'start-partner'; partner: string; why: StartReason};

export function encodeAutomationEvent(event: AutomationEvent): string {
	return JSON.stringify(event);
}

/** Null for a line that is not an event, such as one a newer or older child wrote. */
export function parseAutomationEvent(line: string): AutomationEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}

	if (typeof value !== 'object' || value === null) return null;
	const event = value as Record<string, unknown>;
	switch (event['kind']) {
		case 'raise':
		case 'dismiss': {
			return typeof event['line'] === 'string'
				? {kind: event['kind'], line: event['line']}
				: null;
		}

		case 'start-partner': {
			const {partner, why} = event;
			return typeof partner === 'string' &&
				(why === 'no-session' || why === 'exited')
				? {kind: 'start-partner', partner, why}
				: null;
		}

		default: {
			return null;
		}
	}
}

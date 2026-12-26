// Scripts Pappardelle runs for a partner agent, declared inline under
// `agents.<name>.automations`. What one prints is sent to the partner, so a
// script holds only its own logic: no target to name and no wake-up call.

import {configError, type ConfigError, type KeyPath} from './config-errors.ts';
import {errorMessage} from './error-message.ts';
import {isRecord} from './is-record.ts';
import {parseDuration} from './schedule.ts';

/** An automation as written in the config. */
export type AutomationConfig = {
	name: string;
	/** A shell command, run with `sh -c` from the main checkout's root. */
	run: string;
	/** Run on this interval; absent for a long-lived automation. */
	every?: string;
	/** When a scheduled automation may run: `[DAYS] [HH:MM-HH:MM]`. */
	when?: string;
	/** Regular expressions; a line of output that matches one is not sent. */
	ignore?: string[];
};

/** The days of the week, as `Date.getDay` numbers them (0 is Sunday). */
type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type AutomationWindow = {
	/** Null: every day. */
	days: readonly Weekday[] | null;
	/** Minutes after local midnight, start included and end not. Null: all day. */
	hours: {start: number; end: number} | null;
};

export type AutomationSchedule =
	| {kind: 'scheduled'; everySeconds: number; window: AutomationWindow | null}
	/** Runs for as long as its partner does, started again when it exits. */
	| {kind: 'long-lived'};

export type PartnerAutomation = {
	name: string;
	run: string;
	schedule: AutomationSchedule;
	ignore: readonly RegExp[];
};

export const MIN_EVERY_SECONDS = 10;
export const MAX_EVERY_SECONDS = 24 * 3600;

const NAME_PATTERN = /^[a-z][a-z\d_-]*$/;
/** `[from pappardelle]` opens Pappardelle's own notes to an agent. */
const RESERVED_NAMES = new Set(['pappardelle']);

const DAY_NAMES: Record<string, Weekday> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

const DAY_SETS: Record<string, readonly Weekday[]> = {
	daily: [0, 1, 2, 3, 4, 5, 6],
	weekdays: [1, 2, 3, 4, 5],
	weekends: [0, 6],
};

function clockMinutes(text: string): number | null {
	const match = /^(\d{1,2}):(\d{2})$/.exec(text);
	if (!match) return null;
	const hours = Number(match[1]);
	const minutes = Number(match[2]);
	if (hours > 23 || minutes > 59) return null;
	return hours * 60 + minutes;
}

function parseDays(text: string): readonly Weekday[] | null {
	const set = DAY_SETS[text];
	if (set) return set;
	const days = text.split(',').map(day => DAY_NAMES[day]);
	if (days.some(day => day === undefined)) return null;
	return [...new Set(days as Weekday[])].sort((a, b) => a - b);
}

/** The window `when:` names, or null when it doesn't parse. */
export function parseWindow(text: string): AutomationWindow | null {
	const parts = text.trim().toLowerCase().split(/\s+/);
	if (parts.length === 0 || parts.length > 2 || parts[0] === '') return null;
	let days: readonly Weekday[] | null = null;
	let hours: AutomationWindow['hours'] = null;
	for (const [index, part] of parts.entries()) {
		const range = /^(\S+)-(\d{1,2}:\d{2})$/.exec(part);
		if (range && range[1]!.includes(':')) {
			if (hours) return null;
			const start = clockMinutes(range[1]!);
			const end = clockMinutes(range[2]!);
			if (start === null || end === null || end <= start) return null;
			hours = {start, end};
			continue;
		}

		// The days come first.
		if (index > 0 || days) return null;
		days = parseDays(part);
		if (!days) return null;
	}

	return {days: days?.length === 7 ? null : days, hours};
}

function minuteOfDay(at: Date): number {
	return at.getHours() * 60 + at.getMinutes();
}

export function inWindow(window: AutomationWindow, at: Date): boolean {
	if (window.days && !window.days.includes(at.getDay() as Weekday))
		return false;
	if (!window.hours) return true;
	const minute = minuteOfDay(at);
	return minute >= window.hours.start && minute < window.hours.end;
}

function endsBeforeStart(text: string): boolean {
	const range = /(\d{1,2}:\d{2})-(\d{1,2}:\d{2})/.exec(text);
	if (!range) return false;
	const start = clockMinutes(range[1]!);
	const end = clockMinutes(range[2]!);
	return start !== null && end !== null && end <= start;
}

function ignoreErrors(value: unknown, at: KeyPath): ConfigError[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return [configError(at, 'must be a list')];
	return value.flatMap((pattern: unknown, index) => {
		const entry = [...at, index];
		if (typeof pattern !== 'string' || pattern === '')
			return [configError(entry, 'required non-empty regular expression')];
		// It compiles, and never matches a line.
		if (/\p{Cc}/u.test(pattern))
			return [
				configError(
					entry,
					'has a control character, as "\\b" gives in double quotes; use single quotes',
				),
			];
		try {
			void new RegExp(pattern);
			return [];
		} catch (error) {
			return [configError(entry, errorMessage(error))];
		}
	});
}

/** The errors in a partner's `automations:`, under `prefix`, the partner's path. */
export function validateAutomations(
	value: unknown,
	prefix: KeyPath,
): ConfigError[] {
	if (value === undefined) return [];
	const at = [...prefix, 'automations'];
	if (!Array.isArray(value)) return [configError(at, 'must be a list')];
	const errors: ConfigError[] = [];
	const names = new Set<string>();
	for (const [index, raw] of value.entries()) {
		const entry = [...at, index];
		if (!isRecord(raw)) {
			errors.push(configError(entry, 'must be an object'));
			continue;
		}

		const {name, run, every, when, ignore} = raw;
		if (typeof name !== 'string' || !NAME_PATTERN.test(name))
			errors.push(
				configError(
					[...entry, 'name'],
					'required: lowercase letters, digits, - or _, starting with a letter',
				),
			);
		else if (RESERVED_NAMES.has(name))
			errors.push(
				configError([...entry, 'name'], `"${name}" is Pappardelle's own`),
			);
		else if (names.has(name))
			errors.push(configError([...entry, 'name'], `"${name}" is used twice`));
		else names.add(name);

		if (typeof run !== 'string' || run.trim() === '')
			errors.push(configError([...entry, 'run'], 'required non-empty string'));

		if (every !== undefined) {
			const seconds = typeof every === 'string' ? parseDuration(every) : null;
			if (seconds === null)
				errors.push(
					configError([...entry, 'every'], 'a duration such as 30s, 5m or 1h'),
				);
			else if (seconds < MIN_EVERY_SECONDS || seconds > MAX_EVERY_SECONDS)
				errors.push(
					configError(
						[...entry, 'every'],
						`between ${MIN_EVERY_SECONDS}s and ${MAX_EVERY_SECONDS / 3600}h`,
					),
				);
		}

		if (when !== undefined) {
			if (every === undefined)
				errors.push(
					configError(
						[...entry, 'when'],
						'only a scheduled automation (one with every:) takes a window',
					),
				);
			else if (typeof when !== 'string' || !parseWindow(when))
				errors.push(
					typeof when === 'string' && endsBeforeStart(when)
						? configError(
								[...entry, 'when'],
								'the hours must end after they start, on the same day',
							)
						: configError(
								[...entry, 'when'],
								'[daily|weekdays|weekends|mon,tue,...] [HH:MM-HH:MM], such as "weekdays 09:00-17:00"',
							),
				);
		}

		errors.push(...ignoreErrors(ignore, [...entry, 'ignore']));
	}

	return errors;
}

/** A validated automation in its parsed form. */
export function parseAutomation(config: AutomationConfig): PartnerAutomation {
	const everySeconds =
		config.every === undefined ? null : parseDuration(config.every);
	return {
		name: config.name,
		run: config.run,
		schedule:
			everySeconds === null
				? {kind: 'long-lived'}
				: {
						kind: 'scheduled',
						everySeconds,
						window: config.when ? parseWindow(config.when) : null,
					},
		ignore: (config.ignore ?? []).map(pattern => new RegExp(pattern)),
	};
}

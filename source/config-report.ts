import type {ConfigLoad} from './config.ts';
import {inlineConfigErrors} from './config-errors.ts';
import type {ConfigRepository} from './config-repository.ts';
import {createLogger, dismissRecentErrors, getRecentErrors} from './logger.ts';

const log = createLogger('config');

// The rail keeps only the last few errors, for a few minutes: each line is
// raised once while it is on screen, and raised again if the rail dropped it.
let stateLine: string | undefined;
const linesWhileInvalid = new Set<string>();
let restartNeeded = false;

const OFF_UNTIL_RESTART =
	'Keybindings, watchlists, auto-remove and rail settings are off until Pappardelle restarts';
const RESTART_AFTER_FIX =
	'.pappardelle.yml loads now: restart Pappardelle to turn keybindings, watchlists, auto-remove and rail settings back on';

function raise(message: string): void {
	if (getRecentErrors().some(entry => entry.message === message)) return;
	log.error(message);
}

function dismiss(messages: ReadonlySet<string>): void {
	dismissRecentErrors(entry => messages.has(entry.message));
}

/**
 * Has the rail say whether the config is invalid, now and after every change.
 * Fixing or removing the file takes the line down, along with the lines that
 * only held while it was invalid.
 */
export function followConfigReports(
	repository: Pick<ConfigRepository, 'current' | 'observe'>,
): () => void {
	reportConfigLoad(repository.current().load);
	return repository.observe(snapshot => {
		reportConfigLoad(snapshot.load);
	});
}

/** Has the rail say what the config says again, in case it dropped the line. */
export function reportConfigLoad(load: ConfigLoad): void {
	const message =
		load.kind === 'invalid'
			? `.pappardelle.yml is invalid: ${inlineConfigErrors(load.errors)}`
			: undefined;
	if (stateLine !== undefined && stateLine !== message)
		dismiss(new Set([stateLine]));
	stateLine = message;
	if (message) {
		raise(message);
		return;
	}

	if (linesWhileInvalid.size > 0) {
		dismiss(linesWhileInvalid);
		linesWhileInvalid.clear();
	}

	if (restartNeeded && load.kind === 'valid') {
		restartNeeded = false;
		dismiss(new Set([OFF_UNTIL_RESTART]));
		raise(RESTART_AFTER_FIX);
	}
}

/**
 * The TUI reads some settings once at startup, so fixing the file doesn't
 * bring them back; the rail says so now and again once the file loads.
 */
export function reportStartedWithInvalidConfig(): void {
	restartNeeded = true;
	raise(OFF_UNTIL_RESTART);
}

/** A line that stops being true once the config loads, such as a held-back session. */
export function reportWhileInvalid(message: string): void {
	linesWhileInvalid.add(message);
	raise(message);
}

/** Something that happened because the config was invalid; it stays true after the fix. */
export function reportConfigEvent(message: string): void {
	raise(message);
}

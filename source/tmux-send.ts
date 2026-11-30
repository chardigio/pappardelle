// Submitting prompts and pressing keys in a space's agent session.
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {
	type AgentScreen,
	type AgyComposerState,
	parseAgentScreen,
} from './agent-screen.ts';
import {
	sendKeysToHerdrAgentSync,
	sendToHerdrAgent,
} from './herdr/agent-input.ts';
import {createLogger} from './logger.ts';
import {
	AGENT_PANE_FORMAT,
	statusPaneOf,
	statusSocket,
	type ProgramStatusSnapshot,
	type StatusPane,
} from './program-status-monitor.ts';
import {SendLockTimeout, withSendLock} from './send-lock.ts';
import {
	defaultInnerTmuxRunner,
	exactSessionTarget,
	innerTmuxArgs,
	programStatus,
	spaceSessionNames,
	TMUX_SERVER_CWD,
	tmuxStateBound,
	usesHerdrCore,
	type OuterTmuxRunner,
} from './tmux.ts';

const log = createLogger('tmux-send');

type TmuxResult = ReturnType<OuterTmuxRunner>;

/** Same shape as `OuterTmuxRunner`, without blocking the TUI's input and rendering. */
export type SendTmuxRunner = (
	args: readonly string[],
	input?: string,
) => TmuxResult | Promise<TmuxResult>;

function spawnTmuxRunnerAsync(
	toArgv: (args: readonly string[]) => string[],
): SendTmuxRunner {
	return async (args, input) =>
		new Promise(resolve => {
			let stdout = '';
			let stderr = '';
			const child = spawn('tmux', toArgv(args), {
				cwd: TMUX_SERVER_CWD,
				stdio: ['pipe', 'pipe', 'pipe'],
				timeout: 5000,
			});
			child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
				stderr += chunk;
			});
			child.on('error', error => {
				resolve({error, status: null, stdout, stderr});
			});
			child.on('close', status => {
				resolve({status, stdout, stderr});
			});
			// tmux exiting early (a bad target) closes stdin under a large paste.
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		});
}

const defaultInnerSendRunner = spawnTmuxRunnerAsync(innerTmuxArgs);

// Claude Code, Codex and agy have no key that empties the whole composer, and
// C-u alone clears only from the cursor to the start of its line, so a draft
// left behind (say after an agent rejected a command) was submitted with the
// prompt. Each round empties one line wherever the cursor is: C-e and C-k pull
// the next line up, C-u clears it, and BSpace joins it to the line above. A
// round on an empty composer does nothing. Rounds bound the draft that can be
// cleared; 200 lines send in a few milliseconds, and Claude Code collapses a
// longer paste into one placeholder that a single round removes.
//
// The rounds go out in many small calls, not one. Claude Code reads a large
// chunk of input as a paste: C-k then becomes a newline before the prompt, and
// the prompt does not submit (STA-3087). 8 rounds in one write submitted and 16
// failed, so 4 rounds per call keeps a margin. Each call is a separate write,
// and the chunks stayed apart also while the agent streamed output.
export const CLEAR_COMPOSER_ROUNDS = 200;
export const CLEAR_COMPOSER_ROUNDS_PER_CALL = 4;
const clearChunk = (keys: readonly string[]) =>
	Array.from({length: CLEAR_COMPOSER_ROUNDS_PER_CALL}, () => keys).flat();
const CLEAR_COMPOSER_CHUNK = clearChunk(['C-e', 'C-k', 'C-u', 'BSpace']);
// Agy binds ctrl+k to approve inline subagent banners, so clearing an agy
// composer must never send C-k.
const CLEAR_AGY_COMPOSER_CHUNK = clearChunk(['C-e', 'C-u', 'BSpace']);
const CLEAR_COMPOSER_CALLS =
	CLEAR_COMPOSER_ROUNDS / CLEAR_COMPOSER_ROUNDS_PER_CALL;

/** An agent's tmux pane, and how a send waits between reads of it. */
type AgentPane = {
	runner: SendTmuxRunner;
	target: string;
	sleep: (ms: number) => Promise<void>;
};

/** Runs tmux calls in order and stops at the first that fails. */
async function runSteps(
	{runner}: AgentPane,
	steps: Array<{args: string[]; input?: string}>,
): Promise<boolean> {
	for (const {args, input} of steps) {
		const r = await runner(args, input);
		if (r.error || r.status !== 0) return false;
	}

	return true;
}

/**
 * Leave any pane mode, so a viewer scrolled back in copy-mode doesn't swallow
 * the Enter while the paste still reaches the agent, then empty the composer
 * when it may hold something. In Claude, the clear also leaves shell mode.
 */
async function prepareComposer(
	pane: AgentPane,
	{
		clear,
		agy = false,
		enterInsert = false,
	}: {clear: boolean; agy?: boolean; enterInsert?: boolean},
): Promise<boolean> {
	const {target} = pane;
	const clearChunk = agy ? CLEAR_AGY_COMPOSER_CHUNK : CLEAR_COMPOSER_CHUNK;
	return runSteps(pane, [
		{args: ['copy-mode', '-q', '-t', target]},
		...(clear
			? [
					...(enterInsert ? [{args: ['send-keys', '-t', target, 'i']}] : []),
					...Array.from({length: CLEAR_COMPOSER_CALLS}, () => ({
						args: ['send-keys', '-t', target, ...clearChunk],
					})),
				]
			: []),
	]);
}

/**
 * Agents detect a fast burst of keystrokes as a paste and turn an Enter that
 * arrives inside it into a newline: Codex does this even when Enter is its own
 * `send-keys` call, and drops the newlines of text typed key by key. A
 * bracketed paste marks where the text ends, so the Enter after it submits.
 * `-r` keeps newlines as LF, so an app without bracketed paste mode does not
 * receive each line as a separate submit. The text goes through stdin because
 * tmux rejects a command line over ~16KB.
 *
 * `-d` only deletes the buffer when the paste succeeds, so a failed paste
 * deletes it explicitly rather than leave the prompt on the server.
 */
async function pasteText(pane: AgentPane, text: string): Promise<boolean> {
	const {runner, target} = pane;
	const buffer = `pappardelle-send-${process.pid}`;
	if (
		!(await runSteps(pane, [
			{args: ['load-buffer', '-b', buffer, '-'], input: text},
		]))
	)
		return false;
	const r = await runner([
		'paste-buffer',
		'-p',
		'-d',
		'-r',
		'-b',
		buffer,
		'-t',
		target,
	]);
	if (r.error || r.status !== 0) {
		await runner(['delete-buffer', '-b', buffer]);
		return false;
	}

	return true;
}

async function pressEnter({runner, target}: AgentPane): Promise<boolean> {
	const r = await runner(['send-keys', '-t', target, 'Enter']);
	return !r.error && r.status === 0;
}

async function readAgentScreen({
	runner,
	target,
}: AgentPane): Promise<AgentScreen | null> {
	const r = await runner(['capture-pane', '-p', '-e', '-J', '-t', target]);
	if (r.error || r.status !== 0) return null;
	return parseAgentScreen(r.stdout, new Date());
}

// A send reads the agent's screen every 50 ms. A Codex session that has taken
// no prompt yet works through the clear keys at about 100 a second, 7.5-9 s
// for a forced send (pappardelle-hrdr), so up to 12 s for a box to read empty
// after them. For agy (AGY_CLEARED_POLLS, 2 s), if initial readline clear keys
// fail in vim normal mode, submit enters insert mode once and falls back to
// CLEARED_POLLS (12 s). A paste into an empty box showed within 100 ms; 3 s is
// margin. Then up to 2 s after each Enter for the text to leave. Even with the
// normal-mode fallback plus tmux calls between reads, a send's hold on the
// send lock stays under the 30 s after which another sender takes the lock over.
const SCREEN_POLL_MS = 50;
const CLEARED_POLLS = 240;
const AGY_CLEARED_POLLS = 40;
const PASTE_SHOWN_POLLS = 60;
const ENTER_TAKEN_POLLS = 40;
// The bead's report was that the key after a lost Enter submitted the text.
const ENTER_ATTEMPTS = 2;

/**
 * Read the agent's screen until `done` holds for it, at most `polls` times.
 * Counting reads rather than reading the clock keeps a test's instant sleep
 * from spinning.
 */
async function waitForScreen(
	pane: AgentPane,
	polls: number,
	done: (screen: AgentScreen) => boolean,
): Promise<AgentScreen | undefined> {
	for (let poll = 0; poll < polls; poll++) {
		if (poll > 0) await pane.sleep(SCREEN_POLL_MS);
		const screen = await readAgentScreen(pane);
		if (screen && done(screen)) return screen;
	}

	return undefined;
}

/**
 * Paste `text` and press Enter. When the agent's input box can be read, a box
 * that needed clearing must read empty, out of shell mode, before the paste;
 * the pasted text must show there, the same over two reads, before Enter is
 * pressed; and it must leave after. If it stays, Enter is pressed once more.
 *
 * Enter is pressed again only when the read just before it shows the pasted
 * text still in the box, so a dialog the submit opened has had to appear
 * within one tmux round trip to take that Enter.
 */
async function submit(
	pane: AgentPane,
	text: string,
	before: AgentScreen,
): Promise<'sent' | 'unsubmitted' | 'failed'> {
	const watched = before.composer !== null;
	const clear = before.composer !== '' || before.shellMode;
	const agy = Boolean(before.agyComposer);
	if (!(await prepareComposer(pane, {clear, agy}))) return 'failed';
	if (watched && clear) {
		const polls = agy ? AGY_CLEARED_POLLS : CLEARED_POLLS;
		let cleared = await waitForScreen(
			pane,
			polls,
			screen => screen.composer === '' && !screen.shellMode,
		);
		if (!cleared && agy) {
			// Agy's vim normal mode ignores readline clear keys without showing a
			// mode label, so only a draft that survived them gets `i` + re-clear.
			const current = await readAgentScreen(pane);
			if (current?.agyComposer && current.composer) {
				if (
					!(await prepareComposer(pane, {
						clear: true,
						agy: true,
						enterInsert: true,
					}))
				)
					return 'failed';
				cleared = await waitForScreen(
					pane,
					CLEARED_POLLS,
					screen => screen.composer === '' && !screen.shellMode,
				);
			}
		}

		if (!cleared) return 'failed';
	}

	if (!(await pasteText(pane, text))) return 'failed';
	if (!watched) return (await pressEnter(pane)) ? 'sent' : 'failed';
	// A long paste can be drawn over several reads.
	let previous: string | null = null;
	const shown = await waitForScreen(pane, PASTE_SHOWN_POLLS, ({composer}) => {
		const settled = Boolean(composer) && composer === previous;
		previous = composer;
		return settled;
	});
	// Unseen, the text may not be in the box at all, and Enter could land on
	// whatever took its place.
	if (!shown) return 'failed';
	for (let attempt = 0; attempt < ENTER_ATTEMPTS; attempt++) {
		if (!(await pressEnter(pane))) return 'failed';
		const taken = await waitForScreen(
			pane,
			ENTER_TAKEN_POLLS,
			({composer}) => composer !== shown.composer,
		);
		if (taken) return 'sent';
	}

	return 'unsubmitted';
}

/**
 * Resolve a per-issue session name to a `send-keys` target on the inner socket.
 * `=` forces an exact match, so `STA-1` never falls through to `STA-12` by prefix.
 */
export async function resolveInnerSessionTarget(
	sessionName: string,
	runner: SendTmuxRunner = defaultInnerSendRunner,
): Promise<string | null> {
	const result = await runner(['list-sessions', '-F', '#{session_name}']);
	if (result.error || result.status !== 0) return null;
	const live = result.stdout.trim().split('\n');
	return live.includes(sessionName) ? exactSessionTarget(sessionName) : null;
}

/** `resolveInnerSessionTarget` for the CLI verbs, which run tmux synchronously. */
export function resolveInnerSessionTargetSync(
	sessionName: string,
	runner: OuterTmuxRunner = defaultInnerTmuxRunner,
): string | null {
	const result = runner(['list-sessions', '-F', '#{session_name}']);
	if (result.error || result.status !== 0) return null;
	const live = result.stdout.trim().split('\n');
	return live.includes(sessionName) ? exactSessionTarget(sessionName) : null;
}

export type SendToSpaceAgentResult =
	| 'sent'
	| 'draft'
	| 'prompt'
	| 'no-session'
	| 'busy'
	/** The text showed in the input box and was still there after two Enters. */
	| 'unsubmitted'
	| 'failed';

/**
 * Why the agent's screen stops a send. A permission prompt or question takes
 * the keys as an answer, which must go through `pappardelle answer` and its
 * policy. Text typed into the agent's input box would be cleared by the send.
 */
function sendBlocker(
	screen: AgentScreen,
	force: boolean,
): 'draft' | 'prompt' | null {
	if (
		screen.permission ||
		screen.question ||
		screen.codexDialog ||
		screen.agyDialog
	)
		return 'prompt';
	return screen.composer && !force ? 'draft' : null;
}

type SnapshotReader = (
	key: string,
	pane: StatusPane,
) => Promise<ProgramStatusSnapshot | null>;

/**
 * OSC fallback for prompts the screen parser didn't recognise: when the agent
 * reports OSC `blocked` (permission, question, auth), refuse sends and
 * non-Escape keys so an unparsed prompt is never answered by accident.
 * Agy's non-modal `Approve plan` artifact banner stays open to sends.
 */
async function isOscBlockedPrompt(
	issueKey: string,
	session: string,
	screen: AgentScreen,
	{
		runner,
		readSnapshot,
	}: {
		runner: SendTmuxRunner;
		readSnapshot?: SnapshotReader;
	},
): Promise<boolean> {
	const reader: SnapshotReader | null =
		readSnapshot ??
		(tmuxStateBound()
			? async (key: string, pane: StatusPane) => programStatus().read(key, pane)
			: null);
	if (!reader) return false;
	const listing = await runner([
		'list-panes',
		'-s',
		'-t',
		exactSessionTarget(session),
		'-F',
		AGENT_PANE_FORMAT,
	]);
	if (listing.error || listing.status !== 0) return false;
	const pane = statusPaneOf(
		listing.stdout.split('\n').filter(Boolean),
		statusSocket(),
	);
	if (!pane) return false;
	const snapshot = await reader(issueKey, pane);
	if (!snapshot?.authoritative) return false;
	const status = snapshot.info;
	if (status.status !== 'blocked') return false;
	// Agy modal prompts hide the `>` composer; an open composer without an inline
	// approval banner means OSC `blocked` is either the non-modal artifact strip
	// or has not cleared yet after a deny.
	if (screen.agyComposer && !screen.agyComposer.inlineApproval) return false;
	return true;
}

/**
 * Submit `text` as a prompt to the agent session of a space.
 * Backs `pappardelle send`, which the sous-chef skill relays through.
 */
export async function sendToSpaceAgent(
	issueKey: string,
	text: string,
	options: {
		runner?: SendTmuxRunner;
		lockDir?: string;
		lockTimeoutMs?: number;
		/** Send over a draft in the input box. Never over a prompt. */
		force?: boolean;
		sleep?: (ms: number) => Promise<void>;
		readSnapshot?: SnapshotReader;
	} = {},
): Promise<SendToSpaceAgentResult> {
	const runner = options.runner ?? defaultInnerSendRunner;
	if (usesHerdrCore()) {
		return sendToHerdrAgent(issueKey, text, {force: options.force});
	}

	const session = spaceSessionNames(issueKey)?.agent;
	if (!session) return 'no-session';
	const target = await resolveInnerSessionTarget(session, runner);
	if (!target) return 'no-session';
	try {
		return await withSendLock(
			session,
			async () => {
				// Checked under the lock, so no other send changes the screen
				// between the check and the paste.
				const pane = {runner, target, sleep: options.sleep ?? delay};
				const screen = await readAgentScreen(pane);
				// Unread, the screen may hold a prompt the keys would answer.
				if (!screen) return 'failed';
				const blocker = sendBlocker(screen, options.force ?? false);
				if (blocker === 'prompt') return 'prompt';
				if (
					await isOscBlockedPrompt(issueKey, session, screen, {
						runner,
						readSnapshot: options.readSnapshot,
					})
				)
					return 'prompt';
				if (blocker) return blocker;
				return submit(pane, text, screen);
			},
			{dir: options.lockDir, timeoutMs: options.lockTimeoutMs},
		);
	} catch (error) {
		if (error instanceof SendLockTimeout) return 'busy';
		log.error(`Send to ${session} failed`, error as Error);
		return 'failed';
	}
}

// Pause between an injected Escape and the key after it so agy's terminal
// parser finishes decoding bare Escape before reading the next sequence.
const AGY_KEY_SETTLE_MS = 80;

export function sleepSync(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Adapt supervisor key presses for agy's vim insert mode and announcement
 * banner. In vim insert mode a single Escape only leaves insert mode while a
 * turn keeps running, and Shift-Tab is ignored until insert mode and the
 * `esc to dismiss` banner are cleared (only while idle, so Shift-Tab never
 * cancels a running turn).
 */
function adaptAgySupervisorKeys(
	keys: readonly string[],
	agy: AgyComposerState,
): {keys: string[]; settleAfterEscape: boolean} {
	if (
		keys.length === 1 &&
		keys[0] === 'Escape' &&
		agy.vimInsert &&
		agy.working
	) {
		return {keys: ['Escape', 'Escape'], settleAfterEscape: true};
	}

	const normalized = keys.map(key => (key === 'S-Tab' ? 'BTab' : key));
	const firstShiftTab = normalized.indexOf('BTab');
	if (firstShiftTab === -1) return {keys: normalized, settleAfterEscape: false};

	let leadingEscapes = 0;
	for (let index = firstShiftTab - 1; index >= 0; index--) {
		if (normalized[index] === 'Escape') leadingEscapes++;
		else break;
	}

	const neededEscapes = agy.working
		? 0
		: (agy.vimInsert ? 1 : 0) + (agy.announcementBanner ? 1 : 0);
	const extraEscapes = Math.max(0, neededEscapes - leadingEscapes);
	return {
		keys: [
			...normalized.slice(0, firstShiftTab),
			...Array.from({length: extraEscapes}, () => 'Escape'),
			...normalized.slice(firstShiftTab),
		],
		settleAfterEscape: extraEscapes > 0 || leadingEscapes > 0,
	};
}

/**
 * Press tmux key names such as Escape or S-Tab in a space's agent session,
 * in order. Nothing is cleared or submitted around them, so a keybinding
 * reaches the TUI exactly as if the user pressed it.
 */
export async function sendKeysToSpaceAgent(
	issueKey: string,
	keys: readonly string[],
	options: {
		runner?: OuterTmuxRunner;
		/** Set by `pappardelle answer`, which has already checked the prompt. */
		answering?: boolean;
		/** Type each entry as text rather than as a key name such as Enter. */
		literal?: boolean;
		/** Override the pause between injected Escape keys in tests. */
		pause?: (ms: number) => void;
		readSnapshot?: SnapshotReader;
	} = {},
): Promise<SendToSpaceAgentResult> {
	const runner = options.runner ?? defaultInnerTmuxRunner;
	if (usesHerdrCore()) {
		return sendKeysToHerdrAgentSync(issueKey, keys);
	}

	const session = spaceSessionNames(issueKey)?.agent;
	const target = session && resolveInnerSessionTargetSync(session, runner);
	if (!target) return 'no-session';
	let effectiveKeys: readonly string[] = keys;
	let settleAfterEscape = false;
	// A key such as 1 or Enter answers a prompt, which only `answer` may do
	// under its policy. Escape declines a Claude prompt, so it stays open to
	// anyone, but on a folder-trust dialog it can quit the agent.
	if (!options.answering) {
		const screen = runner(['capture-pane', '-p', '-e', '-J', '-t', target]);
		if (screen.error || screen.status !== 0) return 'failed';
		const parsed = parseAgentScreen(screen.stdout ?? '', new Date());
		if (parsed.codexDialog || parsed.agyDialog === 'trust') return 'prompt';
		const answers = keys.some(key => key !== 'Escape');
		if (
			answers &&
			(parsed.permission ||
				parsed.question ||
				parsed.agyDialog ||
				(await isOscBlockedPrompt(issueKey, session, parsed, {
					runner,
					readSnapshot: options.readSnapshot,
				})))
		)
			return 'prompt';
		if (!options.literal && parsed.agyComposer) {
			const adapted = adaptAgySupervisorKeys(keys, parsed.agyComposer);
			effectiveKeys = adapted.keys;
			settleAfterEscape = adapted.settleAfterEscape;
		}
	} else {
		settleAfterEscape = !options.literal;
	}

	const pause = options.pause ?? sleepSync;
	for (let index = 0; index < effectiveKeys.length; index++) {
		const key = effectiveKeys[index]!;
		const r = runner([
			'send-keys',
			...(options.literal ? ['-l'] : []),
			'-t',
			target,
			// Typed text can start with a dash.
			'--',
			key,
		]);
		if (r.error || r.status !== 0) return 'failed';
		if (
			settleAfterEscape &&
			key === 'Escape' &&
			index < effectiveKeys.length - 1
		) {
			pause(AGY_KEY_SETTLE_MS);
		}
	}

	return 'sent';
}

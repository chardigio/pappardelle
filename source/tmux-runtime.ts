// The tmux runtime: a space's agent and companion as sessions on the inner
// tmux server, answering through the port's outcomes.

import {setTimeout as delay} from 'node:timers/promises';
import type {
	Capture,
	LiveSpaces,
	MaintenanceOutcome,
	SpaceRef,
	TerminalRuntime,
} from './backend-port.ts';
import type {SpaceIdentityDao} from './space-identity.ts';
import {
	cleanupOrphanedInnerSessions,
	cleanupOrphanedOuterSessions,
	ensureAgentSession,
	ensureCompanionSession,
	killSpaceSessions,
	liveInnerSessions,
	migrateLegacyAgentSessions,
	sharedSessionListingRunner,
	tmuxFailure,
	type AsyncTmuxRunner,
	type OuterTmuxRunner,
} from './tmux.ts';
import {
	resolveInnerSessionTargetSync,
	sendKeysToSpaceAgent,
	sendToSpaceAgent,
} from './tmux-send.ts';

export type TmuxRunners = {
	/** The inner server, where every space's sessions run. */
	inner: OuterTmuxRunner;
	/** The default server, where a pre-inner-socket Pappardelle left sessions. */
	outer: OuterTmuxRunner;
	/** The inner server without blocking; tmux.ts's own runner when absent. */
	run?: AsyncTmuxRunner;
};

export type TmuxRuntimeDeps = {
	identities: Pick<SpaceIdentityDao, 'get' | 'list'>;
	runners: TmuxRunners;
	sleep?: (ms: number) => Promise<void>;
};

// A window nobody is viewing keeps the size of whatever last showed it: a
// phone's, or for one never shown the agent viewer's size when it was created
// (tmux's 80x24 if no rail had laid out since the inner server started). The
// agent draws a dialog only within it, on the alternate screen with no
// scrollback to read the rest from, so a question with a few described
// options loses its top. Before a read, a window no client shows grows to at
// least this, and the next client to show it sizes it to itself again.
export const READ_WINDOW = {columns: 120, rows: 60};
// Claude redraws within about 35 ms of a resize.
const REDRAW_MS = 200;

function tmuxOut(runner: OuterTmuxRunner, args: string[]): string | null {
	const result = runner(args);
	return result.error || result.status !== 0 ? null : result.stdout;
}

async function growUnviewedWindow(
	target: string,
	runner: OuterTmuxRunner,
	sleep: (ms: number) => Promise<void>,
): Promise<void> {
	const [attached, columns, rows] = (
		tmuxOut(runner, [
			'display-message',
			'-p',
			'-t',
			target,
			'#{session_attached} #{window_width} #{window_height}',
		]) ?? ''
	)
		.trim()
		.split(' ')
		.map(Number);
	if (
		attached !== 0 ||
		columns === undefined ||
		rows === undefined ||
		(columns >= READ_WINDOW.columns && rows >= READ_WINDOW.rows)
	)
		return;
	const resized = runner([
		'resize-window',
		'-t',
		target,
		'-x',
		String(Math.max(columns, READ_WINDOW.columns)),
		'-y',
		String(Math.max(rows, READ_WINDOW.rows)),
		';',
		// resize-window pins the window at its size; unset, it follows the
		// next client that shows it.
		'set-option',
		'-wu',
		'-t',
		target,
		'window-size',
	]);
	if (!resized.error && resized.status === 0) await sleep(REDRAW_MS);
}

export function tmuxRuntime(deps: TmuxRuntimeDeps): TerminalRuntime {
	const {identities, runners} = deps;
	const sleep = deps.sleep ?? delay;
	let migrated = false;
	// Startup migrates, then reaps; a listing the migration left unchanged
	// serves the reap too.
	let startupListing: OuterTmuxRunner | undefined;

	// A legacy `claude-` session is renamed before anything addresses the
	// agent by its `agent-` name, so a send from a CLI verb run before the TUI
	// restarted still finds it.
	const migrateOnce = (repo: string) => {
		if (migrated) return;
		migrated = true;
		migrateLegacyAgentSessions(repo, runners.inner);
	};

	const agentTarget = (space: SpaceRef): string | null => {
		migrateOnce(space.repo);
		const lookup = identities.get(space.key);
		if (lookup.kind !== 'identity') return null;
		return resolveInnerSessionTargetSync(
			lookup.identity.tmux.agentSession,
			runners.inner,
		);
	};

	return {
		async ensureAgent(space, start) {
			return ensureAgentSession(space.key, start, runners.run);
		},

		async ensureCompanion(space, start) {
			return ensureCompanionSession(space.key, start, runners.run);
		},

		async kill(space) {
			return killSpaceSessions(space.key, {run: runners.run});
		},

		async liveSpaces(): Promise<LiveSpaces> {
			const live = liveInnerSessions(runners.inner);
			if (!live) {
				return {kind: 'unavailable', reason: 'tmux did not list its sessions'};
			}

			const listed = identities.list();
			if (listed.kind === 'unreadable') {
				return {
					kind: 'unavailable',
					reason: `could not read the stored session names: ${String(listed.error)}`,
				};
			}

			return {
				kind: 'live',
				keys: new Set(
					listed.identities
						.filter(
							identity =>
								live.has(identity.tmux.agentSession) ||
								live.has(identity.tmux.companionSession),
						)
						.map(identity => identity.key),
				),
			};
		},

		async migrate(repo): Promise<MaintenanceOutcome> {
			// tmux cannot move a session between servers, so what a
			// pre-inner-socket run left on the default server is dropped and
			// started again on the inner one.
			const cleared = cleanupOrphanedOuterSessions(repo, runners.outer);
			migrated = true;
			startupListing = sharedSessionListingRunner(runners.inner);
			const renamed = migrateLegacyAgentSessions(repo, startupListing);
			return {kind: 'done', changed: cleared + renamed};
		},

		async reap(repo, keep): Promise<MaintenanceOutcome> {
			const runner = startupListing ?? runners.inner;
			startupListing = undefined;
			const listed = identities.list();
			if (listed.kind === 'unreadable') {
				return {
					kind: 'unavailable',
					reason: `could not read the stored session names: ${String(listed.error)}`,
				};
			}

			const kept = listed.identities.filter(identity => keep.has(identity.key));
			// A kept space whose names are unknown would lose its sessions.
			const unnamed = [...keep].filter(
				key => !kept.some(identity => identity.key === key),
			);
			if (unnamed.length > 0) {
				return {
					kind: 'unavailable',
					reason: `no stored session names for ${unnamed.join(', ')}`,
				};
			}

			const names = new Set(
				kept.flatMap(identity => [
					identity.tmux.agentSession,
					identity.tmux.companionSession,
				]),
			);
			return {
				kind: 'done',
				changed: cleanupOrphanedInnerSessions(
					{names, keys: keep},
					repo,
					runner,
				),
			};
		},

		async capture(space, lines): Promise<Capture> {
			const target = agentTarget(space);
			if (!target) return {kind: 'no-session'};
			await growUnviewedWindow(target, runners.inner, sleep);
			const captured = runners.inner([
				'capture-pane',
				'-p',
				'-e',
				'-J',
				'-S',
				`-${lines}`,
				'-t',
				target,
			]);
			if (captured.error || captured.status !== 0) {
				return {kind: 'unavailable', reason: tmuxFailure(captured)};
			}

			return {kind: 'screen', text: captured.stdout, styled: true};
		},

		detachedEnv() {
			return {};
		},

		async sendPrompt(space, text, {force}) {
			migrateOnce(space.repo);
			return sendToSpaceAgent(space.key, text, {force});
		},

		async sendKeys(space, keys, options) {
			migrateOnce(space.repo);
			return sendKeysToSpaceAgent(space.key, keys, {
				...options,
				runner: runners.inner,
			});
		},
	};
}

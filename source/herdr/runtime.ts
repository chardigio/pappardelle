// The herdr-core runtime: a space's agent and companion as hc terminals,
// shared by the `herdr` and `herdr-app` backends, which differ only in how
// they show them.

import type {LiveSpaces, TerminalRuntime} from '../backend-port.ts';
import {
	captureHerdrAgent,
	sendKeysToHerdrAgentSync,
	sendToHerdrAgent,
} from './agent-input.ts';
import {describeFailure} from './failure.ts';
import {
	cleanupOrphanedHerdrTerminals,
	ensureHerdrAgentSession,
	ensureHerdrCompanionSession,
	killHerdrSpaceSessions,
	sessionNames,
} from './sessions.ts';
import {
	findTerminalsByLabels,
	KIND_LABEL,
	REPO_LABEL,
	SPACE_LABEL,
	type Core,
} from './terminals.ts';

/** Where the core is, as `hc` resolves it, for a process started later. */
export type CoreAddress = {socket: string; session: string; stateHome: string};

export function herdrRuntime(deps: {
	core: Core;
	address: CoreAddress;
}): TerminalRuntime {
	const {core, address} = deps;
	return {
		async ensureAgent(space, start) {
			return ensureHerdrAgentSession(space, start, core);
		},

		async ensureCompanion(space, start) {
			return ensureHerdrCompanionSession(space, start, core);
		},

		async kill(space) {
			return killHerdrSpaceSessions(space.key, space.repo, core);
		},

		async liveSpaces(repo): Promise<LiveSpaces> {
			const listed = await findTerminalsByLabels(
				{[REPO_LABEL]: repo},
				{all: false},
				core,
			);
			if (!listed.ok) {
				return {kind: 'unavailable', reason: describeFailure(listed.failure)};
			}

			const keys = new Set<string>();
			for (const terminal of listed.value) {
				const kind = terminal.labels[KIND_LABEL];
				const key = terminal.labels[SPACE_LABEL];
				if (key && (kind === 'agent' || kind === 'companion')) keys.add(key);
			}

			return {kind: 'live', keys};
		},

		// Every hc terminal has had its current name from the start.
		async migrate() {
			return {kind: 'done', changed: 0};
		},

		async reap(repo, keep) {
			return cleanupOrphanedHerdrTerminals(repo, keep, core);
		},

		async capture(space, lines) {
			return captureHerdrAgent(
				sessionNames(space.key, space.repo).agent,
				lines,
				core,
			);
		},

		detachedEnv() {
			return {
				HC_SOCKET: address.socket,
				HC_SESSION: address.session,
				XDG_STATE_HOME: address.stateHome,
			};
		},

		async sendPrompt(space, text, {force}) {
			return sendToHerdrAgent(space.key, text, {
				repoName: space.repo,
				force,
				core,
			});
		},

		async sendKeys(space, keys) {
			return sendKeysToHerdrAgentSync(space.key, keys, {repoName: space.repo});
		},
	};
}

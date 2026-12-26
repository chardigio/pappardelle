import type {
	AgentPrompts,
	PromptReply,
	ReplyOutcome,
} from '../../source/agent-prompts.ts';
import type {PendingPrompt} from '../../source/pending-prompt.ts';
import type {SuperviseDeps} from '../../source/supervise-command.ts';
import {tmuxRailTools} from '../../source/tmux-rail-tools.ts';
import {tmuxRuntime} from '../../source/tmux-runtime.ts';
import type {SuperviseEntry} from '../../source/supervise-log.ts';
import type {ProgramStatusDao} from '../../source/program-status-monitor.ts';
import type {SpaceIdentityDao} from '../../source/space-identity.ts';
import type {OuterTmuxRunner} from '../../source/tmux.ts';
import {memoryRelays} from './memory-relays.ts';
import {idowIdentities, spacesNamedBy} from './state.ts';
import {innerServerOver} from './tmux-command-list.ts';
import {OUTSIDE_TMUX, readStatus} from './tmux-status.ts';
import {unreachable} from './unreachable.ts';

/**
 * Supervise deps for repo `repo` with one space, STA-1, whose agent is
 * unknown to the hooks, called by main with no space under a parent. A dep
 * the test does not pass fails the test when called, so each test states what
 * its command reads. `identities` and `readSnapshot` are what the runtime
 * reads the agents' names and reports from.
 */
export function superviseDeps(
	options: Partial<SuperviseDeps> & {
		identities?: Pick<SpaceIdentityDao, 'get' | 'list'>;
		readSnapshot?: ProgramStatusDao['read'];
		/** The inner tmux server the runtime reaches. */
		runner?: OuterTmuxRunner;
	} = {},
): {
	deps: SuperviseDeps;
	logged: SuperviseEntry[];
	out: string[];
	err: string[];
} {
	const logged: SuperviseEntry[] = [];
	const out: string[] = [];
	const err: string[] = [];
	const {
		identities: givenIdentities,
		readSnapshot,
		runner: givenRunner,
		...overrides
	} = options;
	const identities = givenIdentities ?? idowIdentities('repo', () => ['STA-1']);
	const runner: OuterTmuxRunner =
		givenRunner ?? (() => unreachable('runner is not stubbed'));
	const deps: SuperviseDeps = {
		repo: () => 'repo',
		followConfig: () => () => {},
		resolveKey: async raw => raw,
		hookKey: async key => key,
		readHook: async () => ({status: 'unknown'}),
		// No agent on record: prompts are read from the screen.
		prompts: async () => ({
			read: async () => ({kind: 'none'}),
			answer: async () => ({kind: 'untracked'}),
			reply: null,
		}),
		// The agent's screen is read through the runtime, over the same tmux.
		runtime: tmuxRuntime({
			spaces: spacesNamedBy(identities),
			runners: {
				inner: innerServerOver(runner),
				outer: () => unreachable('supervise never reaches the default server'),
			},
			place: OUTSIDE_TMUX,
			status: readStatus({
				runner,
				read:
					readSnapshot ??
					(async () => unreachable('readSnapshot is not stubbed')),
			}),
			sleep: async () => undefined,
		}),
		backend: 'tmux',
		railTools: tmuxRailTools({
			server: () => ({status: 1, stdout: ''}),
			restart: () => unreachable('supervise never restarts the rail'),
			now: () => new Date(2026, 10, 9, 12, 0),
			async sleep() {},
		}),
		now: () => new Date(2026, 10, 9, 12, 0),
		async sleep() {},
		async waitForStatusChange() {},
		stopStatusWatch() {},
		send: async () => 'sent',
		isPartnerAgent: async () => false,
		messageSender: async key => key,
		messageChannel: async () => null,
		sendKeys: async () => 'sent',
		typeText: async () => 'sent',
		classify: () => unreachable('classify is not stubbed'),
		policy: () => unreachable('policy is not stubbed'),
		store: () => unreachable('store is not stubbed'),
		holds: () => unreachable('holds is not stubbed'),
		newHoldId: () => unreachable('newHoldId is not stubbed'),
		relays: (() => {
			const relays = memoryRelays();
			return () => relays;
		})(),
		newRelayGroup: () => 'r1',
		spawnRelayWatch: () => unreachable('spawnRelayWatch is not stubbed'),
		timers: () => unreachable('timers is not stubbed'),
		withAnswerLock: async (_key, task) => task(),
		caller: {kind: 'space', key: 'main'},
		moves: () => unreachable('moves is not stubbed'),
		sousChefMode: () => false,
		reportToSousChef: async () =>
			unreachable('reportToSousChef is not stubbed'),
		stations: () => ({
			kind: 'stations',
			stations: {open: new Set(), starting: new Set(), parents: new Map()},
		}),
		wakeLoopRuns: () => unreachable('wakeLoopRuns is not stubbed'),
		takeWakeLoopLock: () => unreachable('takeWakeLoopLock is not stubbed'),
		logger: {
			info: () => unreachable('logger.info is not stubbed'),
			warn: () => unreachable('logger.warn is not stubbed'),
		},
		readStdin: async () => undefined,
		followStdin: () => unreachable('followStdin is not stubbed'),
		config: () => null,
		observeConfig: () => () => {},
		onStop: () => unreachable('onStop is not stubbed'),
		openAutomationRecords: () =>
			unreachable('openAutomationRecords is not stubbed'),
		mainRoot: () => '/main',
		scriptBaseEnv: () => ({}),
		postToSession: null,
		out: text => out.push(text),
		err: text => err.push(text),
		async log(_repo, _caller, entry) {
			logged.push(entry);
		},
		...overrides,
	};
	return {deps, logged, out, err};
}

/**
 * An agent that has `prompt` pending and takes replies to it, answering each
 * with `outcome`; `replies` are what it was sent.
 */
export function agentWithPrompt(
	prompt: PendingPrompt,
	outcome?: ReplyOutcome,
): {prompts: AgentPrompts; replies: PromptReply[]} {
	const replies: PromptReply[] = [];
	return {
		prompts: {
			read: async () => ({kind: 'prompt', prompt}),
			answer: async () => ({kind: 'untracked'}),
			async reply(_prompt, reply) {
				replies.push(reply);
				return outcome ?? {kind: 'replied'};
			},
		},
		replies,
	};
}

// Keeps the running partner agents in step with `agents:` as the config
// and the spaces change under a running TUI.

import {agentRuns, isShellCommand} from './agent-state.ts';
import type {AgentListing, KillOutcome, Unavailable} from './backend-port.ts';
import type {PappardelleConfig} from './config.ts';
import {errorMessage} from './error-message.ts';
import {createLogger} from './logger.ts';
import {heldPartners, partnerLaunchKey} from './partner-agents.ts';
import type {StationsLookup} from './space-parents-sqlite.ts';
import type {StartReason} from './automation-delivery.ts';
import {childrenOf} from './station.ts';

const log = createLogger('partners');

export type PartnerReconcileDeps = {
	repoName: string;
	readStations: () => StationsLookup;
	/** Every agent of the repo that runs, listed now. */
	agents: () => Promise<AgentListing>;
	closeSessions: (key: string) => Promise<KillOutcome>;
	/** `relaunch` ends an agent back at its shell and starts it again, leaving its companion. */
	startSessions: (key: string, options?: {relaunch: true}) => Promise<void>;
	/** Drop the partner's recorded conversation, so its next start is fresh and runs its first prompt. */
	forgetConversation: (key: string) => Promise<void>;
	/** A line for the rail, and taking one down once it is no longer true. */
	raise: (line: string) => void;
	dismiss: (line: string) => void;
	/** A partner that is in `agents:` again or for the first time. */
	added: (key: string) => void;
	now: () => number;
	home?: string;
};

/** How long a started partner may take before its agent can be seen running. */
export const LAUNCH_MS = 30_000;

/**
 * `retry`: something is left to do that no change of the config or the
 * spaces will announce, so the reconcile has to be run again.
 */
export type PartnerReconcileOutcome = 'settled' | 'retry';

type PartnerRunState =
	| {kind: 'up'}
	/** With when its terminal was made, null when it has none. */
	| {kind: 'down'; startedAtMs: number | null}
	| Unavailable;

function partnerRunState(listing: AgentListing, name: string): PartnerRunState {
	if (listing.kind === 'unavailable') return listing;
	const facts = listing.facts.get(name);
	// A shell in front means the agent is gone, mark or no mark.
	return facts &&
		agentRuns(facts) &&
		!facts.reported?.exited &&
		facts.currentCommand !== null &&
		!isShellCommand(facts.currentCommand)
		? {kind: 'up'}
		: {kind: 'down', startedAtMs: facts?.startedAtMs ?? null};
}

export function heldLine(name: string): string {
	return `${name} was removed from agents: and closes after its children`;
}

export function closedLine(name: string): string {
	return `${name} closed: it has no open child spaces left`;
}

export class PartnerReconciler {
	private config: PappardelleConfig | null;
	private held = new Set<string>();
	/** Partners whose close was begun and not seen through, which may have ended their agent. */
	private readonly unclosed = new Set<string>();
	/** The config a partner still runs on, while a later one is not applied to it. */
	private readonly behind = new Map<string, PappardelleConfig>();
	/**
	 * The config a held partner still runs on, until its close is begun or it
	 * is added back. One without its entry when it was already held as this
	 * process started, so what it runs on isn't known.
	 */
	private readonly ranOn = new Map<string, PappardelleConfig>();
	/** Why a partner could not be read or closed, so a retry says it once. */
	private readonly failures = new Map<string, string>();
	private readonly startedAt = new Map<string, number>();
	private queue: Promise<void> = Promise.resolve();

	constructor(
		private readonly deps: PartnerReconcileDeps,
		config: PappardelleConfig | null,
	) {
		this.config = config;
	}

	/**
	 * Close the partners taken out of `agents:` once no child holds them,
	 * start the launched ones added to it, restart the running ones whose
	 * launch changed, start a running one fresh whose first prompt changed
	 * (a stopped one starts fresh when next started), and say when one is
	 * held. A closed partner's conversation goes with it, so one added back
	 * starts fresh. One added back while it was held keeps its conversation and
	 * runs its new entry, stopped or not. A partner that can't be read or
	 * closed is left for the next call.
	 * Calls run one after another, each comparing a partner with the config
	 * last applied to it.
	 */
	async reconcile(
		config: PappardelleConfig | null,
	): Promise<PartnerReconcileOutcome> {
		const run = this.queue.then(async () => this.step(config));
		this.queue = run.then(() => undefined).catch(() => undefined);
		return run;
	}

	/**
	 * Starts a launched partner whose agent isn't running, for its automations'
	 * output or because a restart took it down. One a restart left up is
	 * started too, for a companion it may have lost. Run in turn with the
	 * reconciles, so a partner removed meanwhile is never started again.
	 */
	async ensureRunning(
		name: string,
		why: StartReason | 'restarted',
	): Promise<void> {
		const run = this.queue.then(async () => {
			const agent = this.config?.agents?.[name];
			if (!agent || agent.attach || this.held.has(name)) return;
			if (
				why === 'no-session' &&
				partnerRunState(await this.deps.agents(), name).kind === 'up'
			)
				return;
			log.info(
				why === 'restarted'
					? `Starting partner ${name} again after its programs restarted`
					: `Starting partner ${name} for its automations: ${why}`,
			);
			await this.start(name, why === 'exited' ? {relaunch: true} : undefined);
		});
		this.queue = run.catch(() => undefined);
		return run;
	}

	private async start(name: string, options?: {relaunch: true}): Promise<void> {
		await this.deps.startSessions(name, options);
		this.startedAt.set(name, this.deps.now());
	}

	private launching(startedAt: number | null | undefined): boolean {
		return (
			typeof startedAt === 'number' && this.deps.now() - startedAt < LAUNCH_MS
		);
	}

	/**
	 * Whether a changed launch restarts the partner. One started a moment ago,
	 * by anyone, counts as up: until its agent is, it has no terminal, or one
	 * with a shell in front, as a stopped partner does. So does one that was up
	 * when a close of it was begun.
	 */
	private async launchState(name: string): Promise<PartnerRunState> {
		if (this.unclosed.has(name) || this.launching(this.startedAt.get(name)))
			return {kind: 'up'};
		const state = partnerRunState(await this.deps.agents(), name);
		return state.kind === 'down' && this.launching(state.startedAtMs)
			? {kind: 'up'}
			: state;
	}

	private failed(name: string, line: string): void {
		const said = this.failures.get(name);
		if (said === line) return;
		if (said !== undefined) this.deps.dismiss(said);
		this.failures.set(name, line);
		log.warn(line);
	}

	private unread(name: string, {reason}: Unavailable): false {
		this.failed(
			name,
			`Could not tell whether partner ${name} runs, so its edit waits: ${reason}`,
		);
		return false;
	}

	/** Takes back what was kept and said about a partner that could not be read or closed. */
	private recovered(name: string): void {
		this.unclosed.delete(name);
		const line = this.failures.get(name);
		if (line === undefined) return;
		this.failures.delete(name);
		this.deps.dismiss(line);
	}

	private async close(name: string): Promise<boolean> {
		this.unclosed.add(name);
		const closed = await this.deps.closeSessions(name);
		if (closed.kind === 'killed') return true;
		this.failed(name, `Could not close partner ${name}: ${closed.reason}`);
		return false;
	}

	/** False when a closed partner's conversation could not be dropped, so its close isn't finished. */
	private async forget(name: string): Promise<boolean> {
		try {
			await this.deps.forgetConversation(name);
			return true;
		} catch (error) {
			this.failed(
				name,
				`Could not drop the conversation of partner ${name}: ${errorMessage(error)}`,
			);
			return false;
		}
	}

	private async step(
		next: PappardelleConfig | null,
	): Promise<PartnerReconcileOutcome> {
		const read = this.deps.readStations();
		if (read.kind === 'unreadable') {
			log.warn(
				'Left the partner agents as they are: the spaces could not be read',
				read.error instanceof Error ? read.error : undefined,
			);
			return 'retry';
		}

		const {stations} = read;
		const previous = this.config;
		this.config = next;
		const configured = new Set(Object.keys(next?.agents ?? {}));
		const held = new Set(heldPartners(next, stations));
		const gone = new Set(
			[
				...Object.keys(previous?.agents ?? {}),
				...this.held,
				...this.unclosed,
			].filter(name => !configured.has(name) && !held.has(name)),
		);
		// The start of a child that fails never opened a space, so no watch
		// hears it end.
		const childStarting = [...held].some(name =>
			childrenOf(stations, name).some(key => stations.starting.has(key)),
		);
		for (const name of held) {
			this.recovered(name);
			if (!this.held.has(name)) this.deps.raise(heldLine(name));
		}

		const wasHeld = this.held;
		this.held = held;
		for (const name of wasHeld)
			if (configured.has(name)) this.deps.dismiss(heldLine(name));
		for (const name of configured)
			if (!previous?.agents?.[name]) this.deps.added(name);

		for (const name of [...Object.keys(previous?.agents ?? {}), ...held]) {
			const ran = this.behind.get(name) ?? previous ?? next;
			if (ran && !configured.has(name) && !this.ranOn.has(name))
				this.ranOn.set(name, ran);
		}

		for (const name of gone) {
			log.info(`Closing partner ${name}: it is no longer in agents:`);
			this.ranOn.delete(name);
			const closed = (await this.close(name)) && (await this.forget(name));
			if (closed) this.recovered(name);

			if (!wasHeld.has(name)) continue;
			if (closed) {
				this.deps.dismiss(heldLine(name));
				this.deps.raise(closedLine(name));
			} else held.add(name);
		}

		for (const name of this.behind.keys())
			if (!configured.has(name)) this.behind.delete(name);
		// The first config the TUI reads adds nothing: its partners start when shown.
		if (previous && next) {
			for (const name of configured)
				if (!this.behind.has(name)) this.behind.set(name, previous);
			for (const name of configured)
				if (await this.apply(name, this.behind.get(name)!, next)) {
					this.behind.delete(name);
					this.ranOn.delete(name);
					this.recovered(name);
				}
		}

		return childStarting || this.unclosed.size > 0 || this.behind.size > 0
			? 'retry'
			: 'settled';
	}

	/** Brings a partner from `previous` to `next`. False when it could not be read or closed. */
	private async apply(
		name: string,
		previous: PappardelleConfig,
		next: PappardelleConfig,
	): Promise<boolean> {
		const agent = next.agents?.[name];
		const added = !previous.agents?.[name];
		// Undefined for a partner that is new, or was removed and not held.
		const ran = added ? this.ranOn.get(name) : previous;
		const was = ran?.agents?.[name];
		const attach = Boolean(was?.attach ?? agent?.attach);
		const newFirstPrompt =
			was !== undefined &&
			!attach &&
			agent?.initialization_command !== was.initialization_command;
		const launchKey = (config: PappardelleConfig) =>
			partnerLaunchKey(config, this.deps.repoName, name, this.deps.home);
		// Where what it runs on isn't known, only a viewer restarts: that
		// interrupts no turn.
		const newLaunch =
			ran !== undefined &&
			(was ? launchKey(ran) !== launchKey(next) : Boolean(agent?.attach));
		if (!this.unclosed.has(name) && !newFirstPrompt && !newLaunch) {
			if (added && !agent?.attach) {
				if (ran) {
					const listing = await this.deps.agents();
					if (listing.kind === 'unavailable') return this.unread(name, listing);
				} else await this.deps.forgetConversation(name);

				log.info(`Starting partner ${name}: it was added to agents:`);
				// One taken out may still have a session, with its agent back at the shell.
				await this.start(name, ran ? {relaunch: true} : undefined);
			}

			return true;
		}

		// An attach partner's viewer follows its target whether or not that
		// session is up yet, and an added partner is to run either way.
		const state = attach || added ? undefined : await this.launchState(name);
		const restarts = !state || state.kind === 'up';
		const done =
			state?.kind === 'unavailable'
				? this.unread(name, state)
				: !restarts || (await this.close(name));

		// Also when the edit has to wait: only this process knows it does, and
		// any start before then is to run the new first prompt.
		if (newFirstPrompt || !ran) await this.deps.forgetConversation(name);
		if (!done || !restarts) return done;
		if (newFirstPrompt)
			log.info(`Starting partner ${name} fresh: its first prompt changed`);
		else
			log.info(
				`Restarting partner ${name}: ${newLaunch ? 'its launch changed' : 'an earlier close of it was not finished'}`,
			);
		await this.start(name);
		return true;
	}
}

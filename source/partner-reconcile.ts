// Keeps the running partner agents in step with `agents:` as the config
// and the spaces change under a running TUI.

import type {PappardelleConfig} from './config.ts';
import {createLogger} from './logger.ts';
import {heldPartners, partnerLaunchKey} from './partner-agents.ts';
import type {StationsLookup} from './space-parents-sqlite.ts';
import type {StartReason} from './automation-delivery.ts';

const log = createLogger('partners');

export type PartnerReconcileDeps = {
	repoName: string;
	readStations: () => StationsLookup;
	/** Whether the partner's agent session is up. */
	agentRunning: (key: string) => Promise<boolean>;
	closeSessions: (key: string) => Promise<void>;
	/** `relaunch` ends an agent back at its shell and starts it again, leaving its companion. */
	startSessions: (key: string, options?: {relaunch: true}) => Promise<void>;
	/** Drop the partner's recorded conversation, so its next start is fresh and runs its first prompt. */
	forgetConversation: (key: string) => Promise<void>;
	/** A line for the rail, and taking one down once it is no longer true. */
	raise: (line: string) => void;
	dismiss: (line: string) => void;
	/** A partner that is in `agents:` again or for the first time. */
	added: (key: string) => void;
	home?: string;
};

export function heldLine(name: string): string {
	return `${name} was removed from agents: and closes after its children`;
}

export function closedLine(name: string): string {
	return `${name} closed: it has no open child spaces left`;
}

export class PartnerReconciler {
	private config: PappardelleConfig | null;
	private held = new Set<string>();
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
	 * (a stopped one starts fresh when next started), and say
	 * when one is held.
	 * Calls run one after another, each against the config the last one left.
	 */
	async reconcile(config: PappardelleConfig | null): Promise<void> {
		const run = this.queue.then(async () => this.step(config));
		this.queue = run.catch(() => undefined);
		return run;
	}

	/**
	 * Starts a launched partner whose agent isn't running, for its automations'
	 * output. Run in turn with the reconciles, so a partner removed meanwhile
	 * is never started again.
	 */
	async ensureRunning(name: string, why: StartReason): Promise<void> {
		const run = this.queue.then(async () => {
			const agent = this.config?.agents?.[name];
			if (!agent || agent.attach || this.held.has(name)) return;
			// An agent back at its shell still has its session, so it reads as running.
			if (why === 'no-session' && (await this.deps.agentRunning(name))) return;
			log.info(`Starting partner ${name} for its automations: ${why}`);
			await this.deps.startSessions(
				name,
				why === 'exited' ? {relaunch: true} : undefined,
			);
		});
		this.queue = run.catch(() => undefined);
		return run;
	}

	private async step(next: PappardelleConfig | null): Promise<void> {
		const read = this.deps.readStations();
		if (read.kind === 'unreadable') {
			log.warn(
				'Left the partner agents as they are: the spaces could not be read',
				read.error instanceof Error ? read.error : undefined,
			);
			return;
		}

		const previous = this.config;
		this.config = next;
		const configured = new Set(Object.keys(next?.agents ?? {}));
		const held = new Set(heldPartners(next, read.stations));
		const gone = [...Object.keys(previous?.agents ?? {}), ...this.held].filter(
			name => !configured.has(name) && !held.has(name),
		);
		for (const name of held)
			if (!this.held.has(name)) this.deps.raise(heldLine(name));
		const wasHeld = this.held;
		this.held = held;
		for (const name of wasHeld)
			if (!held.has(name)) this.deps.dismiss(heldLine(name));
		for (const name of configured)
			if (!previous?.agents?.[name]) this.deps.added(name);

		for (const name of new Set(gone)) {
			log.info(`Closing partner ${name}: it is no longer in agents:`);
			await this.deps.closeSessions(name);
			if (wasHeld.has(name)) this.deps.raise(closedLine(name));
		}

		// The first config the TUI reads adds nothing: its partners start when shown.
		if (!previous || !next) return;
		for (const name of configured) {
			const agent = next.agents?.[name];
			const was = previous.agents?.[name];
			if (!was) {
				if (!agent?.attach) {
					log.info(`Starting partner ${name}: it was added to agents:`);
					await this.deps.startSessions(name);
				}

				continue;
			}

			if (
				!agent?.attach &&
				!was.attach &&
				agent?.initialization_command !== was.initialization_command
			) {
				const running = await this.deps.agentRunning(name);
				if (running) await this.deps.closeSessions(name);
				await this.deps.forgetConversation(name);
				if (running) {
					log.info(`Starting partner ${name} fresh: its first prompt changed`);
					await this.deps.startSessions(name);
				}

				continue;
			}

			const before = partnerLaunchKey(
				previous,
				this.deps.repoName,
				name,
				this.deps.home,
			);
			const after = partnerLaunchKey(
				next,
				this.deps.repoName,
				name,
				this.deps.home,
			);
			if (before === after) continue;
			// An attach partner's viewer follows its target whether or not that
			// session is up yet.
			const attach = Boolean(was.attach ?? agent?.attach);
			if (!attach && !(await this.deps.agentRunning(name))) continue;
			log.info(`Restarting partner ${name}: its launch changed`);
			await this.deps.closeSessions(name);
			await this.deps.startSessions(name);
		}
	}
}

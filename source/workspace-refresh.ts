import type {ProgramStatusInfo} from './program-status.ts';
import {isDeepStrictEqual} from './deep-equal.ts';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {applyStatusUpdates, type StatusReader} from './workspace-status.ts';
import type {StationsLookup} from './space-parents-sqlite.ts';
import {compareSpaceNames, MAIN_WORKTREE_KEY} from './space-utils.ts';
import {parentOf} from './station.ts';
import {pLimit} from './providers/concurrency.ts';
import type {SpaceData, TrackerIssue} from './types.ts';
import type {PartnerAgentRow} from './partner-agents.ts';

class RefreshLoop {
	private pending = false;
	private running?: Promise<void>;

	constructor(private readonly task: () => Promise<void>) {}

	async request(): Promise<void> {
		this.pending = true;
		this.running ??= Promise.resolve().then(async () => {
			try {
				do {
					this.pending = false;
					await this.task();
				} while (this.pending);
			} finally {
				this.running = undefined;
			}
		});
		return this.running;
	}

	async idle(): Promise<void> {
		await this.running;
	}
}

type MainWorktree = {path: string; branch: string};

export interface WorkspaceRefreshDeps {
	detailReady?: Promise<void>;
	readRegistry: () => Promise<string[]>;
	readStations: () => StationsLookup;
	/** A reader whose reads share one tmux listing. */
	statusReader: () => StatusReader;
	readWorktreePath: (key: string) => Promise<string | null>;
	readMainWorktree: () => Promise<MainWorktree | null>;
	readDirty: (path: string) => Promise<boolean | null>;
	/** Hook status key of a space. */
	statusKey: (key: string) => Promise<string>;
	/** The configured partner agents, in rail order. Absent ⇒ none. */
	readPartnerAgents?: () => PartnerAgentRow[];
	getCachedIssue: (key: string) => TrackerIssue | null;
	forgetIssue: (key: string) => void;
	fetchIssues: (keys: string[]) => Promise<unknown>;
	readEmoji: (
		key: string,
		issue: TrackerIssue | null,
	) => Promise<string | undefined>;
	readMainEmoji: () => string | undefined;
	setSpaces: (update: (spaces: SpaceData[]) => SpaceData[]) => void;
	onLoaded: () => void;
	onError: (error: unknown) => void;
}

function patchSpace(space: SpaceData, patch: Partial<SpaceData>): SpaceData {
	return Object.entries(patch).every(([key, value]) =>
		key === 'programStatus'
			? isDeepStrictEqual(space.programStatus, value)
			: Object.is(space[key as keyof SpaceData], value),
	)
		? space
		: {...space, ...patch};
}

function reuseArray(previous: SpaceData[], next: SpaceData[]): SpaceData[] {
	return previous.length === next.length &&
		next.every((space, index) => space === previous[index])
		? previous
		: next;
}

/** Polling repairs missed hook events without replacing newer hook or rail state. */
export class WorkspaceRefresh {
	private stopped = false;
	private listGeneration = 0;
	private names: string[] = [];
	/** Names that left the list and are not back. */
	private readonly left = new Set<string>();
	/**
	 * Names back on the list whose cached issue may be from before they left,
	 * such as the done issue of an auto-removed space since reopened.
	 */
	private readonly returned = new Set<string>();
	private readonly statusVersions = new Map<string, number>();
	private readStatus: StatusReader;
	private readonly list: RefreshLoop;
	private readonly main: RefreshLoop;
	private readonly partners: RefreshLoop;
	private readonly issues: RefreshLoop;

	constructor(private readonly deps: WorkspaceRefreshDeps) {
		this.readStatus = deps.statusReader();
		this.list = new RefreshLoop(async () => {
			try {
				await this.refreshList();
			} catch (err) {
				this.report(err);
			} finally {
				if (!this.stopped) deps.onLoaded();
			}
		});
		this.main = new RefreshLoop(async () => {
			try {
				await this.refreshMain();
			} catch (err) {
				this.report(err);
			}
		});
		this.partners = new RefreshLoop(async () => {
			try {
				await this.refreshPartners();
			} catch (err) {
				this.report(err);
			}
		});
		this.issues = new RefreshLoop(async () => {
			try {
				await this.refreshIssues();
			} catch (err) {
				this.report(err);
			}
		});
	}

	async refresh(): Promise<void> {
		if (this.stopped) return;
		const list = this.refreshListOnly();
		void this.main.request();
		void this.partners.request();
		await list;
	}

	/** Invalidate a snapshot taken before a local registry mutation. */
	async refreshListOnly(): Promise<void> {
		if (this.stopped) return;
		this.listGeneration++;
		// A coalesced rerun lists panes after the latest request, not before it.
		this.readStatus = this.deps.statusReader();
		await this.list.request();
	}

	applyStatusUpdates(updates: ReadonlyMap<string, ProgramStatusInfo>): void {
		if (this.stopped) return;
		for (const key of updates.keys()) {
			this.statusVersions.set(key, (this.statusVersions.get(key) ?? 0) + 1);
		}
		this.publish(spaces => applyStatusUpdates(spaces, updates));
	}

	stop(): void {
		this.stopped = true;
	}

	async idle(): Promise<void> {
		await this.list.idle();
		await Promise.all([
			this.main.idle(),
			this.partners.idle(),
			this.issues.idle(),
		]);
	}

	private report(err: unknown): void {
		if (!this.stopped) this.deps.onError(err);
	}

	private publish(update: (spaces: SpaceData[]) => SpaceData[]): void {
		if (!this.stopped)
			this.deps.setSpaces(spaces => (this.stopped ? spaces : update(spaces)));
	}

	private async refreshList(): Promise<void> {
		if (this.stopped) return;
		const generation = this.listGeneration;
		const names = await this.deps.readRegistry();
		if (this.stopped || generation !== this.listGeneration) return;
		const partnerNames = new Set(
			(this.deps.readPartnerAgents?.() ?? []).map(agent => agent.name),
		);
		const read = this.deps.readStations();
		if (read.kind === 'unreadable') {
			this.report(read.error);
			return;
		}

		const {stations} = read;
		const previousNames = this.names;
		this.names = [...new Set(names)]
			.filter(name => name !== MAIN_WORKTREE_KEY && !partnerNames.has(name))
			.sort(compareSpaceNames);
		const orderedNames = this.names;
		for (const name of previousNames)
			if (!orderedNames.includes(name)) {
				this.left.add(name);
				// Also here, since a config reload starts a new WorkspaceRefresh.
				this.deps.forgetIssue(name);
			}

		for (const name of orderedNames)
			if (this.left.delete(name)) this.returned.add(name);
		const statusKeys = new Map(
			await Promise.all(
				orderedNames.map(
					async name => [name, await this.deps.statusKey(name)] as const,
				),
			),
		);
		if (this.stopped || generation !== this.listGeneration) return;
		this.publish(previous => {
			if (generation !== this.listGeneration) return previous;
			const byName = new Map(previous.map(space => [space.name, space]));
			const next = previous.filter(
				space => space.isMainWorktree || space.isPartnerAgent,
			);
			for (const name of orderedNames) {
				const existing = byName.get(name);
				const parent = parentOf(stations, name) ?? undefined;
				next.push(
					existing && !existing.isPending
						? patchSpace(existing, {parent})
						: {
								name,
								statusKey: statusKeys.get(name),
								worktreePath: null,
								programStatus: {status: 'unknown'},
								linearIssue: this.returned.has(name)
									? undefined
									: (this.deps.getCachedIssue(name) ?? undefined),
								parent,
							},
				);
			}
			next.push(
				...previous.filter(
					space => space.isPending && !orderedNames.includes(space.name),
				),
			);
			return reuseArray(previous, next);
		});
		void this.issues.request();
		if (!this.stopped) this.deps.onLoaded();
		if (this.deps.detailReady) await this.deps.detailReady;
		if (this.stopped || generation !== this.listGeneration) return;
		const details = await pLimit(
			orderedNames.map(key => async () => {
				if (this.stopped || generation !== this.listGeneration)
					return undefined;
				const statusKey = statusKeys.get(key)!;
				const version = this.statusVersions.get(statusKey) ?? 0;
				const [status, worktreePath] = await Promise.allSettled([
					this.readStatus(statusKey, key),
					this.deps.readWorktreePath(key),
				]);
				await nextTurn();
				return {key, statusKey, version, status, worktreePath};
			}),
			4,
		);
		const byName = new Map(
			details
				.filter(detail => detail !== undefined)
				.map(detail => [detail.key, detail]),
		);
		this.publish(previous => {
			if (generation !== this.listGeneration) return previous;
			return reuseArray(
				previous,
				previous.map(space => {
					const detail = byName.get(space.name);
					if (
						!detail ||
						space.isPending ||
						space.isMainWorktree ||
						space.isPartnerAgent
					)
						return space;
					// An agent restarted since the space was listed moves from the
					// bare status key to the qualified one.
					const patch: Partial<SpaceData> = {statusKey: detail.statusKey};
					if (detail.worktreePath.status === 'fulfilled')
						patch.worktreePath = detail.worktreePath.value;
					if (
						detail.status.status === 'fulfilled' &&
						detail.status.value &&
						detail.version === (this.statusVersions.get(detail.statusKey) ?? 0)
					) {
						patch.programStatus = detail.status.value;
					}
					return patchSpace(space, patch);
				}),
			);
		});
	}

	private async refreshIssues(): Promise<void> {
		if (this.deps.detailReady) await this.deps.detailReady;
		if (this.stopped || this.names.length === 0) return;
		const {names} = this;
		for (const name of this.returned) this.deps.forgetIssue(name);
		this.returned.clear();
		await this.publishIssues(names);
		if (this.stopped) return;
		await this.deps.fetchIssues(names);
		await this.publishIssues(names);
	}

	private async publishIssues(names: string[]): Promise<void> {
		const results = await pLimit(
			names.map(key => async () => {
				if (this.stopped || this.returned.has(key)) return undefined;
				const issue = this.deps.getCachedIssue(key);
				const [emoji] = await Promise.allSettled([
					this.deps.readEmoji(key, issue),
				]);
				await nextTurn();
				return {key, issue, emoji};
			}),
			4,
		);
		const byName = new Map(
			results
				.filter(result => result !== undefined)
				.map(result => [result.key, result]),
		);
		this.publish(previous =>
			reuseArray(
				previous,
				previous.map(space => {
					const result = byName.get(space.name);
					if (
						!result ||
						space.isPending ||
						space.isMainWorktree ||
						space.isPartnerAgent
					)
						return space;
					const patch: Partial<SpaceData> = {};
					if (result.issue) {
						const current = space.trackerIssue ?? space.linearIssue;
						const issue = isDeepStrictEqual(current, result.issue)
							? current
							: result.issue;
						patch.linearIssue = issue;
						if (space.trackerIssue) patch.trackerIssue = issue;
					}
					if (result.emoji.status === 'fulfilled')
						patch.profileEmoji = result.emoji.value;
					return patchSpace(space, patch);
				}),
			),
		);
	}

	/**
	 * Partner rows sit right under main, in config order. They come from the
	 * config, not the registry, so a refresh of the list never drops them.
	 */
	private async refreshPartners(): Promise<void> {
		if (this.stopped) return;
		const agents = await Promise.all(
			(this.deps.readPartnerAgents?.() ?? []).map(async agent => ({
				...agent,
				statusKey: await this.deps.statusKey(agent.name),
			})),
		);
		if (this.stopped) return;
		this.publish(previous => {
			const byName = new Map(
				previous
					.filter(space => space.isPartnerAgent)
					.map(space => [space.name, space]),
			);
			const partners = agents.map(agent =>
				patchSpace(
					byName.get(agent.name) ?? {
						name: agent.name,
						worktreePath: agent.worktreePath,
						isPartnerAgent: true,
						programStatus: {status: 'unknown'},
					},
					{
						worktreePath: agent.worktreePath,
						statusKey: agent.statusKey,
						profileEmoji: agent.emoji,
						removedPartner: agent.removed,
					},
				),
			);
			return reuseArray(previous, [
				...previous.filter(space => space.isMainWorktree),
				...partners,
				...previous.filter(
					space => !space.isMainWorktree && !space.isPartnerAgent,
				),
			]);
		});
		await Promise.allSettled(
			agents.map(async agent => {
				const version = this.statusVersions.get(agent.statusKey) ?? 0;
				const status = await this.readStatus(agent.statusKey, agent.name);
				if (
					!status ||
					version !== (this.statusVersions.get(agent.statusKey) ?? 0)
				)
					return;
				this.publish(previous =>
					reuseArray(
						previous,
						previous.map(space =>
							space.isPartnerAgent && space.name === agent.name
								? patchSpace(space, {programStatus: status})
								: space,
						),
					),
				);
			}),
		);
	}

	private async refreshMain(): Promise<void> {
		if (this.stopped) return;
		this.publish(previous =>
			previous.some(space => space.isMainWorktree)
				? previous
				: [
						{
							name: MAIN_WORKTREE_KEY,
							worktreePath: null,
							isMainWorktree: true,
							programStatus: {status: 'unknown'},
						},
						...previous,
					],
		);
		const info = await this.deps.readMainWorktree();
		if (!info || this.stopped) return;
		const statusKey = await this.deps.statusKey(MAIN_WORKTREE_KEY);
		if (this.stopped) return;
		this.publish(previous => {
			const current = previous.find(space => space.isMainWorktree);
			const base: SpaceData = current ?? {
				name: MAIN_WORKTREE_KEY,
				worktreePath: info.path,
				isMainWorktree: true,
				programStatus: {status: 'unknown'},
			};
			const main = patchSpace(base, {
				worktreePath: info.path,
				statusKey,
				profileEmoji: this.deps.readMainEmoji(),
			});
			return reuseArray(previous, [
				main,
				...previous.filter(space => !space.isMainWorktree),
			]);
		});
		const version = this.statusVersions.get(statusKey) ?? 0;
		const update = (patch: Partial<SpaceData>, guard = () => true) => {
			this.publish(previous =>
				reuseArray(
					previous,
					previous.map(space =>
						space.isMainWorktree &&
						space.worktreePath === info.path &&
						space.statusKey === statusKey &&
						guard()
							? patchSpace(space, patch)
							: space,
					),
				),
			);
		};
		await Promise.allSettled([
			this.readStatus(statusKey, MAIN_WORKTREE_KEY).then(status => {
				if (status)
					update(
						{programStatus: status},
						() => version === (this.statusVersions.get(statusKey) ?? 0),
					);
			}),
			this.deps.readDirty(info.path).then(isDirty => {
				if (isDirty !== null) update({isDirty});
			}),
		]);
	}
}

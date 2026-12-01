import {isDeepStrictEqual} from 'node:util';
import type {
	AgentListing,
	ReportedStatus,
	TerminalRuntime,
} from './backend-port.ts';
import {
	mapClaudeStatus,
	type ClaudeStatusDao,
	type ClaudeStatusInfo,
} from './claude-status.ts';
import type {ProgramStatusInfo} from './program-status.ts';
import type {SpaceData} from './types.ts';

export function applyStatusUpdates(
	spaces: SpaceData[],
	updates: ReadonlyMap<string, ProgramStatusInfo>,
): SpaceData[] {
	let changed = false;
	const result = spaces.map(space => {
		const info = updates.get(space.statusKey ?? space.name);
		if (!info || isDeepStrictEqual(info, space.programStatus)) return space;
		changed = true;
		return {...space, programStatus: info};
	});
	return changed ? result : spaces;
}

/**
 * An agent's status from its hook record and what it reported of itself. Once
 * the agent has reported natively, its report is the authority.
 */
export function mergeProgramStatus(
	hook: ClaudeStatusInfo | null,
	reported: ReportedStatus | null,
): ProgramStatusInfo | null {
	if (reported?.authoritative) {
		const info: ProgramStatusInfo = {
			...reported.info,
			source: 'osc',
			generation: reported.generation,
		};
		const fallback = hook ? mapClaudeStatus(hook) : null;
		if (
			info.app === 'claude-code' &&
			!info.id &&
			info.status === 'working' &&
			fallback?.status === info.status
		) {
			if (fallback.tool) info.tool = fallback.tool;
			if (fallback.activity) info.activity = fallback.activity;
		}

		return info;
	}

	return hook ? mapClaudeStatus(hook) : null;
}

/** Reads statuses against one listing of the agents, taken on the first read. */
export type StatusReader = (
	key: string,
	sessionKey: string,
) => Promise<ProgramStatusInfo | null>;

/**
 * The rail's statuses: each hook record merged with what its agent reported.
 * A refresh lists every agent once; a change to one status reads only its own.
 */
export class WorkspaceStatuses {
	/** The space key each hook key was last read for. */
	private readonly sessionKeys = new Map<string, string>();

	constructor(
		private readonly repo: string,
		private readonly runtime: Pick<TerminalRuntime, 'agents' | 'agentFacts'>,
		private readonly claudeStatus: Pick<ClaudeStatusDao, 'read' | 'watch'>,
		/** Calls back with a space key whenever its agent reports. */
		private readonly watchReports: (
			listener: (key: string) => void,
		) => () => void,
	) {}

	reader(): StatusReader {
		let listing: Promise<AgentListing> | undefined;
		return async (key, sessionKey) => {
			this.sessionKeys.set(key, sessionKey);
			listing ??= this.runtime.agents(this.repo);
			const listed = await listing;
			const facts =
				listed.kind === 'agents' ? listed.facts.get(sessionKey) : undefined;
			return mergeProgramStatus(
				await this.claudeStatus.read(key),
				facts?.reported ?? null,
			);
		};
	}

	async read(key: string, sessionKey = key): Promise<ProgramStatusInfo | null> {
		return this.reader()(key, sessionKey);
	}

	private async readOne(key: string): Promise<ProgramStatusInfo | null> {
		const sessionKey = this.sessionKeys.get(key) ?? key;
		const lookup = await this.runtime.agentFacts({
			repo: this.repo,
			key: sessionKey,
		});
		return mergeProgramStatus(
			await this.claudeStatus.read(key),
			lookup.kind === 'agent' ? lookup.facts.reported : null,
		);
	}

	watch(
		callback: (updates: ReadonlyMap<string, ProgramStatusInfo>) => void,
		relevant: (key: string) => boolean,
	): () => void {
		const pending = new Set<string>();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let reading = false;
		let stopped = false;
		const schedule = () => {
			if (stopped || reading || timer || pending.size === 0) return;
			timer = setTimeout(async () => {
				timer = undefined;
				reading = true;
				const keys = [...pending];
				pending.clear();
				const updates = new Map<string, ProgramStatusInfo>();
				try {
					for (let offset = 0; offset < keys.length; offset += 4) {
						if (stopped) break;
						await Promise.all(
							keys.slice(offset, offset + 4).map(async key => {
								if (!relevant(key)) return;
								const info = await this.readOne(key);
								if (info) updates.set(key, info);
							}),
						);
					}
					if (!stopped && updates.size) callback(updates);
				} finally {
					reading = false;
					schedule();
				}
			}, 10);
		};
		const queue = (key: string | undefined) => {
			if (key && relevant(key)) {
				pending.add(key);
				schedule();
			}
		};
		const stopHookWatch = this.claudeStatus.watch(queue);
		const stopReportWatch = this.watchReports(reportKey => {
			for (const [key, sessionKey] of this.sessionKeys)
				if (sessionKey === reportKey) queue(key);
		});
		return () => {
			stopped = true;
			clearTimeout(timer);
			pending.clear();
			stopHookWatch();
			stopReportWatch();
		};
	}
}

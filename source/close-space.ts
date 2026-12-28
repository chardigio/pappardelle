// The hook half of closing a space, shared by the TUI's `x`/`K`/auto-remove
// path and `pappardelle close`, so both run the same pre_workspace_deinit
// hooks for the same space.

import {
	matchProfileByProject,
	matchProfiles,
	type CommandConfig,
	type PappardelleConfig,
} from './config.ts';
import type {Checkout} from './space-target.ts';
import type {ConfigError} from './config-errors.ts';
import type {ConfigRepository} from './config-repository.ts';
import type {TrackerIssue} from './providers/types.ts';
import type {SpaceIdentityDao} from './space-identity.ts';
import {getWorktreePath} from './tmux.ts';
import {
	runPreWorkspaceDeinit,
	type DeinitContext,
	type DeinitResult,
} from './workspace-deinit.ts';

export function resolveDeinitCommands(
	config: PappardelleConfig,
	trackerIssue: TrackerIssue | null | undefined,
): CommandConfig[] {
	const commands: CommandConfig[] = [...(config.pre_workspace_deinit ?? [])];

	let matched: {profile: {pre_workspace_deinit?: CommandConfig[]}} | undefined;
	if (trackerIssue?.project?.name) {
		matched =
			matchProfileByProject(
				config,
				trackerIssue.project.name,
				trackerIssue.project.key,
			) ?? undefined;
	}

	if (!matched && trackerIssue?.title) {
		matched = matchProfiles(config, trackerIssue.title)[0];
	}

	commands.push(...(matched?.profile.pre_workspace_deinit ?? []));
	return commands;
}

/**
 * `pappardelle close` unregisters a space from outside the TUI, whose row stays
 * up until the next refresh. Attaching to that row would recreate the sessions
 * the close just ended. An unreadable registry (null) attaches anyway, so a
 * read failure can't blank the viewer panes.
 */
export function shouldAttach(
	space: {
		name: string;
		isMainWorktree?: boolean;
		isPartnerAgent?: boolean;
		isPending?: boolean;
	},
	registered: readonly string[] | null,
): boolean {
	// Partner agents come from the config, so the registry never lists them.
	if (
		space.isMainWorktree ||
		space.isPartnerAgent ||
		space.isPending ||
		registered === null
	) {
		return true;
	}

	return registered.includes(space.name);
}

export type ClosingSpace = {
	name: string;
	trackerIssue: TrackerIssue | null | undefined;
};

export type CloseHooksDeps = {
	config: Pick<ConfigRepository, 'current'>;
	worktreePath: (key: string) => Promise<string | null>;
	runDeinit: (
		commands: CommandConfig[],
		worktreePath: string,
		context: DeinitContext,
	) => Promise<DeinitResult>;
	context: () => Omit<DeinitContext, 'issueKey'>;
};

export function closeHooksDeps(
	config: Pick<ConfigRepository, 'current'>,
	checkout: Checkout,
	identities: Pick<SpaceIdentityDao, 'get'>,
): CloseHooksDeps {
	return {
		config,
		worktreePath: async key => getWorktreePath(identities, key),
		runDeinit: runPreWorkspaceDeinit,
		context: () => ({
			repoRoot: checkout.repoRoot,
			mainRepoRoot: checkout.mainRoot,
			repoName: checkout.repoName,
		}),
	};
}

export type CloseHooksOutcome =
	| {kind: 'ran'}
	| {kind: 'failed'; failedCommand?: string}
	| {kind: 'config-invalid'; errors: ConfigError[]};

export function deinitSkipped(key: string): string {
	return `Skipped the deinit commands of ${key}: the config is invalid`;
}

/**
 * An invalid config can't say which deinit commands a space has, and must not
 * leave the space impossible to close, so the caller closes it and says so.
 */
export async function runCloseHooks(
	space: ClosingSpace,
	deps: CloseHooksDeps,
): Promise<CloseHooksOutcome> {
	const {load} = deps.config.current();
	if (load.kind === 'invalid')
		return {kind: 'config-invalid', errors: load.errors};
	if (load.kind === 'missing') return {kind: 'ran'};
	const commands = resolveDeinitCommands(load.config, space.trackerIssue);
	if (commands.length === 0) return {kind: 'ran'};
	const worktreePath = await deps.worktreePath(space.name);
	if (!worktreePath) return {kind: 'ran'};
	const result = await deps.runDeinit(commands, worktreePath, {
		issueKey: space.name,
		...deps.context(),
	});
	return result.success
		? {kind: 'ran'}
		: {kind: 'failed', failedCommand: result.failedCommand};
}

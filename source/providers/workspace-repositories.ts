import {readdir} from 'node:fs/promises';
import path from 'node:path';
import {readRemoteUrls, remoteProjects} from '../git-remotes.ts';
import {readCurrentBranch} from '../git-status.ts';
import type {SpacePrLink} from '../space-state.ts';
import {exitCode, runProcess, stdoutOf} from '../subprocess.ts';

export interface WorkspaceRepository {
	project: string;
	branch: string;
}
export type RepositoryDiscovery = (
	directory: string,
	host: string,
	spaceKey: string,
) => Promise<WorkspaceRepository[]>;
/** The PR links recorded under a space key, or under a branch's name. */
export type PrLinksLookup = (key: string) => readonly SpacePrLink[];

const EXCLUDED = new Set([
	'node_modules',
	'vendor',
	'dist',
	'build',
	'target',
	'coverage',
	'__pycache__',
]);

/**
 * The repositories checked out in a workspace, each with the branch the rail
 * should follow. A checkout that `link-pr` recorded a PR for follows that PR's
 * published branch instead of its local one.
 */
export async function discoverWorkspaceRepositories(
	directory: string,
	host: string,
	spaceKey: string,
	linksOf: PrLinksLookup = () => [],
): Promise<WorkspaceRepository[]> {
	const repositories: Array<WorkspaceRepository & {remotes: Set<string>}> = [];
	let visited = 0;
	const gitArgs = (cwd: string, args: string[]) => ['-C', cwd, ...args];
	const git = async (cwd: string, args: string[]) =>
		runProcess('git', gitArgs(cwd, args), {timeoutMs: 5000});
	const branchAt = async (cwd: string) =>
		readCurrentBranch(async args => {
			const outcome = await git(cwd, args);
			if (exitCode(outcome) === 1) return '';
			return stdoutOf('git', gitArgs(cwd, args), outcome).trim();
		});
	async function visit(current: string, depth: number): Promise<void> {
		if (++visited > 4096)
			throw new Error(
				'Workspace repository discovery exceeded 4096 directories',
			);
		const entries = await readdir(current, {withFileTypes: true});
		if (
			entries.some(entry => entry.name === '.git' && !entry.isSymbolicLink())
		) {
			const remotes = remoteProjects(
				await readRemoteUrls(async args => git(current, args)),
				host,
			);
			const project = remotes.get('origin');
			if (project) {
				const branch = await branchAt(current);
				if (branch)
					repositories.push({
						project,
						branch,
						remotes: new Set(remotes.values()),
					});
			}
			// Nested repos are independent checkouts; their source trees need no scan.
			if (depth > 0) return;
		}
		if (depth >= 3) return;
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (
				entry.isDirectory() &&
				!entry.name.startsWith('.') &&
				!EXCLUDED.has(entry.name)
			) {
				await visit(path.join(current, entry.name), depth + 1);
			}
		}
	}
	await visit(directory, 0);
	// link-pr files under the branch where no open space holds the worktree.
	const links = [
		...linksOf(spaceKey),
		...linksOf(await branchAt(directory).catch(() => '')),
	];
	return repositories.map(({remotes, ...repository}) => {
		const link = links.find(
			item =>
				item.host === host &&
				remotes.has(item.project) &&
				item.localBranch === repository.branch,
		);
		return link
			? {project: link.project, branch: link.remoteBranch}
			: repository;
	});
}

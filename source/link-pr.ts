import path from 'node:path';
import type {StateDaos} from './state-daos.ts';
import {readRemoteUrls, remoteProjects} from './git-remotes.ts';
import {readCurrentBranch} from './git-status.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {runProcess, stdoutOf, type ProcessOutcome} from './subprocess.ts';

export type LinkExecutor = (
	command: string,
	args: string[],
	cwd: string,
) => Promise<ProcessOutcome>;
const execute: LinkExecutor = async (command, args, cwd) =>
	runProcess(command, args, {cwd, timeoutMs: 15_000});

async function read(
	run: LinkExecutor,
	command: string,
	args: string[],
	cwd: string,
): Promise<string> {
	return stdoutOf(command, args, await run(command, args, cwd)).trim();
}

async function repoNameAt(directory: string, run: LinkExecutor) {
	const common = await read(
		run,
		'git',
		['rev-parse', '--path-format=absolute', '--git-common-dir'],
		directory,
	);
	return path.basename(path.dirname(common));
}

/**
 * Records the PR for the open space whose worktree is `workspace`. Where no
 * open space holds it, the link goes under the branch's name, where the rail
 * finds it once a space opens there.
 */
export async function linkPr(
	urlString: string,
	directory: string,
	workspace: string,
	options: {
		/** The stores of the repo the workspace belongs to. */
		daosFor: (
			repoName: string,
		) => Pick<StateDaos, 'spaceIdentities' | 'spaceState' | 'prLinkStamp'>;
		run?: LinkExecutor;
		gitlabHost?: string;
	},
) {
	const {run = execute} = options;
	const relative = path.relative(
		path.resolve(workspace),
		path.resolve(directory),
	);
	if (
		relative === '..' ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative)
	)
		throw new Error('Source repository must be inside the workspace');
	const url = new URL(urlString);
	const match = /^\/(.+)\/(pull|-\/merge_requests)\/([1-9]\d*)\/?$/.exec(
		url.pathname,
	);
	if (
		url.protocol !== 'https:' ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!match
	)
		throw new Error('Expected an HTTPS GitHub PR or GitLab MR URL');
	const [, target, kind, id] = match;
	const host = kind === 'pull' ? url.host : (options.gitlabHost ?? url.host);
	let project: string;
	let remoteBranch: string;
	if (kind === 'pull') {
		const pr = JSON.parse(
			await read(
				run,
				'gh',
				['api', '--hostname', url.host, `repos/${target}/pulls/${id}`],
				directory,
			),
		);
		project = pr.head?.repo?.full_name;
		remoteBranch = pr.head?.ref;
		if (pr.state !== 'open' || pr.number !== Number(id))
			throw new Error('PR must be open');
	} else {
		const mr = JSON.parse(
			await read(
				run,
				'glab',
				[
					'api',
					'--hostname',
					host,
					`projects/${encodeURIComponent(target!)}/merge_requests/${id}`,
				],
				directory,
			),
		);
		if (
			mr.state !== 'opened' ||
			mr.iid !== Number(id) ||
			!Number.isSafeInteger(mr.source_project_id)
		)
			throw new Error('MR must be open');
		if (host !== url.host && mr.web_url !== urlString.replace(/\/$/, ''))
			throw new Error('MR URL does not match configured GitLab host');
		const source = JSON.parse(
			await read(
				run,
				'glab',
				['api', '--hostname', host, `projects/${mr.source_project_id}`],
				directory,
			),
		);
		project = source.path_with_namespace;
		remoteBranch = mr.source_branch;
	}
	if (
		typeof project !== 'string' ||
		!project.includes('/') ||
		typeof remoteBranch !== 'string' ||
		!remoteBranch
	)
		throw new Error('Missing source repository or branch in PR/MR response');
	// The branch may be published to a fork that is a second remote beside an
	// upstream origin, so any remote can be the PR's head repository.
	const remotes = remoteProjects(
		await readRemoteUrls(async args => run('git', args, directory)),
		host,
	);
	if (![...remotes.values()].includes(project))
		throw new Error(
			`Run link-pr from the source repository (${url.host}/${project})`,
		);
	const localBranch = await readCurrentBranch(async args =>
		read(run, 'git', args, directory),
	);
	const {spaceIdentities, spaceState, prLinkStamp} = options.daosFor(
		await repoNameAt(workspace, run),
	);
	const space = await spaceIdentities.atPath(workspace);
	if (space.kind === 'unreadable') throw space.error;
	// No row follows a PR of the main checkout.
	const inOpenSpace =
		space.kind === 'identity' && space.identity.key !== MAIN_WORKTREE_KEY;
	const issueKey = inOpenSpace
		? space.identity.key
		: await readCurrentBranch(async args => read(run, 'git', args, workspace));
	const link = {
		host,
		project,
		localBranch,
		remoteBranch,
		url: urlString,
		number: Number(id),
	};
	await spaceState.addPrLink(issueKey, link);
	await prLinkStamp.touch();
	return {issueKey, link, inOpenSpace};
}

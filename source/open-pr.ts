import type {VcsHostProvider} from './providers/types.ts';
import {isWebUrl} from './web-url.ts';

export async function openPR(
	issueKey: string,
	options: {
		provider: Pick<VcsHostProvider, 'getPRLink'>;
		/**
		 * A PR recorded by `pappardelle link-pr`, which can live on another
		 * branch or in a nested repo the issue-key lookup never searches.
		 */
		linked?: {url: string; number: number};
		/** False once a newer open-PR request has started. */
		isLatest: () => boolean;
		/** False once any newer header message has been shown. */
		ownsHeader: () => boolean;
		openUrl: (url: string) => Promise<void>;
		showMessage: (message: string) => void;
	},
): Promise<void> {
	const report = (message: string) => {
		if (options.isLatest() && options.ownsHeader())
			options.showMessage(message);
	};

	let pr = options.linked;
	if (!pr) {
		try {
			pr = (await options.provider.getPRLink(issueKey)) ?? undefined;
		} catch {
			report('Failed to look up PR');
			return;
		}
	}

	if (!options.isLatest()) return;
	if (!pr) {
		report(`No PR found for ${issueKey}`);
		return;
	}

	if (!isWebUrl(pr.url)) {
		report(`No URL for PR #${pr.number}`);
		return;
	}

	try {
		await options.openUrl(pr.url);
		report(`Opened PR #${pr.number}`);
	} catch {
		report('Could not launch open');
	}
}

/**
 * Open the repo's home page, for the main worktree row, which has no PR.
 * The URL comes from the VCS provider: `gh repo view --web` did nothing on a
 * GitLab remote, and the header said "Opened repo" all the same.
 */
export async function openRepo(options: {
	provider: Pick<VcsHostProvider, 'getRepoWebUrl'>;
	/** False once a newer open request has started. */
	isLatest: () => boolean;
	/** False once any newer header message has been shown. */
	ownsHeader: () => boolean;
	openUrl: (url: string) => Promise<void>;
	showMessage: (message: string) => void;
}): Promise<void> {
	const report = (message: string) => {
		if (options.isLatest() && options.ownsHeader())
			options.showMessage(message);
	};

	let url: string | null;
	try {
		url = await options.provider.getRepoWebUrl();
	} catch {
		report('Failed to look up repo');
		return;
	}

	if (!options.isLatest()) return;
	if (!url || !isWebUrl(url)) {
		report('No repo URL found');
		return;
	}

	try {
		await options.openUrl(url);
		report('Opened repo');
	} catch {
		report('Could not launch open');
	}
}

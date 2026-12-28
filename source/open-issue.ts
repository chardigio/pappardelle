import type {IssuePopup, IssueTrackerProvider} from './providers/types.ts';
import {startDetached} from './subprocess.ts';
import {isWebUrl} from './web-url.ts';

/** The slice of the provider this needs, so callers can stub it in tests. */
type OpenableTracker = Pick<IssueTrackerProvider, 'buildIssueUrl'> &
	Partial<Pick<IssueTrackerProvider, 'issuePopup'>>;

export interface OpenIssueDeps {
	/** Whether the layout can show a popup over the rail, as the backend says. */
	popupAvailable: boolean;
	tracker: OpenableTracker;
	showIssue: (issue: IssuePopup) => void;
	openUrl?: (url: string) => void;
}

export interface OpenIssueResult {
	ok: boolean;
	/** Ready to hand straight to a header or an inline error line. */
	message: string;
}

function launchBrowser(url: string): void {
	startDetached('open', [url]);
}

/**
 * Show an issue to the user, wherever that tracker's issues live.
 */
export async function openIssueForKey(
	issueKey: string,
	deps: OpenIssueDeps,
): Promise<OpenIssueResult> {
	const {tracker} = deps;
	const openUrl = deps.openUrl ?? launchBrowser;

	try {
		if (tracker.issuePopup) {
			if (!deps.popupAvailable)
				return {ok: false, message: 'Cannot show issue outside tmux'};
			deps.showIssue(tracker.issuePopup(issueKey));
			return {ok: true, message: `Showing ${issueKey}`};
		}

		const url = tracker.buildIssueUrl(issueKey);
		if (!isWebUrl(url)) return {ok: false, message: `No URL for ${issueKey}`};
		openUrl(url);
		return {ok: true, message: `Opened ${issueKey}`};
	} catch {
		return {ok: false, message: 'Failed to look up issue'};
	}
}

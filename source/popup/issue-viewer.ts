import type {TuiServices} from '../tui-services.tsx';
import {openPopup} from './host.ts';
import type {IssuePopup} from '../providers/types.ts';

/**
 * Show a command's output (e.g. `bd show`) in a tmux popup. Returns once the
 * popup is launched rather than when it closes, so a caller's "Showing X"
 * message appears while the issue is on screen.
 */
export function viewIssue(services: TuiServices, issue: IssuePopup): void {
	void openPopup(services, {kind: 'issue', props: issue});
}

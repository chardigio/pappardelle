import {openPopup} from './host.ts';

/**
 * Show a command's output (e.g. `bd show`) in a tmux popup. Returns once the
 * popup is launched rather than when it closes, so a caller's "Showing X"
 * message appears while the issue is on screen.
 */
export function viewIssue(argv: string[], title: string): void {
	void openPopup({kind: 'issue', props: {argv, title}});
}

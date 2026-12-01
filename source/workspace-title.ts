import type {Run} from './components/TruncatedLine.tsx';
import {terminalColor, textAttributes} from './tui-style.ts';

/** The workspace box's title: the repo, then anything wrong with the TUI. */
export function workspaceTitleRuns(header: {
	repoName: string;
	/** Panes were asked for and could not be laid out. */
	isStandalone: boolean;
	errorCount: number;
	noticeCount: number;
}): Run[] {
	const dim = {attributes: textAttributes({dim: true})};
	const separator = {text: ' · ', ...dim};
	return [
		{
			text: `🍝 ${header.repoName}`,
			fg: terminalColor('cyan'),
			attributes: textAttributes({bold: true}),
		},
		...(header.isStandalone
			? [separator, {text: 'Standalone', fg: terminalColor('yellow')}]
			: []),
		...(header.errorCount > 0
			? [separator, {text: `✗ ${header.errorCount}`, fg: terminalColor('red')}]
			: []),
		...(header.noticeCount > 0
			? [
					separator,
					{text: `ℹ ${header.noticeCount}`, fg: terminalColor('cyan')},
				]
			: []),
		...(header.errorCount + header.noticeCount > 0
			? [{text: ' (e)', ...dim}]
			: []),
	];
}

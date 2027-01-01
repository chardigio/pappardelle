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

/**
 * The diagnostics for a host that draws the pane borders natively. That host
 * has no frame title for the short `✗ 2` form, so the badge spells the counts
 * out in words at the right end of the title row.
 */
export function diagnosticsBadgeRuns(header: {
	isStandalone: boolean;
	errorCount: number;
	noticeCount: number;
}): Run[] {
	const plural = (count: number, noun: string) =>
		`${count} ${noun}${count === 1 ? '' : 's'}`;
	const parts = [
		header.isStandalone ? 'Standalone' : '',
		header.errorCount > 0 ? plural(header.errorCount, 'error') : '',
		header.noticeCount > 0 ? plural(header.noticeCount, 'notice') : '',
	].filter(Boolean);
	if (parts.length === 0) return [];
	return [
		{
			text: `${parts.join(' · ')} (e)`,
			fg: terminalColor(header.errorCount > 0 ? 'red' : 'yellow'),
		},
	];
}

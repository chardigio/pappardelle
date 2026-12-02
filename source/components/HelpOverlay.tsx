import {useKeyboard} from '@opentui/react';
import {typedText} from '../key-press.ts';
import {textAttributes, terminalColor, dimText} from '../tui-style.ts';
import {useState} from 'react';

import type {KeybindingConfig} from '../config.ts';
import {formatVersionLine} from '../help-version-line.ts';
import {
	buildHelpLines,
	buildHelpRows,
	helpFooter,
	HELP_CHROME_ROWS,
	type HelpRow,
} from './help-rows.ts';
import {handleTextViewerKey} from './text-viewer-keys.ts';
import TruncatedLine from './TruncatedLine.tsx';

interface Props {
	onClose: () => void;
	customKeybindings?: KeybindingConfig[];
	globalShortcuts?: HelpRow[];
	commitSha: string;
	installedVersion?: string | null;
	// When true, the version line is rendered with a `-dev` marker (dev/worktree
	// build running ahead of the latest installed release — STA-1494).
	isDevBuild?: boolean;
	/** Stretch to the parent's height, for a tmux popup sized to fit. */
	isFullHeight?: boolean;
	/** Rows the overlay may use. The shortcut list scrolls when it needs more. */
	availableHeight?: number;
}

export default function HelpOverlay({
	onClose,
	customKeybindings,
	globalShortcuts,
	commitSha,
	installedVersion,
	isDevBuild,
	isFullHeight,
	availableHeight,
}: Props) {
	const [top, setTop] = useState(0);
	const rows = buildHelpRows(customKeybindings, globalShortcuts);
	const lines = buildHelpLines(rows);
	const viewHeight =
		availableHeight === undefined
			? lines.length
			: Math.max(1, Math.min(lines.length, availableHeight - HELP_CHROME_ROWS));
	const isScrolling = viewHeight < lines.length;

	useKeyboard(event => {
		if (
			event.name === 'escape' ||
			event.name === 'return' ||
			typedText(event) === '?'
		) {
			onClose();
			return;
		}

		const result = handleTextViewerKey(event, {
			top,
			lineCount: lines.length,
			viewHeight,
		});
		if (result.action !== 'scroll') return;
		setTop(result.top);
	});

	return (
		<box
			border
			flexDirection="column"
			borderStyle="rounded"
			borderColor={terminalColor('cyan')}
			flexGrow={isFullHeight ? 1 : 0}
			paddingX={2}
			paddingY={1}
		>
			<box marginBottom={1} flexDirection="column">
				<text
					flexShrink={1}
					attributes={textAttributes({bold: true})}
					fg={terminalColor('cyan')}
				>
					Keyboard Shortcuts
				</text>
				<text {...dimText()}>
					{formatVersionLine(installedVersion, commitSha, isDevBuild)}
				</text>
			</box>

			<box flexDirection="column" height={viewHeight} overflow="hidden">
				{lines.slice(top, top + viewHeight).map((line, index) => {
					if (line.kind === 'blank')
						return (
							<text fg={terminalColor()} flexShrink={1} key={top + index}>
								{' '}
							</text>
						);
					if (line.kind === 'heading') {
						return (
							<TruncatedLine
								key={top + index}
								runs={line.segments.map(segment => ({
									text: segment.text,
									fg: terminalColor(segment.color ?? 'cyan'),
									// The rail draws its status icons regular weight.
									attributes: textAttributes({
										bold: segment.color === undefined,
									}),
								}))}
							/>
						);
					}

					return (
						<TruncatedLine
							key={top + index}
							runs={[
								{
									text: line.row.key.padEnd(rows.maxKeyLength) + ' ',
									fg: terminalColor(line.row.isCustom ? 'magenta' : 'yellow'),
								},
								{text: line.row.description},
							]}
						/>
					);
				})}
			</box>

			<box flexDirection="row" marginTop={1}>
				<TruncatedLine
					runs={[
						{
							text: helpFooter(isScrolling),
							attributes: textAttributes({dim: true}),
						},
					]}
				/>
			</box>
		</box>
	);
}

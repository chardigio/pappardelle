import {useKeyboard} from '@opentui/react';
import {Fragment} from 'react';
import {typedText} from '../key-press.ts';
import {textAttributes, terminalColor, dimText} from '../tui-style.ts';

import {isErrorEntry, type LogEntry} from '../logger.ts';
import Gap from './Gap.tsx';

interface Props {
	errors: LogEntry[];
	onClose: () => void;
	onClear: () => void;
	/** Stretch to the parent's height, for a tmux popup sized to fit. */
	isFullHeight?: boolean;
}

export default function ErrorDialog({
	errors,
	onClose,
	onClear,
	isFullHeight,
}: Props) {
	const errorCount = errors.filter(entry => isErrorEntry(entry)).length;
	const noticeCount = errors.length - errorCount;
	useKeyboard(event => {
		if (event.name === 'escape') {
			onClose();
		} else if (typedText(event) === 'c') {
			onClear();
		}
	});

	return (
		<box
			border
			flexDirection="column"
			borderStyle="double"
			borderColor={terminalColor('red')}
			flexGrow={isFullHeight ? 1 : 0}
			overflow="hidden"
			paddingX={2}
			paddingY={1}
		>
			<box flexDirection="row" justifyContent="space-between" flexShrink={0}>
				<text
					flexShrink={1}
					attributes={textAttributes({bold: true})}
					fg={terminalColor('red')}
				>
					Errors ({errorCount})
					{noticeCount > 0 &&
						` · ${noticeCount} notice${noticeCount === 1 ? '' : 's'}`}
				</text>
				<text {...dimText()}>
					<span fg={terminalColor('yellow')}>c</span> clear{' '}
					<span fg={terminalColor('yellow')}>Esc</span> close
				</text>
			</box>
			<Gap />

			{errors.length === 0 ? (
				<text {...dimText()} flexShrink={0}>
					No errors.
				</text>
			) : (
				errors.map((entry, i) => (
					<Fragment key={`${entry.timestamp}-${i}`}>
						{i > 0 && <Gap />}
						<box flexDirection="column" flexShrink={0}>
							<box flexDirection="row">
								<text
									flexShrink={1}
									fg={terminalColor(
										entry.level === 'error'
											? 'red'
											: entry.level === 'notice'
												? 'cyan'
												: 'yellow',
									)}
								>
									[{entry.component}]
								</text>
								<text fg={terminalColor()} flexShrink={1}>
									{' '}
									{entry.message}
								</text>
							</box>
							{entry.error && <text {...dimText()}> {entry.error}</text>}
						</box>
					</Fragment>
				))
			)}

			{errors.length > 0 && (
				<>
					<Gap />
					<box flexDirection="row" flexShrink={0}>
						<text {...dimText()}>Logs: ~/.pappardelle/logs/</text>
					</box>
				</>
			)}
		</box>
	);
}

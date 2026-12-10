import type {BoxRenderable} from '@opentui/core';
import {useKeyboard} from '@opentui/react';
import {terminalColor, dimText} from '../tui-style.ts';
import {useEffect, useMemo, useRef, useState} from 'react';

import {
	buildStateChoices,
	choiceKey,
	choiceLabel,
	closeChildRow,
	closeSpaceContent,
	cycleChoice,
	defaultChoiceKey,
	STATE_ROW_ONE_LINE_COLS,
	type ChildSpace,
	type StateChoice,
} from '../close-state-choice.ts';
import {
	closeSpaceLayout,
	dialogRowWidth,
	type PopupSize,
} from '../popup/size.ts';
import {createIssueTracker} from '../providers/index.ts';
import type {
	IssueTrackerProvider,
	TrackerIssue,
	TrackerState,
} from '../providers/types.ts';
import {maybeStripSkinTones, useTmuxSkinToneWide} from '../tmux-skin-tone.ts';
import ConfirmDialog from './ConfirmDialog.tsx';
import Gap from './Gap.tsx';
import {useWidthMethod} from './use-width-method.ts';

export function canPickCloseState(
	tracker: IssueTrackerProvider | null,
): tracker is IssueTrackerProvider &
	Required<
		Pick<IssueTrackerProvider, 'listStates' | 'setIssueState' | 'closeIssue'>
	> {
	return (
		typeof tracker?.listStates === 'function' &&
		typeof tracker.setIssueState === 'function' &&
		typeof tracker.closeIssue === 'function'
	);
}

/**
 * Loaded by the dialog itself rather than passed in: inside a tmux popup the
 * dialog's props arrive once, at launch, so a list fetched afterwards by the
 * TUI could never reach it.
 */
function useCloseStates(
	tracker: IssueTrackerProvider | null,
): TrackerState[] | null {
	const [states, setStates] = useState<TrackerState[] | null>(null);

	useEffect(() => {
		if (!canPickCloseState(tracker)) return;
		let cancelled = false;
		void (async () => {
			try {
				const loaded = await tracker.listStates();
				if (!cancelled) setStates(loaded);
			} catch {
				// The fallback choices still close the issue.
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [tracker]);

	return states;
}

function defaultTracker(): IssueTrackerProvider | null {
	try {
		return createIssueTracker();
	} catch {
		return null;
	}
}

type Props = {
	spaceName: string;
	currentIssue: TrackerIssue | null;
	/** Its open child spaces, which close with it. */
	childSpaces: ChildSpace[];
	/**
	 * The cells the dialog may fill. Child spaces it has no row for collapse
	 * into one row counting them.
	 */
	area: PopupSize;
	/** `choice` is undefined when the tracker can't set states. */
	onConfirm: (choice?: StateChoice) => void | PromiseLike<void>;
	onCancel: () => void;
	isFullHeight?: boolean;
	tracker?: IssueTrackerProvider | null;
};

export default function CloseSpaceDialog({
	spaceName,
	currentIssue,
	childSpaces,
	area,
	onConfirm,
	onCancel,
	isFullHeight,
	tracker: trackerOverride,
}: Props) {
	const tracker = useMemo(
		() => (trackerOverride === undefined ? defaultTracker() : trackerOverride),
		[trackerOverride],
	);
	const pickable = canPickCloseState(tracker);
	const states = useCloseStates(tracker);
	const choices = useMemo(
		() => buildStateChoices(states, currentIssue),
		[states, currentIssue],
	);
	// Held by key, not index, so it survives the list growing once states load.
	const [selectedKey, setSelectedKey] = useState<string | null>(null);

	const keys = choices.map(choice => choiceKey(choice));
	const effectiveKey =
		selectedKey !== null && keys.includes(selectedKey)
			? selectedKey
			: defaultChoiceKey(choices);
	const index = Math.max(0, keys.indexOf(effectiveKey));
	const selected = choices[index]!;

	useKeyboard(event => {
		if (!pickable) return;
		if (event.name !== 'left' && event.name !== 'right') return;
		const direction = event.name;
		setSelectedKey(current => {
			const from =
				current !== null && keys.includes(current)
					? current
					: defaultChoiceKey(choices);
			const next = cycleChoice(
				Math.max(0, keys.indexOf(from)),
				choices.length,
				direction,
			);
			return keys[next]!;
		});
	});

	const content = closeSpaceContent(spaceName, childSpaces);
	const layout = closeSpaceLayout(content, childSpaces.length, area);
	const rows = layout.children;
	const widthMethod = useWidthMethod();
	const skinToneWide = useTmuxSkinToneWide();
	const listed =
		rows.kind === 'all'
			? childSpaces
			: childSpaces.slice(0, rows.kind === 'some' ? rows.shown : 0);
	const childLines = [
		...listed.map(child =>
			closeChildRow(
				{...child, title: maybeStripSkinTones(child.title ?? '', skinToneWide)},
				dialogRowWidth(area),
				widthMethod,
			),
		),
		...(rows.kind === 'some' ? [`+${rows.more} more`] : []),
	];
	const childRows =
		childLines.length > 0 ? (
			<>
				{childLines.map(line => (
					<text
						key={line}
						{...dimText()}
						flexShrink={0}
						wrapMode="none"
						height={1}
					>
						{line}
					</text>
				))}
				<Gap />
			</>
		) : null;
	const stateRow = useRef<BoxRenderable>(null);
	const [rowWidth, setRowWidth] = useState<number | undefined>(undefined);
	const isNarrow = rowWidth !== undefined && rowWidth < STATE_ROW_ONE_LINE_COLS;

	if (!pickable) {
		return (
			<ConfirmDialog
				{...content}
				isFullHeight={isFullHeight}
				hasGaps={layout.gaps}
				onConfirm={async () => onConfirm()}
				onCancel={onCancel}
			>
				{childRows}
			</ConfirmDialog>
		);
	}

	return (
		<ConfirmDialog
			{...content}
			isFullHeight={isFullHeight}
			hasGaps={layout.gaps}
			hint={
				<text {...dimText()}>
					<span fg={terminalColor('cyan')}>←/→</span> change state ·{' '}
					<span fg={terminalColor('green')}>y/Enter</span> confirm ·{' '}
					<span fg={terminalColor('yellow')}>n/Esc</span> cancel
				</text>
			}
			onConfirm={async () => {
				await onConfirm(selected);
			}}
			onCancel={onCancel}
		>
			{childRows}
			<box
				ref={stateRow}
				flexDirection={isNarrow ? 'column' : 'row'}
				flexShrink={0}
				onSizeChange={() => {
					if (stateRow.current) setRowWidth(stateRow.current.width);
				}}
			>
				<text fg={terminalColor()} flexShrink={0} wrapMode="none" height={1}>
					Issue state:{isNarrow ? '' : ' '}
				</text>
				<text
					fg={terminalColor('cyan')}
					flexShrink={1}
					wrapMode="none"
					height={1}
				>
					‹ {choiceLabel(selected)} ›
				</text>
			</box>
			{layout.gaps && <Gap />}
		</ConfirmDialog>
	);
}

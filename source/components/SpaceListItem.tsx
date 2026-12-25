import {memo} from 'react';
import type {MouseEvent} from '@opentui/core';

import type {PipelineStatus, SpaceData} from '../types.ts';
import {COLORS} from '../types.ts';
import {programStatusDisplay} from '../program-status-display.ts';
import {getMainWorktreeColor} from '../git-status.ts';
import {resolveStateColor} from '../state-color-override.ts';
import {spaceAttention, type StationPlace} from '../rail-groups.ts';
import {shouldShowLoadingTitle} from '../space-utils.ts';
import {
	clipIssueKey,
	railPrefixWidth,
	rowPrefixWidth,
	ROW_ICON_CELLS,
	STATUS_ICON_CELLS,
	twoLineTitleIndent,
	titleSharesKeyLine,
} from '../list-view-sizing.ts';
import {resolveEmojiSlot} from '../emoji-rail-width.ts';
import {maybeStripSkinTones, useTmuxSkinToneWide} from '../tmux-skin-tone.ts';
import {truncateToWidth} from '../truncate-to-width.ts';
import {displayWidth} from '../text-measure.ts';
import type {ListLayout, ListPrimary} from '../config.ts';
import {resolveRowHighlight} from './row-highlight.ts';
import ClaudeAnimation from './ClaudeAnimation.tsx';
import {useWidthMethod} from './use-width-method.ts';
import {useAttentionFrame} from '../animation-clock.ts';

const REMOVED_MARK = ' removed';

/** Cells of highlight kept at each end of a row. */
export const ROW_PADDING_CELLS = 1;

/** Cells the tree's lines take at the start of a child's row. */
const TREE_CELLS = 2;

const ALONE: StationPlace = {kind: 'alone'};

interface Props {
	space: SpaceData;
	isSelected: boolean;
	width: number;
	layout: ListLayout;
	primary?: ListPrimary;
	/** Shown in place of the space's key. */
	label?: string;
	/** The agent finished a turn the user hasn't looked at (an unread space). */
	isUnread?: boolean;
	place?: StationPlace;
	/** The config's `state_colors:`, by status name. */
	stateColors?: Readonly<Record<string, string>>;
	/** The tracker's color for a workflow state, once it has read one. */
	trackerStateColor?: (stateName: string) => string | null;
	onSelect?: (name: string) => void;
}

interface PipelineIconStyle {
	color: string;
	icon: string;
}

/** Single-color pipeline icons. `progressing_dirty` is rendered specially
 *  (two chars, two colors) and intentionally not in this map. */
const PIPELINE_SINGLE: Record<
	Exclude<PipelineStatus, 'progressing_dirty'>,
	PipelineIconStyle
> = {
	passing: {color: 'green', icon: '✓'}, // ✓
	failing: {color: 'red', icon: '✗'}, // ✗
	progressing_clean: {color: 'yellow', icon: '◔'}, // ◔
};

const noTrackerColor = () => null;

function SpaceListItem({
	space,
	isSelected,
	width,
	layout,
	primary = 'key',
	label,
	isUnread = false,
	place = ALONE,
	stateColors,
	trackerStateColor = noTrackerColor,
	onSelect,
}: Props) {
	const handleClick = (event: MouseEvent) => {
		if (event.button === 0 && !space.isPending) {
			event.stopPropagation();
			onSelect?.(space.name);
		}
	};
	const isTwoLine = layout === 'two_line';
	const inlineTitle = titleSharesKeyLine({
		isTwoLine,
		isPending: space.isPending,
	});
	const statusInfo = programStatusDisplay(space.programStatus, isUnread);
	const attention = spaceAttention(space);
	const isQuestion = attention === 'question';

	// Pending rows always show the animation spinner
	const isWorking =
		space.isPending ||
		(space.programStatus?.status === 'working' &&
			space.programStatus.activity !== 'compacting');

	// Both approval requests and questions blink, but with different colors
	const needsAttention = attention !== null;

	const blinkOn = useAttentionFrame(needsAttention) % 2 === 0;
	const skinToneWide = useTmuxSkinToneWide();
	const widthMethod = useWidthMethod();

	// Rail icons: only meaningful when the branch has an open PR. When
	// `pipeline` is null (no PR, or fetch failed), both the pipeline icon and
	// the comment icon are hidden — even if a stale unresolvedCommentCount
	// lingered from a previous fetch.
	const pipeline = space.railStatus?.pipeline ?? null;
	const commentCount =
		pipeline === null ? 0 : (space.railStatus?.unresolvedCommentCount ?? 0);
	// Conflict indicator only meaningful when there's an open PR (pipeline !== null).
	const hasConflict =
		pipeline === null ? false : (space.railStatus?.hasConflict ?? false);
	const pipelineToken = pipeline
		? pipeline === 'progressing_dirty'
			? '◐◑'
			: PIPELINE_SINGLE[pipeline].icon
		: '';
	const prefixCells = railPrefixWidth({
		pipelineIcon: pipelineToken,
		commentCount,
		hasConflict,
	});

	// Optional profile emoji rendered to the left of the Claude status icon.
	//
	// Three states:
	//   - undefined: user has no emoji config at all → render no prefix,
	//     keeping the row visually identical to master.
	//   - "" (empty string): emoji slot is configured but blank → render
	//     two spaces so rows still line up with their emoji-bearing siblings.
	//   - "🎸" / "🐝" / etc.: render the glyph, measured the way the title
	//     beside it is, so multi-cell emoji reserve the right number of cells.
	const emojiSlot = resolveEmojiSlot(
		maybeStripSkinTones(space.profileEmoji, skinToneWide),
	);
	const emoji = emojiSlot?.text;
	const emojiCells = emoji ? displayWidth(emoji, widthMethod) : 0;
	const emojiPrefixCells = rowPrefixWidth(
		emoji ? {emoji, width: emojiCells} : undefined,
	);
	const emojiNeedsSeparator = emojiSlot?.needsSeparator ?? false;

	// A highlighted cell at each end keeps the emoji and the rail icons off the
	// edges of the selection bar.
	const isChild = place.kind === 'child';
	const leftPadCells = ROW_PADDING_CELLS + (isChild ? TREE_CELLS : 0);
	const contentWidth = Math.max(0, width - leftPadCells - ROW_PADDING_CELLS);

	// The status icon must stay visible like the rail icons do, so on a rail
	// too narrow for the emoji, the status icon and the rail icons together,
	// the key line drops the emoji.
	// A held partner's row drops it too where its removed mark would not fit.
	const markFits =
		!space.removedPartner ||
		contentWidth - emojiPrefixCells - ROW_ICON_CELLS - prefixCells >
			REMOVED_MARK.length;
	const keyLineEmoji =
		emojiPrefixCells + STATUS_ICON_CELLS + prefixCells <= contentWidth &&
		markFits
			? emoji
			: undefined;
	const keyLineEmojiCells = keyLineEmoji ? emojiPrefixCells : 0;

	// Calculate available width for title
	// Format: "[emoji ] ✢ STA-123 title…   [pipeline] [(N)]", with emoji on the
	// far left, rail icons right-aligned. They reserve space by shrinking
	// the title budget.
	// A hand-narrowed rail (STA-2040) can leave fewer columns than the key
	// needs. The key is clipped to what is left after the emoji, the status
	// icon and the rail icons, so it ends where the icons begin instead of
	// running under them. At ordinary widths the clip changes nothing.
	const twoLineIndent = twoLineTitleIndent(
		keyLineEmoji ? {emoji: keyLineEmoji, width: emojiCells} : undefined,
	);
	// A space whose title has not loaded keeps its key first, or its first line
	// would be empty.
	const titleLeads =
		primary === 'title' &&
		!space.isPending &&
		Boolean(space.linearIssue?.title);
	const titleTakesKeyLine = titleLeads && !inlineTitle;
	const firstLineCells = Math.max(
		0,
		contentWidth - keyLineEmojiCells - ROW_ICON_CELLS - prefixCells,
	);
	const secondLineCells = Math.max(0, contentWidth - twoLineIndent);
	const keyCells = titleTakesKeyLine ? secondLineCells : firstLineCells;
	const childCount = place.kind === 'parent' ? ` +${place.children}` : '';
	// A held partner's name gives way to its mark, so the row never passes
	// for a live partner; any other row's count gives way before its key.
	// The count gives way before the mark, which keeps at least a cell of the name.
	const heldSuffix = space.removedPartner
		? [childCount + REMOVED_MARK, REMOVED_MARK].find(
				suffix => suffix.length < keyCells,
			)
		: undefined;
	const issueKey = clipIssueKey(
		label ?? (place.kind === 'child' ? place.keyLabel : space.name),
		heldSuffix === undefined ? keyCells : keyCells - heldSuffix.length,
	);
	const hasIssueKey = issueKey.length > 0;
	const keySuffix =
		heldSuffix ??
		(issueKey.length + childCount.length <= keyCells ? childCount : '');
	// emoji prefix + icon (1) + space (1) [+ issueKey (variable) + space (1)] + rail suffix
	const fixedWidth =
		keyLineEmojiCells +
		(hasIssueKey ? 1 + 1 + issueKey.length + 1 : 1 + 1) +
		keySuffix.length +
		prefixCells;
	const availableTitleWidth = inlineTitle
		? Math.max(0, contentWidth - fixedWidth)
		: titleTakesKeyLine
			? firstLineCells
			: secondLineCells;

	// Truncate title (pending rows use their own title text)
	// Show "Loading…" while the Linear issue title is being fetched
	const title =
		space.pendingTitle ??
		space.linearIssue?.title ??
		(shouldShowLoadingTitle(space) ? 'Loading…' : '');
	const truncatedTitle = truncateToWidth(
		maybeStripSkinTones(title, skinToneWide),
		availableTitleWidth,
		widthMethod,
	);

	// Issue state color (applied to issue key).
	// Uses the exact color from the tracker's API so pappardelle always matches,
	// unless the user listed this state in `state_colors:` — see STA-2070. The
	// main-worktree branch below is deliberately left on raw tracker colors.
	const getStateColor = (): string | undefined => {
		if (space.isMainWorktree) {
			return getMainWorktreeColor(
				space.isDirty ?? false,
				trackerStateColor('In Progress') ?? 'gray',
				trackerStateColor('Done') ?? 'gray',
			);
		}

		const state = space.linearIssue?.state;
		if (!state) return undefined;
		return resolveStateColor(state.name, state.color, stateColors);
	};
	const stateColor = getStateColor();

	const {paint} = resolveRowHighlight({
		isSelected,
		needsAttention,
		blinkOn,
		isQuestion,
	});
	const gap = paint({});
	// Ends the left text, so it fills whatever the icons leave and carries the
	// highlight to them, and gives way first when the row is narrower than
	// `width`. Spaces past the room it is given are clipped.
	const filler = <span {...gap}>{' '.repeat(width)}</span>;
	const dimPaint = paint({dim: true});
	const leftPad =
		place.kind === 'child' ? (
			<>
				<span {...gap}>{' '.repeat(ROW_PADDING_CELLS)}</span>
				<span {...dimPaint}>{place.isLast ? '└─' : '├─'}</span>
			</>
		) : (
			<span {...gap}>{' '.repeat(leftPadCells)}</span>
		);
	const rightPad = <span {...gap}>{' '.repeat(ROW_PADDING_CELLS)}</span>;
	const leadPaint = paint({fg: stateColor, bold: !isChild});
	const titleSpan = (
		<span {...(titleLeads ? leadPaint : dimPaint)}>{truncatedTitle}</span>
	);
	const keySpans = (
		<>
			{hasIssueKey ? (
				<span {...(titleLeads ? dimPaint : leadPaint)}>{issueKey}</span>
			) : null}
			{keySuffix ? <span {...dimPaint}>{keySuffix}</span> : null}
		</>
	);

	const left = (
		<text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" height={1}>
			{leftPad}
			{keyLineEmoji ? (
				<span {...gap}>
					{emojiNeedsSeparator ? `${keyLineEmoji} ` : keyLineEmoji}
				</span>
			) : null}
			{isWorking ? (
				<ClaudeAnimation
					paint={paint({
						fg: space.isPending ? COLORS.CLAUDE_ORANGE : statusInfo.color,
						keepsColor: true,
					})}
				/>
			) : (
				<span {...paint({fg: statusInfo.color, dim: statusInfo.dim})}>
					{statusInfo.icon ?? '?'}
				</span>
			)}
			<span {...gap}> </span>
			{titleTakesKeyLine ? titleSpan : keySpans}
			{inlineTitle && truncatedTitle.length > 0 ? (
				<>
					{hasIssueKey ? <span {...dimPaint}> </span> : null}
					{titleSpan}
				</>
			) : null}
			{filler}
		</text>
	);

	// Rail icons, right-aligned: unresolved comment count, then the
	// merge-conflict indicator, then pipeline state flush at the far right.
	// The text never shrinks, so a row narrower than `width` clips its left
	// text and keeps these.
	const right = (
		<text flexShrink={0} wrapMode="none" height={1}>
			{commentCount > 0 ? (
				<>
					<span {...gap}> </span>
					<span {...paint({dim: true})}>{`(${commentCount})`}</span>
				</>
			) : null}
			{hasConflict ? (
				<>
					<span {...gap}> </span>
					<span {...paint({fg: 'red', bold: true})}>↯</span>
				</>
			) : null}
			{pipeline === 'progressing_dirty' ? (
				<>
					<span {...gap}> </span>
					<span {...paint({fg: 'yellow', bold: true})}>◐</span>
					<span {...paint({fg: 'red', bold: true})}>◑</span>
				</>
			) : pipeline ? (
				<>
					<span {...gap}> </span>
					<span {...paint({fg: PIPELINE_SINGLE[pipeline].color, bold: true})}>
						{PIPELINE_SINGLE[pipeline].icon}
					</span>
				</>
			) : null}
			{rightPad}
		</text>
	);

	const keyLine = (
		<box
			flexDirection="row"
			overflow="hidden"
			onMouseDown={isTwoLine ? undefined : handleClick}
		>
			{left}
			{right}
		</box>
	);

	if (!isTwoLine) return keyLine;

	// The second line is the title's, indented under the key. A pending row put
	// its title on the key line already, so its second line is blank padding —
	// still emitted, because every row has to be the same height.
	return (
		<box flexDirection="column" onMouseDown={handleClick}>
			{keyLine}
			<box flexDirection="row" overflow="hidden">
				<text
					flexGrow={1}
					flexShrink={1}
					minWidth={0}
					wrapMode="none"
					height={1}
				>
					{place.kind === 'parent' ? (
						<>
							<span {...gap}>{' '.repeat(ROW_PADDING_CELLS)}</span>
							<span {...dimPaint}>│</span>
							<span {...gap}>{' '.repeat(twoLineIndent - 1)}</span>
						</>
					) : (
						<span {...gap}>{' '.repeat(leftPadCells + twoLineIndent)}</span>
					)}
					{titleTakesKeyLine ? keySpans : inlineTitle ? null : titleSpan}
					{filler}
				</text>
			</box>
		</box>
	);
}

export default memo(SpaceListItem);

import {
	buildHelpLines,
	headingText,
	buildHelpRows,
	helpFooter,
	HELP_CHROME_ROWS,
} from '../components/help-rows.ts';
import {formatVersionLine} from '../help-version-line.ts';
import {
	canPickCloseState,
	closeLayout,
	closeSpaceContent,
	STATE_ROW_ONE_LINE_COLS,
	type CloseLayout,
} from '../close-state-choice.ts';
import {agentPickerHeight, agentPickerWidth} from '../agent-profile-picker.ts';
import {
	displayWidth,
	POPUP_WIDTH_METHOD,
	wrappedLineCount,
} from '../text-measure.ts';
import type {ConfirmPopupProps, PopupSpec} from './spec.ts';

export type ClientSize = {cols: number; rows: number};
export type PopupSize = {width: number; height: number};

const CONFIRM_MAX_WIDTH = 72;
// Border (1 each side) plus paddingX={2} on the dialog Box.
const HORIZONTAL_CHROME = 6;
const VERTICAL_PADDING = 2;
// Border (1 each side) plus paddingY={1}.
const VERTICAL_CHROME = 2 + VERTICAL_PADDING;
const CONFIRM_HINT = 'Press y or Enter to confirm, n or Esc to cancel';
const CLOSE_SPACE_HINT = '←/→ change state · y/Enter confirm · n/Esc cancel';

// tmux refuses a popup as tall as the client when a status line is on.
const STATUS_LINE_ROWS = 2;

function clamp(size: PopupSize, client: ClientSize): PopupSize {
	return {
		width: Math.max(1, Math.min(size.width, client.cols)),
		height: Math.max(1, Math.min(size.height, client.rows - STATUS_LINE_ROWS)),
	};
}

function fraction(client: ClientSize): PopupSize {
	return {
		width: Math.floor(client.cols * 0.8),
		height: Math.floor(client.rows * 0.8),
	};
}

function lines(text: string, inner: number): number {
	return wrappedLineCount(text, inner, POPUP_WIDTH_METHOD);
}

function confirmTextRows(
	{title, message, detail}: ConfirmPopupProps,
	inner: number,
	hint: string,
): number {
	return (
		lines(title, inner) +
		lines(message, inner) +
		(detail ? lines(detail, inner) : 0) +
		lines(hint, inner)
	);
}

function confirmHeight(
	props: ConfirmPopupProps,
	inner: number,
	hint: string,
): number {
	// A blank row under the title, the message and the detail.
	const gaps = props.detail ? 3 : 2;
	return VERTICAL_CHROME + confirmTextRows(props, inner, hint) + gaps;
}

function closeHint(picksState: boolean): string {
	return picksState ? CLOSE_SPACE_HINT : CONFIRM_HINT;
}

function closeStateRows(inner: number): number {
	return inner < STATE_ROW_ONE_LINE_COLS ? 2 : 1;
}

/** The cells a row has in a dialog drawn `area` wide, inside its border and padding. */
export function dialogRowWidth(area: PopupSize): number {
	return area.width - HORIZONTAL_CHROME;
}

/**
 * How a Close Space dialog drawn in `area` lists its `children` child spaces
 * and spaces its sections. `picksState` is whether it has an issue state row.
 */
export function closeSpaceLayout(
	content: ConfirmPopupProps,
	children: number,
	area: PopupSize,
	picksState: boolean,
): CloseLayout {
	return closeLayout(
		area.height - closeControlRows(content, dialogRowWidth(area), picksState),
		children,
		picksState,
	);
}

/**
 * What a Close Space dialog drawn in `area` leaves out so its question, issue
 * state and keys all show: its padding, then its title, which the question
 * repeats, then its note.
 */
export function closeSpaceText(
	content: ConfirmPopupProps,
	area: PopupSize,
	picksState: boolean,
): {title?: string; detail?: string; hasPadding: boolean} {
	const {title, detail} = content;
	const inner = dialogRowWidth(area);
	let missing = closeControlRows(content, inner, picksState) - area.height;
	const fits = (rows: number): boolean => {
		if (missing <= 0) return true;
		missing -= rows;
		return false;
	};

	const hasPadding = fits(VERTICAL_PADDING);
	const hasTitle = fits(lines(title, inner));
	const hasDetail = !detail || fits(lines(detail, inner));
	return {
		title: hasTitle ? title : undefined,
		detail: hasDetail ? detail : undefined,
		hasPadding,
	};
}

/** A Close Space dialog's rows besides its child list and blank rows. */
function closeControlRows(
	content: ConfirmPopupProps,
	inner: number,
	picksState: boolean,
): number {
	return (
		VERTICAL_CHROME +
		confirmTextRows(content, inner, closeHint(picksState)) +
		(picksState ? closeStateRows(inner) : 0)
	);
}

export function popupSize(spec: PopupSpec, client: ClientSize): PopupSize {
	switch (spec.kind) {
		case 'confirm': {
			const width = Math.min(CONFIRM_MAX_WIDTH, client.cols - 4);
			const inner = width - HORIZONTAL_CHROME;
			const height = confirmHeight(spec.props, inner, CONFIRM_HINT);
			return clamp({width, height}, client);
		}

		case 'close-space': {
			const width = Math.min(CONFIRM_MAX_WIDTH, client.cols - 4);
			const inner = width - HORIZONTAL_CHROME;
			const {spaceName, childSpaces, tracker} = spec.props;
			const picksState = canPickCloseState(tracker);
			const content = closeSpaceContent(spaceName, childSpaces);
			// One row for each child, then their margin.
			const childRows = childSpaces.length > 0 ? childSpaces.length + 1 : 0;
			// The issue state row, then its margin.
			const stateRows = picksState ? closeStateRows(inner) + 1 : 0;
			const height =
				confirmHeight(content, inner, closeHint(picksState)) +
				childRows +
				stateRows;
			const size = clamp({width, height}, client);
			const layout = closeSpaceLayout(
				content,
				childSpaces.length,
				size,
				picksState,
			);
			// Without its blank rows, a list that fits whole leaves rows over.
			return layout.gaps || layout.children.kind !== 'all'
				? size
				: {
						...size,
						height: closeControlRows(content, inner, picksState) + childRows,
					};
		}

		case 'help': {
			const {
				customKeybindings,
				globalShortcuts,
				commitSha,
				installedVersion,
				isDevBuild,
			} = spec.props;
			const rows = buildHelpRows(customKeybindings, globalShortcuts);
			const shortcutRows = [
				...rows.fixed,
				...rows.overridable,
				...rows.globalShortcuts,
			];
			const customRows = rows.extraCustom;
			const rowWidth = Math.max(
				...[...shortcutRows, ...customRows].map(
					row =>
						rows.maxKeyLength +
						1 +
						displayWidth(row.description, POPUP_WIDTH_METHOD),
				),
			);
			const lines = buildHelpLines(rows);
			const height = HELP_CHROME_ROWS + lines.length;
			const maxHeight = client.rows - STATUS_LINE_ROWS;
			const contentWidth = Math.max(
				rowWidth,
				...lines.map(line =>
					line.kind === 'heading'
						? displayWidth(headingText(line.segments), POPUP_WIDTH_METHOD)
						: 0,
				),
				displayWidth(
					formatVersionLine(installedVersion, commitSha, isDevBuild),
					POPUP_WIDTH_METHOD,
				),
				displayWidth(helpFooter(height > maxHeight), POPUP_WIDTH_METHOD),
			);
			return clamp({width: contentWidth + HORIZONTAL_CHROME, height}, client);
		}

		case 'agent-profile': {
			return clamp(
				{
					width: agentPickerWidth(client.cols),
					height: agentPickerHeight(spec.props.options.length),
				},
				client,
			);
		}

		case 'prompt': {
			return clamp(
				{
					width: Math.min(96, Math.floor(client.cols * 0.8)),
					height: Math.min(20, Math.floor(client.rows * 0.82)),
				},
				client,
			);
		}

		case 'errors':
		case 'issue': {
			return clamp(fraction(client), client);
		}
	}
}

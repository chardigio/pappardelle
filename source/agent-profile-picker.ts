import {rankByFuzzyMatch} from './profile-picker.ts';
import {POPUP_WIDTH_METHOD} from './text-measure.ts';
import {truncateToWidth} from './truncate-to-width.ts';

export type AgentProfileChoice = {name: string; source: string};

/** What the popup shows, resolved by the TUI, which holds the current override. */
export type AgentProfileRequest = {
	options: AgentProfileChoice[];
	/** Preselected row: the current pick, else the no-pick row. */
	selected: string;
	/** The profile's own agent profile, marked "(default)" in the list. */
	profileDefault: string;
};

export const AGENT_POPUP_MAX_VISIBLE = 16;

/** The row named '' stands for "no pick": the space launches on its own. */
export const PROFILE_AGENT_LABEL = "profile's agent";

/**
 * What `a` shows on a row of the profile list: the no-pick row, then every
 * agent profile. `profileDefault` is '' on the deferred row, whose profile
 * isn't known until idow fetches the issue.
 */
export function agentProfileRequest(
	agentProfiles: AgentProfileChoice[],
	profileDefault: string,
	picked: string | undefined,
): AgentProfileRequest {
	return {
		options: [
			{
				name: '',
				source:
					profileDefault === ''
						? "whichever the issue's profile uses"
						: "no pick, the space's own",
			},
			...agentProfiles,
		],
		selected: picked ?? '',
		profileDefault,
	};
}

/**
 * The picks after `name` was chosen on the row `key`. A name is kept even
 * when it is the profile's own agent profile: the space may launch on another
 * by itself (the one it last ran, a station chef's), and a pick is what moves it.
 */
export function withAgentProfilePick(
	picks: Record<string, string>,
	key: string,
	name: string,
): Record<string, string> {
	const {[key]: _previous, ...rest} = picks;
	return name === '' ? rest : {...rest, [key]: name};
}

/**
 * Rows of the picker besides the options: border, title and its margin, hint
 * and its margin.
 */
export const AGENT_PICKER_CHROME_ROWS = 6;

/** Border and paddingX={1} on both sides. */
const HORIZONTAL_CHROME = 4;

/** The picker's hint, which sets its minimum width. */
export const AGENT_PICKER_HINT =
	'↑/↓ select · / filter · Enter choose · Esc cancel';

/** Names longer than this are cut so the source column keeps its room. */
export const AGENT_PICKER_NAME_MAX_WIDTH = 32;

export function cutAgentProfileName(name: string): string {
	return truncateToWidth(name, AGENT_PICKER_NAME_MAX_WIDTH, POPUP_WIDTH_METHOD);
}

/** Room for the "↑/↓ N more" rows once the list scrolls. */
const SCROLL_MARKER_ROWS = 2;

/** Rows the picker needs to show `optionCount` options without scrolling. */
export function agentPickerHeight(optionCount: number): number {
	return (
		AGENT_PICKER_CHROME_ROWS +
		Math.min(optionCount, AGENT_POPUP_MAX_VISIBLE) +
		(optionCount > AGENT_POPUP_MAX_VISIBLE ? SCROLL_MARKER_ROWS : 0)
	);
}

/** Columns the picker wants: 60% of the client, but never narrower than its hint. */
export function agentPickerWidth(clientCols: number): number {
	return Math.max(
		Math.floor(clientCols * 0.6),
		AGENT_PICKER_HINT.length + HORIZONTAL_CHROME,
	);
}

/**
 * How many options fit in a picker `height` rows tall, and whether the
 * "↑/↓ N more" rows fit beside them. tmux shrinks a popup that doesn't fit the
 * client, and output taller than the popup scrolls its first rows out of
 * view. A popup too short for both drops the markers to keep one option.
 */
export function agentPopupList(
	optionCount: number,
	height: number,
): {rows: number; scrollMarkers: boolean} {
	const room = height - AGENT_PICKER_CHROME_ROWS;
	if (optionCount <= Math.min(AGENT_POPUP_MAX_VISIBLE, room))
		return {rows: optionCount, scrollMarkers: false};
	const rows = Math.min(AGENT_POPUP_MAX_VISIBLE, room - SCROLL_MARKER_ROWS);
	return rows >= 1
		? {rows, scrollMarkers: true}
		: {rows: 1, scrollMarkers: false};
}

export function agentProfileLabel(name: string): string {
	return name || PROFILE_AGENT_LABEL;
}

/**
 * Narrow the list to the agent profiles whose name (or the profile's-agent
 * label) matches the query; see rankByFuzzyMatch.
 */
export function filterAgentProfiles(
	options: AgentProfileChoice[],
	query: string,
): AgentProfileChoice[] {
	return rankByFuzzyMatch(options, query, option => [
		agentProfileLabel(option.name),
	]);
}

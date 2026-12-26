import {
	determineProfileForInput,
	matchProfiles,
	matchProfilesByInputKeyPrefix,
	getDefaultProfile,
	getProfileEmoji,
	DEFERRED_PROFILE_DISPLAY_NAME,
	inputKeyPrefix,
	type ConfigLoad,
	type PappardelleConfig,
} from './config.ts';
import {typedText, type KeyPress} from './key-press.ts';

/**
 * The new-session flow used to be one keystroke: type a prompt, hit Enter, and
 * whatever profile the keywords happened to match is what you got, and the only
 * way to override it was to bend the prompt text around a keyword. This module
 * backs a second stage where that inferred profile is merely the *pre-selected*
 * entry in a list of every profile, so overriding costs an arrow key instead of
 * a reworded prompt. Enter-Enter therefore reproduces the old behavior exactly.
 *
 * All of it is pure so the ordering, scrolling, and key handling can be tested
 * without a renderer.
 */

/** Rows of the picker visible at once. Longer lists scroll. */
export const PICKER_MAX_VISIBLE = 4;

export type ProfileOption = {
	kind: 'profile' | 'deferred';
	/** The `--profile` value this row spawns under; null for the deferred row. */
	name: string | null;
	displayName: string;
	/** Keywords in the prompt that selected this profile; empty for non-matches. */
	matchedKeywords: string[];
	/** The issue-key prefix this profile claims by name. */
	matchedPrefix?: string;
	/** True for the config's `default_profile`, wherever it lands in the list. */
	isDefault: boolean;
	/** True when a `keyword!` in the prompt forced this profile to the front. */
	enforced: boolean;
	/**
	 * Ticket-rail emoji slot for this profile, with the rail's exact three-state
	 * semantics: `undefined` for "nobody configured an emoji", `''` for "slot
	 * reserved but empty". Resolved here rather than in the component so the
	 * picker and the rail always agree about which profile wears which glyph.
	 */
	emoji: string | undefined;
};

export function deferredOption(config: PappardelleConfig): ProfileOption {
	return {
		kind: 'deferred',
		name: null,
		displayName: DEFERRED_PROFILE_DISPLAY_NAME,
		matchedKeywords: [],
		isDefault: false,
		enforced: false,
		emoji: getProfileEmoji(undefined, config),
	};
}

/**
 * Order every profile for the picker: the profile that would have been chosen
 * automatically first, then any other keyword matches by descending score, then
 * the default profile, then the rest in config declaration order.
 *
 * The last three groups are the same list an unmatched prompt produces, so a
 * keyword match only ever inserts rows at the top and pushes everything else
 * down. Without the default's reserved slot the list would silently reshuffle
 * the moment a keyword hit: a `default_profile` declared eleventh in the config
 * sits first for a blank prompt and eleventh for a matched one, which puts the
 * most-used fallback out of reach exactly when the guess is most likely wrong.
 *
 * For an issue key the ranking comes from the key's prefix rather than
 * keywords, behind the deferred row — a key is a name, not a description, so
 * there are no keywords to score, but the prefix still says which profiles
 * could own it. Beads IDs carry a prefix too — the issue source ahead of the
 * last hyphen — but a database nobody named in `tracker_projects` is claimed by
 * no profile, so its key falls through to the default-led list rather than
 * leading with a deferred row that resolves to nothing.
 *
 * The tail keeps config declaration order rather than sorting alphabetically:
 * that is the order the user wrote their profiles in, which is the closest thing
 * we have to their own sense of priority.
 */
export function buildProfileOptions(
	config: PappardelleConfig,
	input: string,
	beadsPrefix?: string,
): ProfileOption[] {
	// Blank input is deliberately NOT an early return: the picker is on screen
	// from the moment the dialog opens, so it needs the same default-first list
	// an unmatched prompt would produce. `matchProfiles` already yields nothing
	// for empty input, which lands us in the no-match branch below.
	const trimmed = input.trim();

	const defaultName = getDefaultProfile(config).name;
	const matches = matchProfiles(config, trimmed);

	const toOption = (
		name: string,
		matchedKeywords: string[],
		enforced: boolean,
		matchedPrefix?: string,
	): ProfileOption | null => {
		const profile = config.profiles[name];
		if (!profile) return null;
		return {
			kind: 'profile',
			name,
			displayName: profile.display_name,
			matchedKeywords,
			...(matchedPrefix ? {matchedPrefix} : {}),
			isDefault: name === defaultName,
			enforced,
			emoji: getProfileEmoji(profile, config),
		};
	};

	const ordered: ProfileOption[] = [];
	const seen = new Set<string>();

	const prefix = inputKeyPrefix(config, trimmed, beadsPrefix);
	const prefixMatches = matchProfilesByInputKeyPrefix(
		config,
		trimmed,
		beadsPrefix,
	);
	if (prefixMatches.length > 0) {
		ordered.push(deferredOption(config));
		for (const match of prefixMatches) {
			const option = toOption(
				match.name,
				[],
				false,
				match.explicit && prefix ? prefix : undefined,
			);
			if (option && !seen.has(match.name)) {
				seen.add(match.name);
				ordered.push(option);
			}
		}
	}

	for (const match of matches) {
		const option = toOption(match.name, match.matchedKeywords, match.enforced);
		if (option && !seen.has(match.name)) {
			seen.add(match.name);
			ordered.push(option);
		}
	}

	// The default profile takes the next slot whether or not a keyword matched.
	// With no match it leads the list, which keeps Enter-Enter equivalent to the
	// old single Enter; with a match it is the first fallback under the guess.
	if (!seen.has(defaultName)) {
		const option = toOption(defaultName, [], false);
		if (option) {
			seen.add(defaultName);
			ordered.push(option);
		}
	}

	for (const name of Object.keys(config.profiles)) {
		if (seen.has(name)) continue;
		const option = toOption(name, [], false);
		if (option) ordered.push(option);
	}

	return ordered;
}

/**
 * The picker's rows for an input. An input the picker would skip (a bare number,
 * an unclaimed issue key) gets just the deferred row when there is another
 * agent profile to launch with, so `a` has a row to act on and the profile is
 * still left to idow.
 *
 * Input naming an existing space leads with the profile it was saved with:
 * idow saves whichever profile is picked, so Enter-Enter on a preselected
 * guess would otherwise replace it.
 */
export function pickerOptions(
	config: PappardelleConfig,
	input: string,
	canOverrideAgent = false,
	savedProfile?: string,
	beadsPrefix?: string,
): ProfileOption[] {
	const selection = determineProfileForInput(config, input, beadsPrefix);
	if (
		canOverrideAgent &&
		selection?.kind === 'deferred' &&
		!selection.canPick
	) {
		return [deferredOption(config)];
	}

	const options = buildProfileOptions(config, input, beadsPrefix);
	const saved = options.find(
		option => option.kind === 'profile' && option.name === savedProfile,
	);
	return saved
		? [saved, ...options.filter(option => option !== saved)]
		: options;
}

export type PromptSubmit =
	/** Blank input: stay where you are. */
	| {kind: 'none'}
	/**
	 * Spawn without showing the picker. Used for bare numbers and for issue keys
	 * whose prefix no profile claims, where the profile is resolved downstream by
	 * idow from the fetched issue's tracker project — there is nothing meaningful
	 * to preselect — unless there is an agent profile to swap in.
	 */
	| {kind: 'spawn'; profileName: string | null}
	/** Advance to the picker with these options, index 0 preselected. */
	| {kind: 'pick'; options: ProfileOption[]};

/**
 * Decide what the first Enter does. Keeping this separate from the component
 * makes the backwards-compatibility guarantee (an unclaimed issue key still
 * spawns on a single Enter with no `--profile`, and a claimed one still spawns
 * that way on Enter-Enter) something a test can pin down.
 *
 * `canOverrideAgent` breaks that guarantee on purpose for unclaimed keys (see
 * pickerOptions).
 */
export function resolvePromptSubmit(
	load: ConfigLoad,
	input: string,
	canOverrideAgent = false,
	beadsPrefix?: string,
): PromptSubmit {
	const trimmed = input.trim();
	if (!trimmed) return {kind: 'none'};
	// An invalid config could start the space with the wrong profile and team prefix.
	if (load.kind === 'invalid') return {kind: 'none'};
	if (load.kind === 'missing') return {kind: 'spawn', profileName: null};
	const {config} = load;

	const selection = determineProfileForInput(config, trimmed, beadsPrefix);
	if (!selection) return {kind: 'spawn', profileName: null};

	if (
		selection.kind === 'deferred' &&
		!selection.canPick &&
		!canOverrideAgent
	) {
		return {kind: 'spawn', profileName: null};
	}

	const options = pickerOptions(
		config,
		trimmed,
		canOverrideAgent,
		undefined,
		beadsPrefix,
	);
	if (options.length === 0) {
		return {
			kind: 'spawn',
			profileName: selection.kind === 'resolved' ? selection.name : null,
		};
	}

	return {kind: 'pick', options};
}

export type PickerWindow = {
	start: number;
	end: number;
	/** Items scrolled off the top; drives the "↑ N more" affordance. */
	above: number;
	/** Items scrolled off the bottom. */
	below: number;
};

/**
 * Slide a fixed-height window over the option list so the selection stays
 * visible, anchoring to whichever edge the selection ran past.
 */
export function computePickerWindow(
	total: number,
	selectedIndex: number,
	maxVisible: number,
): PickerWindow {
	if (total <= 0) return {start: 0, end: 0, above: 0, below: 0};

	const height = Math.max(1, Math.min(maxVisible, total));
	const clamped = Math.max(0, Math.min(selectedIndex, total - 1));

	// Stay pinned to the top until the selection would fall off the bottom, then
	// track it one row at a time. Stateless by design: the window is a pure
	// function of the selection, so re-entering the picker can't strand it.
	const start =
		clamped < height ? 0 : Math.min(clamped - height + 1, total - height);

	const end = Math.min(total, start + height);
	return {start, end, above: start, below: total - end};
}

export type PickerKeyResult = {
	action: 'move' | 'submit' | 'back' | 'agent' | 'ignore';
	index: number;
};

/**
 * Movement clamps rather than wraps, matching the main space list: arrowing
 * past the end of a four-item list should not silently teleport you back to the
 * profile you were trying to move away from.
 */
export function handleProfilePickerKey(
	key: KeyPress,
	selectedIndex: number,
	total: number,
): PickerKeyResult {
	if (key.name === 'escape') {
		return {action: 'back', index: selectedIndex};
	}

	if (key.name === 'return') {
		if (total <= 0) return {action: 'ignore', index: selectedIndex};
		return {action: 'submit', index: selectedIndex};
	}

	const input = typedText(key);
	if (input === 'a') {
		if (total <= 0) return {action: 'ignore', index: selectedIndex};
		return {action: 'agent', index: selectedIndex};
	}

	if (key.name === 'up' || input === 'k') {
		return {action: 'move', index: Math.max(0, selectedIndex - 1)};
	}

	if (key.name === 'down' || input === 'j') {
		return {action: 'move', index: Math.min(total - 1, selectedIndex + 1)};
	}

	return {action: 'ignore', index: selectedIndex};
}

/**
 * Narrow a list to the items with a label containing the query's characters
 * in order, tightest match first: `sh` finds `sol-high` ahead of
 * `sonnet-high`. An item's best-scoring label counts. Among equal scores a
 * label the query spells out in full comes first, so typing `sta-1` reaches
 * `STA-1` ahead of `STA-10`; other ties keep the list's own order.
 */
export function rankByFuzzyMatch<T>(
	items: readonly T[],
	query: string,
	labels: (item: T) => string[],
): T[] {
	const needle = query.toLowerCase().replaceAll(/\s+/g, '');
	if (!needle) return [...items];

	const score = (label: string): number => {
		const haystack = label.toLowerCase();
		let position = haystack.indexOf(needle[0]!);
		if (position === -1) return Number.POSITIVE_INFINITY;
		let total = position;
		for (const char of needle.slice(1)) {
			const next = haystack.indexOf(char, position + 1);
			if (next === -1) return Number.POSITIVE_INFINITY;
			total += next - position - 1;
			position = next;
		}

		return total;
	};

	const spelledOut = (label: string): boolean =>
		label.toLowerCase().replaceAll(/\s+/g, '') === needle;

	return items
		.map((item, index) => ({
			item,
			index,
			score: Math.min(...labels(item).map(label => score(label))),
			isExact: labels(item).some(label => spelledOut(label)),
		}))
		.filter(row => Number.isFinite(row.score))
		.sort(
			(a, b) =>
				a.score - b.score ||
				Number(b.isExact) - Number(a.isExact) ||
				a.index - b.index,
		)
		.map(row => row.item);
}

/** Matches a profile row by its display name or its config key. */
export function filterProfileOptions(
	options: readonly ProfileOption[],
	query: string,
): ProfileOption[] {
	return rankByFuzzyMatch(options, query, option => [
		option.displayName,
		option.name ?? '',
	]);
}

/** `query` is null until `/` starts filtering. */
export type FilterablePickerState = {
	query: string | null;
	index: number;
	/** Where the highlight was when the filter opened, for Esc to go back to. */
	indexBeforeQuery?: number;
};

export type FilterablePickerKeyResult = {
	state: FilterablePickerState;
	/** `select` is Enter on a filtered list: the caller decides what picking means. */
	action?: 'submit' | 'back' | 'agent' | 'select';
};

/**
 * handleProfilePickerKey plus a `/` filter. While filtering, every printable
 * key is part of the query, so `j`/`k`/`a` are text, and Esc leaves the filter
 * rather than the picker. `total` is the length of the list as filtered.
 */
export function handleFilterablePickerKey(
	state: FilterablePickerState,
	key: KeyPress,
	total: number,
): FilterablePickerKeyResult {
	const input = typedText(key);
	if (state.query === null) {
		if (input === '/') {
			return {state: {query: '', index: 0, indexBeforeQuery: state.index}};
		}
		const result = handleProfilePickerKey(key, state.index, total);
		switch (result.action) {
			case 'move': {
				return {state: {...state, index: result.index}};
			}

			case 'submit':
			case 'back':
			case 'agent': {
				return {state, action: result.action};
			}

			case 'ignore': {
				return {state};
			}
		}
	}

	if (key.name === 'escape') {
		return {state: {query: null, index: state.indexBeforeQuery ?? 0}};
	}
	if (key.name === 'return')
		return total > 0 ? {state, action: 'select'} : {state};
	if (key.name === 'up') {
		return {state: {...state, index: Math.max(0, state.index - 1)}};
	}

	if (key.name === 'down') {
		return {
			state: {
				...state,
				index: Math.max(0, Math.min(total - 1, state.index + 1)),
			},
		};
	}

	if (key.name === 'backspace' || key.name === 'delete') {
		return {state: {...state, query: state.query.slice(0, -1), index: 0}};
	}

	if (input) {
		return {state: {...state, query: state.query + input, index: 0}};
	}

	return {state};
}

/**
 * Bracketed paste arrives as one event rather than keys. Only an open filter
 * takes it, and a leading `/` opens the filter as typing it would.
 */
export function pasteIntoFilterablePicker(
	state: FilterablePickerState,
	text: string,
): FilterablePickerState {
	const line = text.replaceAll(/[\r\n\t]+/g, ' ').trim();
	if (state.query === null) {
		return line.startsWith('/')
			? {query: line.slice(1), index: 0, indexBeforeQuery: state.index}
			: state;
	}

	return line ? {...state, query: state.query + line, index: 0} : state;
}

/**
 * Which of the two stacked frames owns the double outline.
 *
 * Both boxes are on screen at all times, so the outline is the only thing
 * telling you where your keystrokes are going. The focused box gets the heavy
 * double rule at full brightness, the idle one a dim round rule.
 */
export function focusFrame(isFocused: boolean): {
	borderStyle: 'double' | 'round';
	isDim: boolean;
} {
	return isFocused
		? {borderStyle: 'double', isDim: false}
		: {borderStyle: 'round', isDim: true};
}

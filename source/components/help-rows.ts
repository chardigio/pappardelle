import type {KeybindingConfig} from '../config.ts';
import {programStatusDisplay} from '../program-status-display.ts';

export type HelpRow = {key: string; description: string; isCustom: boolean};

/** Default descriptions for overridable keys. */
const defaultKeyDescriptions: Record<string, string> = {
	g: 'Open PR / MR in browser',
	i: 'Open issue in browser',
	d: 'Open IDE',
	o: 'Open workspace (apps, links, etc.)',
	p: 'Git pull',
	e: 'Show errors',
	K: 'Close all done/canceled spaces',
	s: 'Jump to the sous-chef (main agent)',
};

const fixedShortcuts: HelpRow[] = [
	{key: 'j / ↓', description: 'Move down', isCustom: false},
	{key: 'k / ↑', description: 'Move up', isCustom: false},
	{
		key: 'PgUp / PgDn',
		description: 'Move between the agents and the rail',
		isCustom: false,
	},
	{key: 'Enter / →', description: 'Focus agent pane', isCustom: false},
	{key: 'n', description: 'New space', isCustom: false},
	{key: 'x / Del', description: 'Close space', isCustom: false},
	{key: '/', description: 'Search spaces', isCustom: false},
	{key: 'U', description: 'Update to latest release', isCustom: false},
	{key: 'q', description: 'Quit', isCustom: false},
	{key: '?', description: 'Show this help', isCustom: false},
];

function describe(kb: KeybindingConfig): string {
	return kb.name + (kb.send_to_claude || kb.send_skill ? ' → agent' : '');
}

/** Format a tmux-style global shortcut (e.g. `M-s`, `M-S`, `C-g`) for display in the help guide. */
export function formatGlobalShortcutKey(tmuxKey: string): string {
	const parts = tmuxKey.split('-');
	const key = parts.pop() ?? tmuxKey;
	const mods = new Set(parts);
	let prefix = '';
	if (mods.has('C')) prefix += '⌃';
	if (mods.has('S') || /^[A-Z]$/.test(key)) prefix += '⇧';
	if (mods.has('M')) prefix += '⌥';
	return `${prefix}${/^[A-Z]$/.test(key) ? key.toLowerCase() : key}`;
}

/** Build the Global Shortcuts rows for the help overlay based on active layout capabilities. */
export function buildGlobalHelpRows(
	sousChefKey: string | null,
	hasSessionShortcuts: boolean,
): HelpRow[] {
	const rows: HelpRow[] = [];
	if (sousChefKey) {
		rows.push({
			key: formatGlobalShortcutKey(sousChefKey),
			description: 'Jump to the sous-chef (main agent)',
			isCustom: false,
		});
	}

	if (hasSessionShortcuts) {
		rows.push(
			{
				key: '⇧⌥s',
				description: 'Toggle floating sous-chef overlay',
				isCustom: false,
			},
			{
				key: '⌥f',
				description: 'Jump to next space needing attention',
				isCustom: false,
			},
			{
				key: '⌥r',
				description: 'Focus rail',
				isCustom: false,
			},
			{
				key: '⌥j / ⌥k',
				description: 'Cycle next / previous space',
				isCustom: false,
			},
		);
	}

	return rows;
}

export function buildHelpRows(
	customKeybindings: KeybindingConfig[] = [],
	globalShortcuts: HelpRow[] = [],
): {
	fixed: HelpRow[];
	overridable: HelpRow[];
	globalShortcuts: HelpRow[];
	extraCustom: HelpRow[];
	maxKeyLength: number;
} {
	const customByKey = new Map(customKeybindings.map(kb => [kb.key, kb]));

	// Overridden defaults show the custom description, disabled ones are
	// omitted, and the rest keep their default text.
	const overridable: HelpRow[] = [];
	for (const [key, defaultDesc] of Object.entries(defaultKeyDescriptions)) {
		const custom = customByKey.get(key);
		if (custom?.disabled) continue;
		overridable.push(
			custom
				? {key, description: describe(custom), isCustom: true}
				: {key, description: defaultDesc, isCustom: false},
		);
	}

	const extraCustom = customKeybindings
		.filter(kb => !kb.disabled && !(kb.key in defaultKeyDescriptions))
		.map(kb => ({key: kb.key, description: describe(kb), isCustom: true}));

	const maxKeyLength = Math.max(
		...[
			...fixedShortcuts,
			...overridable,
			...globalShortcuts,
			...extraCustom,
		].map(row => row.key.length),
	);

	return {
		fixed: fixedShortcuts,
		overridable,
		globalShortcuts,
		extraCustom,
		maxKeyLength,
	};
}

/** Part of a heading; a segment without a color takes the heading's own. */
export type HeadingSegment = {text: string; color?: string};

export function headingText(segments: readonly HeadingSegment[]): string {
	return segments.map(segment => segment.text).join('');
}

/** The rail's own status icon, in the rail's color for it. */
function railIcon(
	...display: Parameters<typeof programStatusDisplay>
): HeadingSegment {
	const {icon, color} = programStatusDisplay(...display);
	return {text: icon ?? '', color};
}

export type HelpLine =
	| {kind: 'row'; row: HelpRow}
	| {kind: 'heading'; segments: HeadingSegment[]}
	| {kind: 'blank'};

/**
 * Rows the overlay spends outside the shortcut list: border and padding (4),
 * the title, version line and margin (3), and the margin and footer (2).
 */
export const HELP_CHROME_ROWS = 9;

export function helpFooter(isScrolling: boolean): string {
	return isScrolling
		? 'j/k scroll · Esc, Enter, or ? to close'
		: 'Press Esc, Enter, or ? to close';
}

/** The shortcut list as one flat run of rows, which is what scrolls. */
export function buildHelpLines(rows: {
	fixed: HelpRow[];
	overridable: HelpRow[];
	globalShortcuts?: HelpRow[];
	extraCustom: HelpRow[];
}): HelpLine[] {
	const lines: HelpLine[] = [...rows.fixed, ...rows.overridable].map(row => ({
		kind: 'row',
		row,
	}));
	if (rows.globalShortcuts && rows.globalShortcuts.length > 0) {
		lines.push(
			{kind: 'blank'},
			{kind: 'heading', segments: [{text: 'Global Shortcuts'}]},
			{kind: 'blank'},
			...rows.globalShortcuts.map(row => ({kind: 'row' as const, row})),
		);
	}

	if (rows.extraCustom.length > 0) {
		lines.push(
			{kind: 'blank'},
			{kind: 'heading', segments: [{text: 'Custom Commands'}]},
			{kind: 'blank'},
			...rows.extraCustom.map(row => ({kind: 'row' as const, row})),
		);
	}
	// Split so the legend fits the width the shortcut rows already need.
	lines.push(
		{kind: 'blank'},
		{
			kind: 'heading',
			segments: [
				{text: 'Program status: '},
				{text: '✢', color: programStatusDisplay({status: 'working'}).color},
				{text: ' working · '},
				railIcon({status: 'idle'}),
				{text: ' idle · '},
				railIcon({status: 'idle'}, true),
				{text: ' unread'},
			],
		},
		{
			kind: 'heading',
			segments: [
				{text: '                '},
				railIcon({status: 'blocked', kind: 'question'}),
				{text: ' question · '},
				railIcon({status: 'blocked', kind: 'permission'}),
				{text: ' blocked · '},
				railIcon({status: 'error'}),
				{text: ' error'},
			],
		},
	);

	return lines;
}

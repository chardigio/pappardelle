import {AUTO_REMOVE_STATE_TYPES} from './auto-remove.ts';
import {IN_REVIEW_COLOR, normalizeStateName} from './state-color-override.ts';
import type {SpaceData} from './types.ts';

/**
 * Tracker-neutral buckets for a workflow state, so a rail group can claim
 * every "done" status without listing each tracker's spelling of it.
 */
export const STATUS_CATEGORIES = ['todo', 'in_progress', 'done'] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

/** One entry of `list_view.groups` in `.pappardelle.yml`. */
export interface RailGroupConfig {
	name: string;
	color: string;
	statuses?: string[];
	categories?: StatusCategory[];
}

export interface RailGroup {
	id: string;
	name: string;
	color: string;
	/** Normalized with `normalizeStateName`. */
	statuses: string[];
	categories: StatusCategory[];
}

export type RailAttention = 'approval' | 'question';

/** Where a space's row sits in the tree the rail draws of a station. */
export type StationPlace =
	| {kind: 'alone'}
	| {kind: 'parent'; children: number}
	| {kind: 'child'; keyLabel: string; isLast: boolean};

export type RailRow =
	| {kind: 'header'; group: RailGroup; count: number}
	| {kind: 'space'; space: SpaceData; place: StationPlace}
	| {kind: 'pending'; space: SpaceData};

export const DEFAULT_RAIL_GROUPS: readonly RailGroupConfig[] = [
	{name: 'In Progress', color: '#4b9fea', categories: ['todo', 'in_progress']},
	{name: 'In Review', color: IN_REVIEW_COLOR, statuses: ['In Review']},
	{name: 'Done', color: '#4caf50', categories: ['done']},
];

const TODO_STATE_TYPES: ReadonlySet<string> = new Set([
	'unstarted',
	'backlog',
	'triage',
	'open',
]);

export function railGroupId(name: string): string {
	return normalizeStateName(name);
}

export function railGroupsFromConfig(
	configs: readonly RailGroupConfig[] = DEFAULT_RAIL_GROUPS,
): RailGroup[] {
	return configs.map(config => ({
		id: railGroupId(config.name),
		name: config.name,
		color: config.color,
		statuses: (config.statuses ?? []).map(status => normalizeStateName(status)),
		categories: config.categories ?? [],
	}));
}

/**
 * A space with no issue behind it: the main worktree, where the sous-chef
 * runs, and the partner agents from `agents:`. Agent spaces lead the rail in
 * the workspace box, outside any status group, and never take a title line.
 */
export function isAgentSpace(space: SpaceData): boolean {
	return space.isMainWorktree === true || space.isPartnerAgent === true;
}

export function statusCategoryOf(stateType: string): StatusCategory {
	if (AUTO_REMOVE_STATE_TYPES.has(stateType)) return 'done';
	if (TODO_STATE_TYPES.has(stateType)) return 'todo';
	return 'in_progress';
}

/**
 * Which group a workspace belongs in; null for an agent space. An exact status
 * name beats a category, so a repo can pull one in-progress status (such as
 * "In Review" or "QA") out of the group that takes the rest of its category.
 */
export function railGroupOf(
	space: SpaceData,
	groups: readonly RailGroup[],
): RailGroup | null {
	if (isAgentSpace(space)) return null;
	const first = groups[0] ?? null;
	const state = (space.trackerIssue ?? space.linearIssue)?.state;
	if (!state) return first;

	const name = normalizeStateName(state.name);
	const byStatus = groups.find(group => group.statuses.includes(name));
	if (byStatus) return byStatus;

	const category = statusCategoryOf(state.type);
	return groups.find(group => group.categories.includes(category)) ?? first;
}

/** What a blocked agent is waiting on, or null when it isn't blocked. */
export function spaceAttention(space: SpaceData): RailAttention | null {
	if (space.programStatus?.status !== 'blocked') return null;
	return space.programStatus.kind === 'question' ? 'question' : 'approval';
}

type StationRow = {space: SpaceData; place: StationPlace};

const ALONE: StationPlace = {kind: 'alone'};

/**
 * Each space followed by its children, both in their incoming order. A child
 * whose parent is not among `spaces` keeps its own place.
 */
export function nestStations(spaces: readonly SpaceData[]): StationRow[] {
	const listed = new Set(spaces.map(space => space.name));
	const isNested = (space: SpaceData) =>
		space.parent !== undefined && listed.has(space.parent);
	return spaces
		.filter(space => !isNested(space))
		.flatMap((space): StationRow[] => {
			const children = spaces.filter(child => child.parent === space.name);
			if (children.length === 0) return [{space, place: ALONE}];
			return [
				{space, place: {kind: 'parent', children: children.length}},
				...children.map((child, index) => ({
					space: child,
					place: {
						kind: 'child' as const,
						keyLabel: isAgentSpace(space)
							? partnerChildKeyLabel(
									child.name,
									children.map(sibling => sibling.name),
								)
							: childKeyLabel(child.name, space.name),
						isLast: index === children.length - 1,
					},
				})),
			];
		});
}

/**
 * The key a child's row shows. Its parent's row is right above it, so the key
 * is cut to what the parent's does not already say: what it adds to the
 * parent's key (beads' `epic.1`), or its number when both are in one project
 * (501 for RXAI-501 under RXAI-488).
 */
export function childKeyLabel(key: string, parent: string): string {
	if (key.startsWith(`${parent}.`)) return key.slice(parent.length);
	const project = parent.slice(0, parent.lastIndexOf('-') + 1);
	return project && key.startsWith(project) ? key.slice(project.length) : key;
}

/**
 * The key a partner agent's child shows. A partner's name is no issue key, so
 * the child is cut to its number only when all its siblings share its project
 * (159 for STE-159), and two projects' numbers can't be told apart.
 */
export function partnerChildKeyLabel(
	key: string,
	siblings: readonly string[],
): string {
	const project = key.slice(0, key.lastIndexOf('-') + 1);
	return project && siblings.every(sibling => sibling.startsWith(project))
		? key.slice(project.length)
		: key;
}

function unnested(spaces: readonly SpaceData[]): StationRow[] {
	return spaces.map(space => ({space, place: ALONE}));
}

function spaceRows(rows: readonly StationRow[]): RailRow[] {
	return rows.map(({space, place}) =>
		space.isPending ? {kind: 'pending', space} : {kind: 'space', space, place},
	);
}

/**
 * The ungrouped rail: agent spaces, each partner agent with its child spaces
 * under it, then the rest of the display list by station.
 */
export function flatRailRows(displaySpaces: readonly SpaceData[]): RailRow[] {
	const agentNames = new Set(
		displaySpaces.filter(space => isAgentSpace(space)).map(space => space.name),
	);
	const leads = (space: SpaceData) =>
		isAgentSpace(space) ||
		(space.parent !== undefined && agentNames.has(space.parent));
	return [
		...spaceRows(nestStations(displaySpaces.filter(space => leads(space)))),
		...spaceRows(nestStations(displaySpaces.filter(space => !leads(space)))),
	];
}

/**
 * Search results: the matches as they are, with no headers. They are ranked,
 * so no child is moved under its parent.
 */
export function searchRailRows(matches: readonly SpaceData[]): RailRow[] {
	return spaceRows(unnested(matches));
}

/**
 * The grouped rail. Spaces keep their incoming order inside each group, so the
 * newest-first order holds whatever their status history. A starting session
 * has no status yet; it shows at the top of the first group. The narrow layout
 * has too few rows to spare for headers, so it keeps the group order without
 * them. A child is listed under its parent, in the parent's group whatever its
 * own status, and a partner agent's child under the partner, above the groups.
 */
export function buildRailRows(options: {
	displaySpaces: readonly SpaceData[];
	groups: readonly RailGroup[];
	headers?: boolean;
}): RailRow[] {
	const {displaySpaces, groups, headers = true} = options;
	const agents: SpaceData[] = [];
	const pending: SpaceData[] = [];
	const members = new Map<string, SpaceData[]>();
	const listed = new Map(displaySpaces.map(space => [space.name, space]));
	for (const space of displaySpaces) {
		if (space.isPending) {
			pending.push(space);
			continue;
		}

		const parent =
			space.parent === undefined ? undefined : listed.get(space.parent);
		const group = railGroupOf(parent ?? space, groups);
		if (!group) {
			agents.push(space);
			continue;
		}

		const bucket = members.get(group.id) ?? [];
		bucket.push(space);
		members.set(group.id, bucket);
	}

	const groupRows: RailRow[] = [];
	for (const group of groups) {
		const spaces = members.get(group.id) ?? [];
		const starting = group === groups[0] ? pending : [];
		if (spaces.length === 0 && starting.length === 0) continue;

		if (headers)
			groupRows.push({
				kind: 'header',
				group,
				count: spaces.length + starting.length,
			});
		for (const space of starting) groupRows.push({kind: 'pending', space});
		groupRows.push(...spaceRows(nestStations(spaces)));
	}

	return [...spaceRows(nestStations(agents)), ...groupRows];
}

/** The rows the rail draws outside a search: by status group, or flat. */
export function drawnRailRows(options: {
	displaySpaces: readonly SpaceData[];
	grouped: boolean;
	groups: readonly RailGroup[];
	headers?: boolean;
}): RailRow[] {
	const {grouped, ...rest} = options;
	return grouped ? buildRailRows(rest) : flatRailRows(rest.displaySpaces);
}

/**
 * Where the selection goes when the selected space leaves the rail, read from
 * `rows` as drawn before it left. A child stays in its station: the next
 * sibling, else the one above, else its parent. Any other row, or a child
 * whose whole station left, goes to the next row still listed, else the one
 * above. Undefined when `selected` had no row or no row is still listed.
 */
export function railSelectionAfterRemoval(
	rows: readonly RailRow[],
	selected: string,
	listed: ReadonlySet<string>,
): string | undefined {
	const spaces = rows.filter(row => row.kind === 'space');
	const at = spaces.findIndex(row => row.space.name === selected);
	const row = spaces[at];
	if (!row) return undefined;
	const below = spaces.slice(at + 1).filter(row => listed.has(row.space.name));
	const above = spaces
		.slice(0, at)
		.reverse()
		.filter(row => listed.has(row.space.name));
	const {parent} = row.space;
	const isSibling = (other: (typeof spaces)[number]) =>
		other.place.kind === 'child' && other.space.parent === parent;
	const inStation =
		row.place.kind === 'child'
			? (below.find(other => isSibling(other)) ??
				above.find(other => isSibling(other)) ??
				above.find(other => other.space.name === parent))
			: undefined;
	return (inStation ?? below[0] ?? above[0])?.space.name;
}

/**
 * The leading agent rows with the partner agents' children, which the
 * workspace box draws, and the rows after them, which the rail box draws.
 * Navigation keeps walking the rows as one list.
 */
export function splitAgentRows(rows: readonly RailRow[]): {
	agents: RailRow[];
	spaces: RailRow[];
} {
	// A child's row only ever follows its parent's, so one in the leading run
	// is a partner's.
	const firstSpace = rows.findIndex(
		row =>
			!(
				isSpaceRow(row) &&
				(isAgentSpace(row.space) ||
					(row.kind === 'space' && row.place.kind === 'child'))
			),
	);
	const split = firstSpace === -1 ? rows.length : firstSpace;
	return {agents: rows.slice(0, split), spaces: rows.slice(split)};
}

/** The workspace box (main, the partner agents and their children) or the rail box. */
export type RailSection = 'agents' | 'spaces';

/** The section a row is in, as `splitAgentRows` cuts the rows. */
export function railSectionOf(
	rows: readonly RailRow[],
	index: number,
): RailSection {
	return index < splitAgentRows(rows).agents.length ? 'agents' : 'spaces';
}

/**
 * The row PgUp (to the agents) or PgDown (to the tickets) lands on, or -1 when
 * the selection is in that section already or it has no row to select. Each
 * section goes back to the space highlighted last in it, so a look at a
 * partner agent and back keeps the ticket; with none, the section's first row.
 */
export function sectionJumpRow(
	rows: readonly RailRow[],
	cursor: number,
	direction: 'up' | 'down',
	remembered: Partial<Record<RailSection, string>>,
): number {
	const target: RailSection = direction === 'up' ? 'agents' : 'spaces';
	if (railSectionOf(rows, cursor) === target) return -1;
	const split = splitAgentRows(rows).agents.length;
	const [start, end] = target === 'agents' ? [0, split] : [split, rows.length];
	const name = remembered[target];
	let first = -1;
	for (let index = start; index < end; index++) {
		const row = rows[index];
		if (!isSelectableRow(row) || row?.kind !== 'space') continue;
		if (row.space.name === name) return index;
		if (first === -1) first = index;
	}

	return first;
}

type SpaceRow = Extract<RailRow, {kind: 'space' | 'pending'}>;

export function isSpaceRow(row: RailRow | undefined): row is SpaceRow {
	return row?.kind === 'space' || row?.kind === 'pending';
}

export function isSelectableRow(row: RailRow | undefined): boolean {
	return row?.kind === 'space';
}

/**
 * Rows that take one line in any layout: an agent space has no title to show,
 * and a child shows its title beside its key.
 */
export function isOneLineRow(row: SpaceRow): boolean {
	return (
		isAgentSpace(row.space) ||
		(row.kind === 'space' && row.place.kind === 'child')
	);
}

/** Terminal lines a row takes. */
export function railRowHeight(row: RailRow, linesPerItem: number): number {
	return isSpaceRow(row) && !isOneLineRow(row) ? linesPerItem : 1;
}

/** The next row j (step 1) or k (step -1) lands on, or -1 at either end. */
export function nextSelectableRow(
	rows: readonly RailRow[],
	from: number,
	step: 1 | -1,
): number {
	for (
		let index = from + step;
		index >= 0 && index < rows.length;
		index += step
	) {
		if (isSelectableRow(rows[index])) return index;
	}

	return -1;
}

/**
 * The row the selected space sits on, or the first space row while the
 * selection has no row yet (before the first refresh lists it).
 */
export function resolveCursorRow(
	rows: readonly RailRow[],
	space: SpaceData | undefined,
): number {
	const spaceRow = space
		? rows.findIndex(
				row => row.kind === 'space' && row.space.name === space.name,
			)
		: -1;
	if (spaceRow !== -1) return spaceRow;
	return Math.max(0, nextSelectableRow(rows, -1, 1));
}

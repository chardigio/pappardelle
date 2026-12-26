// The keys a config file may set, so `config check` can name one that
// Pappardelle doesn't read, which is usually a misspelling. Each set of keys is
// typed by its config interface: a setting added there and not here fails the
// typecheck.

import {isAlias, isMap, isNode, parseDocument} from 'yaml';
import type {
	AgentProfileConfig,
	AppConfig,
	ApprovalClassifierConfig,
	ClaudeConfig,
	CommandConfig,
	CompanionSplitConfig,
	GitHubConfig,
	HooksConfig,
	IssueWatchlistConfig,
	JiraConfig,
	KeybindingConfig,
	LinkConfig,
	ListViewConfig,
	PaneLayoutConfig,
	PappardelleConfig,
	Profile,
	SousChefConfig,
	StationChefConfig,
	TerminalConfig,
	VcsConfig,
} from './config.ts';
import {formatKeyPath, type KeyPath} from './config-errors.ts';
import type {AutomationConfig} from './partner-automations.ts';
import type {
	PartnerAgentAttach,
	PartnerAgentConfig,
} from './partner-agent-config.ts';
import type {IssueTrackerConfig, VcsHostConfig} from './providers/types.ts';
import type {RailGroupConfig} from './rail-groups.ts';

type KnownKeys =
	/** A plain value, or a map whose keys are the user's own (`env`, `vars`). */
	| {kind: 'value'}
	| {kind: 'fields'; fields: Readonly<Record<string, KnownKeys>>}
	/** A list, or a map from the user's own names, of one kind of entry. */
	| {kind: 'each'; entry: KnownKeys};

const value: KnownKeys = {kind: 'value'};
const each = (entry: KnownKeys): KnownKeys => ({kind: 'each', entry});
const fields = <T>(
	known: Readonly<Record<keyof T & string, KnownKeys>>,
): KnownKeys => ({kind: 'fields', fields: known});

const commands = each(
	fields<CommandConfig>({
		name: value,
		run: value,
		continue_on_error: value,
		background: value,
	}),
);

const claude = fields<ClaudeConfig>({
	initialization_command: value,
	dangerously_skip_permissions: value,
	model: value,
	effort: value,
	extra_args: value,
});

const issueWatchlist = fields<IssueWatchlistConfig>({
	assignee: value,
	statuses: value,
	labels: value,
	key_prefixes: value,
	max_workspaces: value,
});

const companionSplits = each(
	fields<CompanionSplitConfig>({
		name: value,
		command: value,
		split: value,
		size: value,
	}),
);

const agentProfile = fields<AgentProfileConfig>({
	command: value,
	args: value,
	resume_args: value,
	is_claude: value,
	model: value,
	effort: value,
	mode: value,
	model_args: value,
	effort_args: value,
	mode_args: value,
	prompt_args: value,
	skill_prefix: value,
	env: value,
});

const partner = fields<PartnerAgentConfig>({
	emoji: value,
	description: value,
	agent_profile: value,
	initialization_command: value,
	instructions_file: value,
	attach: fields<PartnerAgentAttach>({
		socket: value,
		session: value,
		tmux: value,
		resize: value,
	}),
	automations: each(
		fields<AutomationConfig>({
			name: value,
			run: value,
			every: value,
			when: value,
			ignore: value,
		}),
	),
});

const profile = fields<Profile>({
	keywords: value,
	tracker_projects: value,
	display_name: value,
	emoji: value,
	team_prefix: value,
	claude,
	agent_profile: value,
	initialization_command: value,
	vars: value,
	github: fields<GitHubConfig>({label: value}),
	vcs: fields<VcsConfig>({label: value}),
	jira: fields<JiraConfig>({issue_type: value}),
	links: each(fields<LinkConfig>({url: value, title: value, if_set: value})),
	apps: each(
		fields<AppConfig>({
			name: value,
			path: value,
			command: value,
			if_set: value,
		}),
	),
	post_workspace_init: commands,
	post_worktree_init: commands,
	pre_workspace_deinit: commands,
	commands,
	companion_command: value,
	companion_splits: companionSplits,
	ide_command: value,
	issue_watchlist: issueWatchlist,
});

/** `experimental` is no setting any more; a config that has it is told to drop it as deprecated. */
const config = fields<PappardelleConfig & {experimental: unknown}>({
	version: value,
	default_profile: value,
	default_emoji: value,
	team_prefix: value,
	issue_tracker: fields<IssueTrackerConfig>({
		provider: value,
		base_url: value,
		default_issue_type: value,
	}),
	vcs_host: fields<VcsHostConfig>({provider: value, host: value}),
	claude,
	agent_profiles: each(agentProfile),
	agent_profile: value,
	agents: each(partner),
	initialization_command: value,
	issue_watchlist: issueWatchlist,
	auto_remove_when_done: value,
	sous_chef: fields<SousChefConfig>({
		enabled: value,
		agent_profile: value,
		key: value,
		emoji: value,
	}),
	station_chef: fields<StationChefConfig>({agent_profile: value}),
	status_notifications: value,
	approval_classifier: fields<ApprovalClassifierConfig>({
		command: value,
		model: value,
	}),
	backend: value,
	workspace_aware_agents: value,
	state_colors: value,
	companion_command: value,
	companion_splits: companionSplits,
	ide_command: value,
	post_workspace_init: commands,
	post_worktree_init: commands,
	pre_workspace_deinit: commands,
	terminal: fields<TerminalConfig>({app: value}),
	list_view: fields<ListViewConfig>({
		layout: value,
		primary: value,
		group_by: value,
		groups: each(
			fields<RailGroupConfig>({
				name: value,
				color: value,
				statuses: value,
				categories: value,
			}),
		),
	}),
	layout: fields<PaneLayoutConfig>({
		rail_width: value,
		claude_width: value,
		companion_width: value,
	}),
	hooks: fields<HooksConfig>({post_workspace_create: commands}),
	keybindings: each(
		fields<KeybindingConfig>({
			key: value,
			name: value,
			run: value,
			send_to_claude: value,
			send_skill: value,
			disabled: value,
		}),
	),
	profiles: each(profile),
	experimental: value,
});

/** The path of each key under `node` that isn't known. A value of the wrong type is the validator's to report. */
function unknownIn(node: unknown, known: KnownKeys, at: KeyPath): KeyPath[] {
	if (typeof node !== 'object' || node === null || known.kind === 'value')
		return [];
	const pathOf = (key: string): KeyPath => [
		...at,
		Array.isArray(node) ? Number(key) : key,
	];
	if (known.kind === 'each')
		return Object.entries(node).flatMap(([key, entry]) =>
			unknownIn(entry, known.entry, pathOf(key)),
		);
	if (Array.isArray(node)) return [];
	return Object.entries(node).flatMap(([key, entry]) =>
		Object.hasOwn(known.fields, key)
			? unknownIn(entry, known.fields[key]!, pathOf(key))
			: [pathOf(key)],
	);
}

/** The top-level keys that carry an anchor: a place to keep settings that other keys alias. */
function anchoredKeys(content: string): Set<string> {
	const {contents} = parseDocument(content);
	if (!isMap(contents)) return new Set();
	return new Set(
		contents.items.flatMap(({key, value: node}) =>
			isNode(node) && !isAlias(node) && node.anchor ? [String(key)] : [],
		),
	);
}

/** The path of each key in a config file that Pappardelle doesn't read. */
export function unknownKeys(file: {
	content: string;
	layer: Record<string, unknown> | null;
}): string[] {
	const anchored = anchoredKeys(file.content);
	return unknownIn(file.layer, config, [])
		.filter(path => path.length > 1 || !anchored.has(String(path[0])))
		.map(path => formatKeyPath(path));
}

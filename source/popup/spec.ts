import type {AgentProfileRequest} from '../agent-profile-picker.ts';
import type {KeybindingConfig, PappardelleConfig} from '../config.ts';
import type {ChildSpace, StateChoice} from '../close-state-choice.ts';
import type {ConfigSnapshot} from '../config-repository.ts';
import type {LogEntry} from '../logger.ts';
import type {Checkout} from '../space-target.ts';
import type {HelpRow} from '../components/help-rows.ts';
import type {IssueTrackerProvider, TrackerIssue} from '../providers/types.ts';

export type ConfirmPopupProps = {
	title: string;
	message: string;
	detail?: string;
	processingMessage?: string;
	isDestructive: boolean;
};

export type CloseSpacePopupProps = {
	spaceName: string;
	currentIssue: TrackerIssue | null;
	/** Its open child spaces, which close with it. */
	childSpaces: ChildSpace[];
	tracker: IssueTrackerProvider;
};

export type HelpPopupProps = {
	customKeybindings: KeybindingConfig[];
	globalShortcuts?: HelpRow[];
	commitSha: string;
	installedVersion?: string | null;
	isDevBuild?: boolean;
};

export type ErrorsPopupProps = {errors: LogEntry[]};

export type IssuePopupProps = {argv: string[]; title: string};

export type PromptPopupProps = {
	/** The config read when the dialog was asked for. */
	snapshot: ConfigSnapshot;
	tracker: IssueTrackerProvider;
	checkout: Checkout;
	savedProfileFor?: (
		input: string,
		config: PappardelleConfig | null,
	) => string | undefined;
	hasPopup: boolean;
};

export type PromptSubmission = {
	prompt: string;
	profileName: string | null;
	inputIsIssueKey: boolean;
	agentProfileName: string | null;
};

export type PopupSpec =
	| {kind: 'confirm'; props: ConfirmPopupProps}
	| {kind: 'close-space'; props: CloseSpacePopupProps}
	| {kind: 'help'; props: HelpPopupProps}
	| {kind: 'errors'; props: ErrorsPopupProps}
	| {kind: 'issue'; props: IssuePopupProps}
	| {kind: 'agent-profile'; props: AgentProfileRequest}
	| {kind: 'prompt'; props: PromptPopupProps};

export type PopupKind = PopupSpec['kind'];

export type ConfirmPayload = {
	choice?: StateChoice;
	agentProfile?: string;
	promptSubmission?: PromptSubmission;
};

/** What a dialog in a popup can ask of the TUI. */
export type PopupActions = {
	/** Resolves once the TUI has finished what the answer asked for. */
	confirm: (payload?: ConfirmPayload) => Promise<void>;
	cancel: () => void;
	clearErrors: () => Promise<void>;
	subscribeErrors?: (push: (errors: LogEntry[]) => void) => () => void;
};

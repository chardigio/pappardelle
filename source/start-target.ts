/** What the TUI needs to start a space's sessions without showing it. */
export type StartTarget = {
	key: string;
	issueTitle: string | undefined;
	/** Set for the main checkout only: a space's worktree comes from its record. */
	worktreePath: string | undefined;
	/** What the rail shows in place of the key, if anything. */
	label: string | undefined;
	/** A partner row: one not in `agents:` now starts nothing. */
	partner: boolean;
	/** End an agent back at its shell and start it again. */
	relaunch?: true;
};

/**
 * A partner's target, from its name alone: right after a config reload the
 * rail may not list a partner that was just added.
 */
export function partnerStartTarget(name: string): StartTarget {
	return {
		key: name,
		issueTitle: undefined,
		worktreePath: undefined,
		label: undefined,
		partner: true,
	};
}

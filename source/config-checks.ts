/**
 * The checks a config file that wasn't read could settle, off where one is
 * missing from what is checked.
 */
export type ConfigChecks = {
	/** A setting that must be there is. */
	requiredKeys: boolean;
	/** What one setting needs of another is there, like the agent profile it names. */
	references: boolean;
};

export const WHOLE_CONFIG: ConfigChecks = {
	requiredKeys: true,
	references: true,
};

/** What settings refer to elsewhere in the config; everything, when references aren't checked. */
export type References = {
	agentProfiles: Pick<ReadonlySet<string>, 'has'>;
	workspaceAware: boolean;
};

/** Whether a required setting is only missing from the files that were read. An empty key reads as null, and any other file overrides it. */
export function mayBeElsewhere(value: unknown, checks: ConfigChecks): boolean {
	return (value ?? undefined) === undefined && !checks.requiredKeys;
}

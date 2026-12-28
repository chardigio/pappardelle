import {agentRuns} from './agent-state.ts';
import type {AgentListing} from './backend-port.ts';
import {partnerKeys, type SpaceIdentity} from './space-identity.ts';

/**
 * What a hard restart brings back of the spaces it takes down: all of them
 * but the partner agents that were stopped, with only their shell or
 * companion still up.
 */
export function keysToBringBack(
	takenDown: Iterable<string>,
	identities: readonly SpaceIdentity[],
	agents: AgentListing,
): string[] {
	const partners = partnerKeys(identities);
	return [...takenDown].filter(key => {
		if (!partners.has(key) || agents.kind === 'unavailable') return true;
		const facts = agents.facts.get(key);
		return facts !== undefined && agentRuns(facts);
	});
}

/**
 * The spaces of one repo that `pappardelle restart --hard` took down, for the
 * repo's next TUI to start again. Rex keeps the spaces its own server restart
 * took down apart (see rex/block-meta.ts).
 */
export interface RestoredSpacesDao {
	mark(keys: readonly string[]): Promise<void>;
	/** The marked keys, forgotten as they are read. */
	take(): Promise<string[]>;
}

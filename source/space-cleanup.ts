// What a closed space leaves in the stores. Every close path, the reaper's
// included, ends here.

import {removeResumeFiles} from './resume-launch.ts';
import {partnerKeys, type SpaceIdentity} from './space-identity.ts';
import type {StateDaos} from './state-daos.ts';

/**
 * Forget a closed space's program status and its resume records: a space
 * closed on purpose comes back with nothing to restore.
 */
export async function forgetClosedSpace(
	daos: Pick<StateDaos, 'programStatus' | 'resumeRecords' | 'stateDir'>,
	repo: string,
	key: string,
): Promise<void> {
	await Promise.all([
		removeResumeFiles(daos.stateDir, repo, key),
		daos.programStatus.remove(key),
		daos.resumeRecords.remove(key),
	]);
}

/** Forget a partner's conversation, so its next start is fresh and runs its first prompt. */
export async function forgetConversation(
	daos: Pick<StateDaos, 'agentSessions' | 'resumeRecords'>,
	key: string,
): Promise<void> {
	await Promise.all([
		daos.agentSessions.clear(key),
		daos.resumeRecords.remove(key, {kind: 'agent'}),
	]);
}

/**
 * Forget the conversations of the partners `kept` leaves out: those taken out
 * of `agents:`, or whose last child closed, while no TUI ran to close them.
 */
export async function forgetRemovedPartners(
	daos: Pick<StateDaos, 'agentSessions' | 'resumeRecords'>,
	identities: readonly SpaceIdentity[],
	kept: ReadonlySet<string>,
): Promise<void> {
	for (const key of partnerKeys(identities))
		if (!kept.has(key)) await forgetConversation(daos, key);
}

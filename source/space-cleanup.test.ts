import {expect, test} from 'bun:test';
import {recordAgentSessions, testState} from '../test/helpers/state.ts';
import {keptSessionKeys, recordPartnerIdentities} from './partner-agents.ts';
import {forgetRemovedPartners} from './space-cleanup.ts';
import {mainIdentity, newSpaceIdentity} from './space-identity.ts';
import {readStations} from './space-parents-sqlite.ts';
import {stateDbPath} from './state-db.ts';

test('a TUI start forgets the conversations of removed partners and of nothing else', async () => {
	const {daos, repo, stateDir, innerSocket} = await testState({
		spaces: ['KID-1'],
	});
	const checkout = {repo, mainRoot: '/main', socket: innerSocket};
	await daos.spaceIdentities.moveCheckout(mainIdentity(checkout));
	await recordPartnerIdentities(
		daos.spaceIdentities,
		{agents: {bot: {}, held: {}, gone: {}}},
		checkout,
	);
	await daos.spaceIdentities.record(
		newSpaceIdentity({
			repo,
			key: 'CLOSED-1',
			worktreePath: '/worktrees/CLOSED-1',
			socket: innerSocket,
		}),
	);
	await daos.spaceParents.record({
		key: 'KID-1',
		parent: 'held',
		kind: 'partner',
	});
	const keys = ['main', 'bot', 'held', 'gone', 'KID-1', 'CLOSED-1'];
	for (const key of keys) {
		recordAgentSessions(stateDbPath(stateDir), repo, key, {
			codex: {sessionId: key},
		});
		await daos.resumeRecords.commitLaunch(key, {kind: 'agent'}, key);
	}

	const stations = readStations(daos);
	const named = daos.spaceIdentities.list();
	if (stations.kind === 'unreadable') throw stations.error;
	if (named.kind === 'unreadable') throw named.error;
	await forgetRemovedPartners(
		daos,
		named.identities,
		keptSessionKeys(
			['main', 'KID-1'],
			{agents: {bot: {}}},
			stations.stations,
			new Set(named.identities.map(({key}) => key)),
		),
	);

	const left = keys.filter(key => key !== 'gone');
	expect(keys.filter(key => daos.agentSessions.read(key, 'codex'))).toEqual(
		left,
	);
	expect(
		keys.filter(key => daos.resumeRecords.launchHash(key, {kind: 'agent'})),
	).toEqual(left);
});

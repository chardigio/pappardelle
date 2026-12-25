import {expect, test} from 'bun:test';
import {fakeRex} from '../../test/helpers/fake-rex.ts';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {
	dedicatedSessionLabel,
	invalidateRepoSession,
	listSessions,
	resolveRepoSession,
	type RexPlace,
} from './blocks.ts';
import {prepareStateDb} from '../state-prepare.ts';
import {rexCliClient} from './client.ts';
import {readStateSettings} from '../state-env.ts';

const REPO = 'relabel';

test('a repo session an agent renamed is still found, and gets its label back', async () => {
	const fake = fakeRex();
	const place: RexPlace = {server: null, sessionId: null, blockId: null};
	const created = await resolveRepoSession(REPO, place, fake.client, {
		create: true,
	});
	if (!created.ok || created.value.kind !== 'session')
		throw new Error('no session created');
	const {sessionId} = created.value;
	fake.sessions.get(sessionId)!.label = 'sous-chef-relay-dismiss';
	invalidateRepoSession(REPO, fake.client);

	const again = await resolveRepoSession(REPO, place, fake.client, {
		create: false,
	});

	expect(again.ok && again.value).toEqual({
		kind: 'session',
		sessionId,
		label: dedicatedSessionLabel(REPO),
	});
	expect(fake.sessions.get(sessionId)!.label).toBe(dedicatedSessionLabel(REPO));
	expect(fake.sessions.size).toBe(1);
});

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: another process finds the renamed repo session from the state database and relabels it',
	async () => {
		const settings = readStateSettings(process.env);
		await prepareStateDb({settings});
		const iso = await startIsolatedRex();
		const place: RexPlace = {
			server: iso.server,
			sessionId: null,
			blockId: null,
		};
		const created = await resolveRepoSession(REPO, place, iso.client, {
			create: true,
		});
		if (!created.ok || created.value.kind !== 'session')
			throw new Error('no session created');
		const {sessionId} = created.value;
		const renamed = await iso.client.call(
			'session.set_label',
			{label: 'pappardelle-kj6y'},
			{sessionId},
		);
		expect(renamed.ok).toBe(true);

		const otherProcess = rexCliClient({
			server: iso.server,
			env: iso.env,
			stateDb: settings.dbPath,
		});
		const found = await resolveRepoSession(REPO, place, otherProcess, {
			create: false,
		});

		expect(found.ok && found.value).toEqual({
			kind: 'session',
			sessionId,
			label: dedicatedSessionLabel(REPO),
		});
		const sessions = await listSessions(iso.client);
		expect(sessions.ok && sessions.value).toEqual([
			{session_id: sessionId, label: dedicatedSessionLabel(REPO)},
		]);
	},
);

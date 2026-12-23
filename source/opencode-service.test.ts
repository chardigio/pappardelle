import {expect, test} from 'bun:test';
import type {ReportedTurn} from './agent-endpoint.ts';
import {opencodeService} from './opencode-service.ts';
import {idsInTurn, ProgramStatusStore} from './program-status.ts';

const CWD = '/work/repo';
const ENDED = 1_798_009_871_379;

type Listed = {
	id: string;
	time: {updated: number; busy?: number; idle?: number; viewed?: number};
};

const finished = (id: string, at: number): Listed => ({
	id,
	time: {updated: at, busy: at - 5000, idle: at, viewed: at},
});

const named = async (turn: ReportedTurn | null, sessions: Listed[]) => {
	const service = opencodeService(
		{command: {executable: 'opencode', env: {}, cwd: CWD}, turn},
		async (_executable, args) => ({
			kind: 'exited',
			code: 0,
			stdout:
				args[0] === 'service'
					? 'http://127.0.0.1:4096\n'
					: JSON.stringify({
							data: sessions.map(session => ({
								...session,
								location: {directory: CWD},
							})),
						}),
			stderr: '',
		}),
	);
	const session = await service.session();
	return session.kind === 'session' ? session.id : null;
};

const MAIN = finished('ses_main', ENDED);
const LATER = finished('ses_partner', ENDED + 60_000);

test('the last viewed session is not taken when its last turn ended at another time than the agent reported', async () => {
	// The report reaches Pappardelle a moment after the turn ends.
	const turn: ReportedTurn = {kind: 'ended', at: ENDED + 300};
	expect(await named(turn, [MAIN])).toBe('ses_main');
	expect(await named(turn, [LATER, MAIN])).toBeNull();
	expect(await named(null, [LATER, MAIN])).toBe('ses_partner');
});

test('a turn that ends in a background tab does not name its session over the last viewed one', async () => {
	const background: Listed = {
		id: 'ses_background',
		time: {updated: ENDED, busy: ENDED - 5000, idle: ENDED, viewed: 1},
	};
	expect(
		await named({kind: 'ended', at: ENDED}, [
			background,
			finished('ses_shown', ENDED - 60_000),
		]),
	).toBeNull();
});

test('while the agent is in a turn, only a session it reported is taken', async () => {
	const running: Listed = {
		id: 'ses_main',
		time: {...MAIN.time, busy: ENDED + 5000},
	};
	// A partner removed mid-turn leaves a session that never went idle.
	const killed: Listed = {
		id: 'ses_partner',
		time: {updated: ENDED + 60_000, busy: ENDED + 50_000},
	};
	const reported: ReportedTurn = {kind: 'running', sessions: ['ses_main']};
	expect(await named(reported, [running])).toBe('ses_main');
	expect(await named(reported, [killed, running])).toBeNull();
});

test('a report without session ids takes the last viewed session only while it is in a turn', async () => {
	const turn: ReportedTurn = {kind: 'running', sessions: []};
	const running: Listed = {
		id: 'ses_main',
		time: {...MAIN.time, busy: ENDED + 5000},
	};
	expect(await named(turn, [running])).toBe('ses_main');
	expect(await named(turn, [LATER, running])).toBeNull();
});

test('no session is taken from an agent that has reported no turn', async () => {
	expect(await named({kind: 'unreported'}, [MAIN])).toBeNull();
});

test('the sessions in a turn are the ids OpenCode reports beside its own status, until it clears them', () => {
	const store = new ProgramStatusStore();
	store.apply({state: 'working', id: '', app: 'opencode'});
	store.apply({state: 'working', id: 'ses_main', app: 'opencode'});
	expect(idsInTurn(store.records())).toEqual(['ses_main']);
	store.apply({state: 'clear', id: 'ses_main'});
	store.apply({state: 'idle', id: '', app: 'opencode'});
	expect(idsInTurn(store.records())).toEqual([]);
});

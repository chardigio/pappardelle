import {isDeepStrictEqual} from '../../source/deep-equal.ts';
import type {
	QuestionRelay,
	QuestionRelayDao,
} from '../../source/question-relays.ts';

/** Question relays kept in memory, one per space, as the table keeps them. */
export function memoryRelays(
	initial: QuestionRelay[] = [],
): QuestionRelayDao & {
	rows: Map<string, QuestionRelay>;
} {
	const rows = new Map(initial.map(relay => [relay.key, relay]));
	return {
		rows,
		async save(relays) {
			for (const relay of relays) rows.set(relay.key, relay);
		},
		async transition(relay, to) {
			const row = rows.get(relay.key);
			if (
				row?.group !== relay.group ||
				!isDeepStrictEqual(row.state, relay.state)
			)
				return false;
			rows.set(relay.key, {...row, state: to});
			return true;
		},
		async markDialogEnded(group, at) {
			for (const [key, relay] of rows) {
				if (relay.group === group && relay.dialogEndedAt === null)
					rows.set(key, {...relay, dialogEndedAt: at});
			}
		},
		get: key => rows.get(key) ?? null,
		group: group => [...rows.values()].filter(relay => relay.group === group),
		list: () => [...rows.values()],
		async deleteGroups(groups) {
			for (const [key, relay] of rows) {
				if (groups.includes(relay.group)) rows.delete(key);
			}
		},
		async deleteRelays(keys) {
			for (const key of keys) rows.delete(key);
		},
	};
}

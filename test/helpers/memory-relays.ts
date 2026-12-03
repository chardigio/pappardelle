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
		get: key => rows.get(key) ?? null,
		group: group => [...rows.values()].filter(relay => relay.group === group),
		list: () => [...rows.values()],
		async deleteGroups(groups) {
			for (const [key, relay] of rows) {
				if (groups.includes(relay.group)) rows.delete(key);
			}
		},
	};
}

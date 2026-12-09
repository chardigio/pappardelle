// Which agents' reported statuses changed, as hc's event stream tells it.
//
// hc keeps every program's OSC 7501 report on its terminal and announces each
// change to a subscriber, so the rail hears an agent that only reports this
// way (codex, agy, pi, opencode) as soon as it does, not on its next refresh.

import type {CoreEvents, CoreNotification} from './client.ts';
import {KIND_LABEL, REPO_LABEL, SPACE_LABEL} from './terminals.ts';

/** How long to wait before subscribing again after the core went away. */
export const RESUBSCRIBE_MS = 2000;

type EventTerminal = {address: string; labels?: Record<string, string>};

// The changes that can move what the agent's terminal reports: its report,
// and the terminal coming, going or ending.
const STATUS_EVENTS = new Set([
	'created',
	'status',
	'finished',
	'removed',
	'lost',
	'restarted',
]);

/**
 * Subscribes to `repo`'s agent terminals on a connection of its own and calls
 * `listener` with a space key each time one's report may have changed. A
 * dropped subscription (the core stopped) is made again, and every agent
 * then counts as changed, since events in between were missed.
 */
export function watchAgentReports(
	connect: () => CoreEvents,
	repo: string,
	listener: (key: string) => void,
	retryMs = RESUBSCRIBE_MS,
): () => void {
	let stopped = false;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let connection: CoreEvents | undefined;
	let unlisten: Array<() => void> = [];
	const spaces = new Map<string, string>();
	// The client hands on an event that came in the same read as the
	// subscribe reply before the reply's terminals are learned, so events wait
	// for them.
	let held: CoreNotification[] | undefined;

	let subscriptions = 0;
	const learn = (
		terminals: readonly EventTerminal[],
		{changed}: {changed: boolean},
	) => {
		for (const terminal of terminals) {
			const key = terminal.labels?.[SPACE_LABEL];
			if (key) {
				spaces.set(terminal.address, key);
				if (changed) listener(key);
			}
		}
	};

	const onNotification = (notification: CoreNotification) => {
		if (held) {
			held.push(notification);
			return;
		}

		const {method, params} = notification;
		// A subscriber that fell behind lost events, so every agent may have changed.
		if (method === 'missed') {
			for (const key of new Set(spaces.values())) listener(key);
			learn((params as {terminals?: EventTerminal[]}).terminals ?? [], {
				changed: true,
			});
			return;
		}

		if (method !== 'event') return;
		const event = params as {
			type: string;
			terminal?: string;
			data?: EventTerminal;
		};
		if (!event.terminal || !STATUS_EVENTS.has(event.type)) return;
		if (event.type === 'created' && event.data) {
			learn([{...event.data, address: event.terminal}], {changed: true});
			return;
		}

		const key = spaces.get(event.terminal);
		if (key) listener(key);
		if (event.type === 'removed') spaces.delete(event.terminal);
	};

	const subscribe = async () => {
		retry = undefined;
		if (stopped) return;
		for (const stop of unlisten) stop();
		connection = connect();
		const current = connection;
		held = [];
		unlisten = [
			current.onNotification(onNotification),
			current.onDrop(() => {
				if (connection === current) later();
			}),
		];
		const subscribed = await current.call<{terminals?: EventTerminal[]}>(
			'events.subscribe',
			{labels: {[REPO_LABEL]: repo, [KIND_LABEL]: 'agent'}},
		);
		if (stopped || connection !== current) return;
		if (subscribed.ok) {
			// What the first snapshot shows is where watching starts; a later one
			// follows a gap whose events were missed.
			learn(subscribed.value.terminals ?? [], {changed: subscriptions > 0});
			subscriptions++;
			const early = held;
			held = undefined;
			for (const notification of early) onNotification(notification);
		} else {
			held = undefined;
			current.close();
			later();
		}
	};

	function later() {
		if (stopped || retry) return;
		retry = setTimeout(subscribe, retryMs);
		retry.unref();
	}

	void subscribe();
	return () => {
		stopped = true;
		clearTimeout(retry);
		for (const stop of unlisten) stop();
		connection?.close();
	};
}

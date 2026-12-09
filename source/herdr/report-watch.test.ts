import {test, expect} from 'bun:test';
import type {CoreEvents, CoreNotification} from './client.ts';
import {succeeded} from './failure.ts';
import {watchAgentReports} from './report-watch.ts';
import {SPACE_LABEL} from './terminals.ts';

test('a report that arrives in the same read as the subscribe reply is heard', async () => {
	const listeners: Array<(notification: CoreNotification) => void> = [];
	const core = {
		async call() {
			// The client hands on the event right after resolving the reply, before
			// whoever awaited the reply resumes.
			queueMicrotask(() => {
				for (const listener of listeners) {
					listener({method: 'event', params: {terminal: 't1', type: 'status'}});
				}
			});
			return succeeded({
				terminals: [{address: 't1', labels: {[SPACE_LABEL]: 'K-1'}}],
			});
		},
		close() {},
		onNotification(listener: (notification: CoreNotification) => void) {
			listeners.push(listener);
			return () => {};
		},
		onDrop: () => () => {},
	} as unknown as CoreEvents;
	const heard: string[] = [];
	const stop = watchAgentReports(
		() => core,
		'r',
		key => heard.push(key),
	);
	await Bun.sleep(10);
	stop();
	expect(heard).toEqual(['K-1']);
});

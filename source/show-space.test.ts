import {expect, test} from 'bun:test';
import type {LayoutSession, ShowOutcome} from './backend-port.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {getRecentErrors} from './logger.ts';
import {showSpace} from './show-space.ts';

function layoutThatShows(outcome: ShowOutcome) {
	const messages: string[] = [];
	const layout: Pick<LayoutSession, 'show' | 'showMessage' | 'closeSplits'> = {
		async show() {
			return outcome;
		},
		async showMessage(_role, message) {
			messages.push(message);
			return {kind: 'done'};
		},
		async closeSplits() {
			return {kind: 'done'};
		},
	};
	return {layout, messages};
}

const start = async () => unreachable('the layout starts nothing');
const lockHeld = 'another process holds rex-pane-repo-SS-1-agent.lock';

test('a space that cannot be shown puts the reason the viewer points to in the error list', async () => {
	const {layout, messages} = layoutThatShows({
		kind: 'failed',
		reason: lockHeld,
	});

	await showSpace(layout, {repo: 'repo', key: 'SS-1'}, {start});

	expect(messages[0]).toContain('e in the rail shows why');
	expect(
		getRecentErrors().filter(
			entry => entry.message === `SS-1 could not be shown: ${lockHeld}`,
		),
	).toHaveLength(1);
});

test('a show the TUI cancelled reports nothing', async () => {
	const {layout, messages} = layoutThatShows({
		kind: 'failed',
		reason: 'SS-2 gone',
	});
	const controller = new AbortController();
	controller.abort();

	await showSpace(
		layout,
		{repo: 'repo', key: 'SS-2'},
		{start, signal: controller.signal},
	);

	expect(messages).toEqual([]);
	expect(getRecentErrors().some(entry => entry.message.includes('SS-2'))).toBe(
		false,
	);
});

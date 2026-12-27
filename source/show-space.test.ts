import {expect, test} from 'bun:test';
import type {LayoutSession, ShowOutcome, ShowRequest} from './backend-port.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {EXISTING_ONLY} from './agent-launch.ts';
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

	const shown = await showSpace(layout, {repo: 'repo', key: 'SS-1'}, {start});

	expect(shown).toMatchObject({kind: 'failed', explained: true});
	expect(messages[0]).toContain('e in the rail shows why');
	expect(
		getRecentErrors().filter(
			entry => entry.message === `SS-1 could not be shown: ${lockHeld}`,
		),
	).toHaveLength(1);
});

test('a space is not explained when its reason could not be put in the viewer', async () => {
	const {layout} = layoutThatShows({kind: 'failed', reason: lockHeld});
	const shown = await showSpace(
		{
			...layout,
			async showMessage() {
				return {kind: 'failed', reason: 'no message pane'};
			},
		},
		{repo: 'repo', key: 'SS-5'},
		{start},
	);
	expect(shown).toMatchObject({kind: 'failed', explained: false});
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

function startingLayout(show: (request: ShowRequest) => Promise<ShowOutcome>) {
	const events: string[] = [];
	const layout: Pick<LayoutSession, 'show' | 'showMessage' | 'closeSplits'> = {
		async show(_space, request) {
			return show(request);
		},
		async showMessage(role, message) {
			await Bun.sleep(5);
			events.push(`${role}: ${message}`);
			return {kind: 'done'};
		},
		async closeSplits() {
			events.push('splits closed');
			return {kind: 'done'};
		},
	};
	return {layout, events};
}

const nothingStarts = async () => ({
	agent: EXISTING_ONLY,
	companion: EXISTING_ONLY,
	title: () => 'agent',
});
const STARTING_AFTER_MS = 10;

test('a space slow to start has the viewers say so before they show it', async () => {
	const {layout, events} = startingLayout(async request => {
		await request.start();
		await Bun.sleep(STARTING_AFTER_MS * 4);
		await request.started?.();
		events.push('shown');
		return {kind: 'shown'};
	});

	await showSpace(
		layout,
		{repo: 'repo', key: 'SS-3'},
		{start: nothingStarts},
		STARTING_AFTER_MS,
	);

	expect(events).toEqual([
		'splits closed',
		'agent: Starting SS-3…',
		'companion: Starting SS-3…',
		'shown',
	]);
});

test('a space the selection moved on from while it started says nothing', async () => {
	const controller = new AbortController();
	const {layout, events} = startingLayout(async request => {
		await request.start();
		controller.abort();
		await Bun.sleep(STARTING_AFTER_MS * 4);
		return {kind: 'cancelled'};
	});

	await showSpace(
		layout,
		{repo: 'repo', key: 'SS-4'},
		{start: nothingStarts, signal: controller.signal},
		STARTING_AFTER_MS,
	);

	expect(events).toEqual([]);
});

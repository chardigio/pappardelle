import path from 'node:path';
import {test, expect} from 'bun:test';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	findTerminalIn,
	railColumnWidths,
	showTerminalInPane,
	viewerPanesAmong,
} from './app-layout.ts';
import {setupDesktopLayout} from './app-layout-setup.ts';
import {CoreConnection} from './client.ts';
import {failed, reportedFailure, succeeded} from './failure.ts';
import {VIEWER_ROLE_LABEL} from './terminals.ts';
import {parseSpaces, type AppCli, type AppSpace} from './app.ts';

// A window shaped like the real one: spaces hold tabs, and a tab holds panes,
// each pane being a terminal.
const space = (
	id: string,
	name: string,
	tabs: Array<{id: string; terminals: Array<[string, string]>}>,
): AppSpace => ({
	id,
	name,
	folder: null,
	machine: null,
	active: false,
	tabs: tabs.map(tab => ({
		id: tab.id,
		name: tab.id,
		active: false,
		settled: false,
		terminals: tab.terminals.map(([terminal, pane]) => ({
			terminal,
			pane,
			status: null,
			app: null,
			name: null,
		})),
	})),
});

// The rail's tab holds all three panes: rail, agent viewer, companion viewer.
// A second tab exists to stand for a tab the person made themselves.
const SPACES: AppSpace[] = [
	space('spA', 'repo', [
		{
			id: 'tbRail',
			terminals: [
				['t1', 'p1'],
				['t8', 'p8'],
				['t9', 'p9'],
			],
		},
		{id: 'tbTheirs', terminals: [['t2', 'p2']]},
	]),
	space('spB', 'other', [{id: 'tbB', terminals: [['t7', 'p7']]}]),
];

test('findTerminalIn locates a terminal by its address', () => {
	expect(findTerminalIn(SPACES, 't9')).toStrictEqual({
		spaceId: 'spA',
		tabId: 'tbRail',
		paneId: 'p9',
	});
	expect(findTerminalIn(SPACES, 't7')).toStrictEqual({
		spaceId: 'spB',
		tabId: 'tbB',
		paneId: 'p7',
	});
});

test('findTerminalIn returns null for a terminal the window does not show', () => {
	expect(findTerminalIn(SPACES, 't404')).toBe(null);
	expect(findTerminalIn([], 't1')).toBe(null);
});

// The panes the layout may reuse are the ones it labelled. A pane the person
// split carries no such label, so it is never adopted -- that is the whole
// point of the label.
test('viewerPanesAmong returns the labelled viewers by role', () => {
	expect(
		viewerPanesAmong(
			[
				{address: 't8', labels: {[VIEWER_ROLE_LABEL]: 'agent'}},
				{address: 't9', labels: {[VIEWER_ROLE_LABEL]: 'companion'}},
			],
			address => ({paneId: `p-${address}`}),
		),
	).toStrictEqual({agent: 'p-t8', companion: 'p-t9'});
});

// Roles are independent: a space with only an agent viewer still lays out.
test('viewerPanesAmong leaves a missing role empty', () => {
	expect(
		viewerPanesAmong(
			[{address: 't8', labels: {[VIEWER_ROLE_LABEL]: 'agent'}}],
			address => ({paneId: `p-${address}`}),
		),
	).toStrictEqual({agent: 'p-t8', companion: ''});
	expect(viewerPanesAmong([], () => ({paneId: 'p'}))).toStrictEqual({
		agent: '',
		companion: '',
	});
});

// A labelled terminal that is no longer drawn in a pane cannot be shown into,
// so it counts as missing and the caller splits a fresh viewer.
test('viewerPanesAmong drops a viewer the window no longer shows', () => {
	expect(
		viewerPanesAmong(
			[
				{address: 't8', labels: {[VIEWER_ROLE_LABEL]: 'agent'}},
				{address: 't9', labels: {[VIEWER_ROLE_LABEL]: 'companion'}},
			],
			address => (address === 't9' ? null : {paneId: 'p-t8'}),
		),
	).toStrictEqual({agent: 'p-t8', companion: ''});
});

// The three columns are 1/4 : 1/2 : 1/4, which splits cannot express: a split
// halves its source, so three panes always come out {1/2, 1/4, 1/4}. The widths
// are asked for directly instead.
test('railColumnWidths puts the agent at twice the rail and companion', () => {
	const widths = railColumnWidths({
		listPaneId: 'pRail',
		agentViewerPaneId: 'pAgent',
		companionViewerPaneId: 'pComp',
	});
	const weight = Object.fromEntries(widths.map(w => [w.paneId, w.weight]));
	expect(weight['pAgent']).toBe(weight['pRail']! * 2);
	expect(weight['pComp']).toBe(weight['pRail']);
	expect(widths.map(w => w.paneId)).toStrictEqual(['pRail', 'pAgent', 'pComp']);
});

// A space with no companion gets two columns; nothing is sent for a pane that
// does not exist.
test('railColumnWidths leaves out a missing companion', () => {
	const widths = railColumnWidths({
		listPaneId: 'pRail',
		agentViewerPaneId: 'pAgent',
		companionViewerPaneId: '',
	});
	expect(widths.map(w => w.paneId)).toStrictEqual(['pRail', 'pAgent']);
});

/**
 * A Herdr window holding one tab with the rail's pane, answering the
 * `herdr-app` commands the layout uses. Commands in `refuse` fail as the
 * window reports a refusal.
 */
function fakeWindow(refuse: ReadonlySet<string> = new Set()) {
	const panes = [{terminal: 't1', pane: 'p1'}];
	const cli: AppCli = async args => {
		if (args[0] === 'ls') {
			const terminals = panes.map(pane => ({...pane, sub_agents: []}));
			return succeeded({
				kind: 'json',
				value: {
					spaces: [
						{
							id: 'sp1',
							name: 'repo',
							tabs: [{id: 'tb1', name: 'rail', terminals}],
						},
					],
				},
			});
		}

		const command = args[1] ?? '';
		if (refuse.has(command)) {
			return failed(
				reportedFailure({
					source: 'herdr-app',
					call: command,
					code: null,
					message: 'refused',
				}),
			);
		}

		if (command === 'pane.split') {
			const pane = {
				terminal: `t${panes.length + 1}`,
				pane: `p${panes.length + 1}`,
			};
			panes.push(pane);
			return succeeded({kind: 'json', value: pane});
		}

		return succeeded({kind: 'json', value: {ok: true}});
	};

	return {panes, cli};
}

test('a viewer listing that fails leaves the window without new panes', async () => {
	const window = fakeWindow();
	// No core answers here, so the viewers' labels cannot be listed.
	const core = new CoreConnection({
		socket: path.join(tempDir('hcdown-'), 'core.sock'),
		start: async () => succeeded(undefined),
	});
	teardown(() => {
		core.close();
	});

	expect(
		await setupDesktopLayout({cli: window.cli, core, terminalId: 't1'}),
	).toBe(null);
	expect(window.panes.map(pane => pane.pane)).toEqual(['p1']);
});

test('showTerminalInPane is false when the window refuses terminal.show', async () => {
	expect(
		await showTerminalInPane(
			't9',
			'p1',
			fakeWindow(new Set(['terminal.show'])).cli,
		),
	).toBe(false);
	expect(await showTerminalInPane('t9', 'p1', fakeWindow().cli)).toBe(true);
});

test('a listing whose terminal names no pane is not read as a window', () => {
	const listing = (terminal: Record<string, unknown>) => [
		{
			id: 'sp1',
			name: 'repo',
			tabs: [{id: 'tb1', name: 'rail', terminals: [terminal]}],
		},
	];

	expect(typeof parseSpaces(listing({terminal: 't1'}))).toBe('string');
	expect(
		typeof parseSpaces(listing({terminal: 't1', pane: 'p1', sub_agents: 3})),
	).toBe('string');

	const parsed = parseSpaces(
		listing({terminal: 't1', pane: 'p1', sub_agents: []}),
	);
	expect(
		typeof parsed === 'string' ? parsed : findTerminalIn(parsed, 't1'),
	).toEqual({spaceId: 'sp1', tabId: 'tb1', paneId: 'p1'});
});

import React, {useEffect} from 'react';
import {flushSync, useKeyboard} from '@opentui/react';
import {render} from '../test/helpers/render.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {until} from '../test/helpers/wait.ts';
import {flatRailRows} from './rail-groups.ts';
import type {SpaceData} from './types.ts';
import {useSpaceSelection} from './use-space-selection.ts';

const spaces = (names: string[]) =>
	names.map(name => ({name, worktreePath: `/worktrees/${name}`}));

async function setup(
	initial: SpaceData[] = spaces(['main', 'STA-4', 'STA-3', 'STA-2', 'STA-1']),
	selected = 'STA-3',
) {
	let selection!: ReturnType<typeof useSpaceSelection>;
	const attachments: Array<string | undefined> = [];
	let committed: typeof selection | undefined;
	async function update(action: () => void) {
		const previous = selection;
		action();
		const hasCommitted = () =>
			committed !== undefined &&
			committed !== previous &&
			view.lastFrame() ===
				(committed.spaces[committed.selectedIndex]?.name ?? 'empty');
		await until(hasCommitted, {
			what: 'the workspace view to commit',
			timeoutMs: 2000,
		});
	}
	function WorkspaceView() {
		selection = useSpaceSelection(flatRailRows);
		useEffect(() => {
			committed = selection;
		});
		const selectedName = selection.spaces[selection.selectedIndex]?.name;
		useEffect(() => {
			attachments.push(selectedName);
		}, [selectedName]);
		return React.createElement('text', {}, selectedName ?? 'empty');
	}

	const view = await render(React.createElement(WorkspaceView));
	teardown(async () => {
		await view.unmount();
	});
	await update(() => {
		selection.setSpaces(initial);
		selection.selectSpace(selected);
	});
	expect(view.lastFrame()).toBe(selected);
	attachments.length = 0;
	return {
		get selection() {
			return selection;
		},
		view,
		update,
		attachments,
	};
}

for (const [description, names, expected] of [
	[
		'auto-close removes an earlier row',
		['main', 'STA-3', 'STA-2', 'STA-1'],
		'STA-3',
	],
	[
		'auto-close removes a later row',
		['main', 'STA-4', 'STA-3', 'STA-1'],
		'STA-3',
	],
	[
		'a new workspace is inserted ahead of selection',
		['main', 'STA-5', 'STA-4', 'STA-3', 'STA-2', 'STA-1'],
		'STA-3',
	],
	[
		'a refresh reorders workspaces',
		['main', 'STA-1', 'STA-4', 'STA-2', 'STA-3'],
		'STA-3',
	],
	[
		'the selected workspace closes',
		['main', 'STA-4', 'STA-2', 'STA-1'],
		'STA-2',
	],
	[
		'bulk close removes selection and following rows',
		['main', 'STA-4'],
		'STA-4',
	],
	['all workspaces disappear', [], undefined],
] as const) {
	test(description, async () => {
		const harness = await setup();
		await harness.update(() => harness.selection.setSpaces(spaces([...names])));
		expect(harness.view.lastFrame()).toBe(expected ?? 'empty');
		expect(harness.attachments).toStrictEqual(
			expected === 'STA-3' ? [] : [expected],
		);
	});
}

test('concurrent closes preserve navigation made while teardown was pending', async () => {
	const harness = await setup();
	await harness.update(() => {
		harness.selection.moveSelection(1);
		harness.selection.setSpaces(current =>
			current.filter(space => space.name !== 'STA-4'),
		);
		harness.selection.setSpaces(current =>
			current.filter(space => space.name !== 'STA-3'),
		);
	});
	expect(harness.view.lastFrame()).toBe('STA-2');
	expect(harness.attachments).toStrictEqual(['STA-2']);
});

test('highlight requests resolve against the updated list in the same batch', async () => {
	const harness = await setup();
	await harness.update(() => {
		harness.selection.setSpaces(current =>
			current.filter(space => space.name !== 'STA-4'),
		);
		harness.selection.selectSpace('sta-1');
	});
	expect(harness.view.lastFrame()).toBe('STA-1');
	expect(harness.attachments).toStrictEqual(['STA-1']);
});

test('reopening a closed workspace does not steal selection back', async () => {
	const harness = await setup();
	await harness.update(() =>
		harness.selection.setSpaces(current =>
			current.filter(space => space.name !== 'STA-3'),
		),
	);
	await harness.update(() =>
		harness.selection.setSpaces(
			spaces(['main', 'STA-4', 'STA-3', 'STA-2', 'STA-1']),
		),
	);
	expect(harness.view.lastFrame()).toBe('STA-2');
	expect(harness.attachments).toStrictEqual(['STA-2']);
});

test('keys in one input write see the selection the previous key made', async () => {
	function Rail() {
		const selection = useSpaceSelection(flatRailRows);
		const {spaces: rows, selectedIndex, setSpaces, selectSpace} = selection;
		useEffect(() => {
			setSpaces(spaces(['main', 'STA-4', 'STA-3', 'STA-2', 'STA-1']));
			selectSpace('STA-4');
		}, [setSpaces, selectSpace]);
		useKeyboard(key => {
			if (key.name === 'j') selection.moveSelection(1);
		});
		return React.createElement(
			'text',
			{},
			rows[selectedIndex]?.name ?? 'empty',
		);
	}

	const view = await render(React.createElement(Rail));
	teardown(async () => {
		await view.unmount();
	});
	await view.stdin.write('');
	expect(view.lastFrame()).toBe('STA-4');
	await view.stdin.write('jj');
	expect(view.lastFrame()).toBe('STA-2');
});

test('a key acts on rows a refresh queued but has not drawn yet', async () => {
	let selection!: ReturnType<typeof useSpaceSelection>;
	function Rail() {
		selection = useSpaceSelection(flatRailRows);
		useKeyboard(key => {
			if (key.name === 'j') selection.moveSelection(1);
		});
		return React.createElement(
			'text',
			{},
			selection.spaces[selection.selectedIndex]?.name ?? 'empty',
		);
	}

	const view = await render(React.createElement(Rail));
	teardown(async () => {
		await view.unmount();
	});
	flushSync(() => {
		selection.setSpaces(spaces(['main', 'STA-4', 'STA-3', 'STA-2', 'STA-1']));
		selection.selectSpace('STA-2');
	});
	// A refresh lands outside any key, so React has not rendered it when the
	// key in the same tick runs.
	selection.setSpaces(current =>
		current.filter(space => space.name !== 'STA-4'),
	);
	await view.stdin.write('j');
	await delay(50);
	await view.stdin.write('');
	expect(view.lastFrame()).toBe('STA-1');
});

const allSpaces = spaces(['main', 'STA-5', 'STA-4', 'STA-3', 'STA-2', 'STA-1']);

test('a space asked for before the rail lists it is selected once the next refresh lists it', async () => {
	const rail = await setup();
	await rail.selection.selectWhenListed('STA-5', async () => {
		rail.selection.setSpaces(allSpaces);
	});
	await until(() => rail.view.lastFrame() === 'STA-5', {
		what: 'the requested space to be selected',
	});
});

test('a space the next refresh leaves out is not selected when a later one lists it', async () => {
	const rail = await setup();
	await rail.selection.selectWhenListed('STA-5', async () => {
		rail.selection.setSpaces(current => [...current]);
	});
	await rail.update(() => {
		rail.selection.setSpaces(allSpaces);
	});
	expect(rail.view.lastFrame()).toBe('STA-3');
	expect(rail.selection.pendingSelection).toBeUndefined();
});

test('a listed space is selected wherever the user moved the selection', async () => {
	const rail = await setup();
	await rail.update(() => {
		rail.selection.selectSpace('STA-1');
	});
	await rail.update(() => {
		rail.selection.setSpaces(allSpaces);
		void rail.selection.selectWhenListed('STA-5', async () => {});
	});
	expect(rail.view.lastFrame()).toBe('STA-5');
});

test('a space asked for while the user moves the selection is selected once listed', async () => {
	const rail = await setup();
	const refreshed = Promise.withResolvers<void>();
	const request = rail.selection.selectWhenListed(
		'STA-5',
		async () => refreshed.promise,
	);
	await rail.update(() => {
		rail.selection.moveSelection(1);
	});
	expect(rail.view.lastFrame()).toBe('STA-2');
	await rail.update(() => {
		rail.selection.setSpaces(allSpaces);
	});
	refreshed.resolve();
	await request;
	expect(rail.view.lastFrame()).toBe('STA-5');
});

// Listed newest first, drawn by station: the partner agent ops with STE-30 and
// STE-9 under it, then STE-20 with STE-12 and STE-8 under it, then STE-15.
const station: SpaceData[] = [
	{name: 'main', worktreePath: '/r', isMainWorktree: true},
	{name: 'ops', worktreePath: '/r', isPartnerAgent: true},
	{name: 'STE-30', worktreePath: null, parent: 'ops'},
	{name: 'STE-20', worktreePath: null},
	{name: 'STE-15', worktreePath: null},
	{name: 'STE-12', worktreePath: null, parent: 'STE-20'},
	{name: 'STE-9', worktreePath: null, parent: 'ops'},
	{name: 'STE-8', worktreePath: null, parent: 'STE-20'},
];

test('the selection moves to the row the rail draws in place of the closed one', async () => {
	const rail = await setup(station, 'STE-12');
	await rail.update(() => {
		rail.selection.setSpaces(current =>
			current.filter(space => space.name !== 'STE-12'),
		);
	});
	expect(rail.view.lastFrame()).toBe('STE-8');
});

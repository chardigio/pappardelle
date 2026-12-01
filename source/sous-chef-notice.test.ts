import {expect, test} from 'bun:test';
import React from 'react';
import {render} from '../test/helpers/render.ts';
import PaneFrame from './components/PaneFrame.tsx';
import {ROW_PADDING_CELLS} from './components/SpaceListItem.tsx';
import TruncatedLine from './components/TruncatedLine.tsx';
import {DEFAULT_SOUS_CHEF_KEY} from './config.ts';
import {layoutInputs, planLayout} from './layout-plan.ts';
import {NARROW_SCREEN_THRESHOLD} from './layout-sizing.ts';
import {sousChefKeyNotice} from './sous-chef-notice.ts';

test('a sous-chef key the backend cannot bind is named, with the way to the sous-chef and to hide it', () => {
	const notice = sousChefKeyNotice({kind: 'unsupported'}, 'C-s', true);
	expect(notice?.header).toContain('C-s');
	expect(notice?.detail).toContain('Select the main row');
	expect(notice?.detail).toContain('sous_chef.key: false');
});

test('the notice fits the header of the narrowest rail the layout plans', async () => {
	const narrowest = planLayout(
		{cols: NARROW_SCREEN_THRESHOLD, rows: 40},
		layoutInputs(null, 1),
	);
	if (narrowest.stacked)
		throw new Error('the threshold lays panes side by side');
	const {header} = sousChefKeyNotice(
		{kind: 'unsupported'},
		DEFAULT_SOUS_CHEF_KEY,
		true,
	)!;
	const statusRow = React.createElement(
		'box',
		{
			flexDirection: 'row',
			height: 1,
			overflow: 'hidden',
			paddingLeft: ROW_PADDING_CELLS,
			paddingRight: ROW_PADDING_CELLS,
		},
		React.createElement(TruncatedLine, {runs: [{text: header}]}),
	);
	const view = await render(
		React.createElement(
			PaneFrame,
			{title: 'rail', isActive: true} as Parameters<typeof PaneFrame>[0],
			statusRow,
		),
		{width: narrowest.listWidth, height: 3},
	);
	expect(view.lastFrame()).toContain(header);
	await view.unmount();
});

test('nothing is said when the key is bound, turned off, or there is no sous-chef', () => {
	expect(sousChefKeyNotice({kind: 'bound'}, 'C-s', true)).toBeNull();
	expect(sousChefKeyNotice({kind: 'unsupported'}, null, true)).toBeNull();
	expect(sousChefKeyNotice({kind: 'unsupported'}, 'M-s', false)).toBeNull();
});

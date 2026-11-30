import {test, expect} from 'bun:test';
import React from 'react';
import {parseColor} from '@opentui/core';
import {render} from '../../test/helpers/render.ts';
import {terminalColor} from '../tui-style.ts';
import SpaceListItem from './SpaceListItem.tsx';

async function statusDot(isUnread: boolean) {
	const view = await render(
		React.createElement(SpaceListItem, {
			space: {
				name: 'PAP-2',
				worktreePath: null,
				programStatus: {status: 'idle'},
			},
			isSelected: false,
			width: 60,
			layout: 'single_line',
			isUnread,
		}),
		{width: 60, height: 1},
	);
	const {spans} = view.captureSpans().lines[0]!;
	await view.unmount();
	return spans.find(span => span.text.includes('●'));
}

test('an unread space draws a blue dot, and a read idle one stays green', async () => {
	const unread = await statusDot(true);
	const read = await statusDot(false);
	expect(unread?.fg.equals(parseColor(terminalColor('blue')))).toBe(true);
	expect(read?.fg.equals(parseColor(terminalColor('green')))).toBe(true);
});

import {test, expect} from 'bun:test';
import {teardown} from '../../test/helpers/teardown.ts';
import React from 'react';
import {render} from '../../test/helpers/render.ts';
import {until} from '../../test/helpers/wait.ts';
import HelpOverlay from './HelpOverlay.tsx';
import TruncatedLine from './TruncatedLine.tsx';

const MESSAGE = 'Deinit failed: Failing hook exited with status 1';

const header = (width: number) =>
	React.createElement(
		'box',
		{flexDirection: 'row', width, height: 1},
		React.createElement(TruncatedLine, {runs: [{text: MESSAGE}]}),
	);

test('a line that does not fit ends in an ellipsis, and widening restores it', async () => {
	const view = await render(header(30), {width: 60, height: 1});
	teardown(async () => {
		await view.unmount();
	});
	await until(() => view.lastFrame() === 'Deinit failed: Failing hook e…', {
		frame: view.lastFrame,
	});

	await view.rerender(header(60));
	await until(() => view.lastFrame() === MESSAGE, {frame: view.lastFrame});
	expect().pass();
});

const titled = (width: number) =>
	React.createElement(
		'box',
		{flexDirection: 'row', width, height: 1},
		React.createElement(TruncatedLine, {
			runs: [{text: 'stardust-labs'}],
			trailing: [{text: '2 errors (e)'}],
		}),
	);

test('a trailing group sits at the right edge, and the title is cut before it', async () => {
	const view = await render(titled(40), {width: 60, height: 1});
	teardown(async () => {
		await view.unmount();
	});
	await until(
		() =>
			view.lastFrame() === 'stardust-labs' + ' '.repeat(15) + '2 errors (e)',
		{frame: view.lastFrame},
	);

	await view.rerender(titled(22));
	await until(() => view.lastFrame() === 'stardust… 2 errors (e)', {
		frame: view.lastFrame,
	});
	expect().pass();
});

test('the help legend is cut with an ellipsis inside a narrow overlay', async () => {
	const width = 40;
	const view = await render(
		React.createElement(
			'box',
			{width, flexDirection: 'column'},
			React.createElement(HelpOverlay, {
				commitSha: 'abc1234',
				availableHeight: 40,
				onClose() {},
			}),
		),
		{width, height: 40},
	);
	teardown(async () => {
		await view.unmount();
	});
	const legend = () =>
		view
			.lastFrame()
			.split('\n')
			.find(line => line.includes('Program status:'));
	await until(() => /… +│$/.test(legend() ?? ''), {frame: view.lastFrame});
	expect(Bun.stringWidth(legend()!)).toBe(width);
});

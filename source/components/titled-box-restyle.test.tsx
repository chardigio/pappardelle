import {test, expect} from 'bun:test';
import {render} from '../../test/helpers/render.ts';
import TitledBox from './TitledBox.tsx';

const box = (borderStyle: 'double' | 'round') => (
	<TitledBox
		title="Profile"
		borderColor="cyan"
		titleColor="yellow"
		borderStyle={borderStyle}
		paddingY={0}
	>
		<text>row one</text>
	</TitledBox>
);

test('changing focus borders preserves the content directly below the title', async () => {
	const view = await render(box('round'));
	for (const style of ['round', 'double', 'round'] as const) {
		await view.rerender(box(style));
		const lines = (view.lastFrame() ?? '').split('\n');
		expect(lines.length).toBe(3);
		expect(lines[0]!.includes('Profile')).toBe(true);
		expect(lines[1]!.includes('row one')).toBe(true);
	}
	await view.unmount();
});

import {test, expect} from 'bun:test';
import {stripSkinTones, stripSplitSkinTones} from './emoji-rail-width.ts';
import {
	maybeStripSkinTones,
	resolveTmuxSkinTone,
	setTmuxVersionProbeForTests,
	tmuxWideSkinTones,
	type WideSkinTones,
} from './tmux-skin-tone.ts';

async function withTmux(
	fn: () => Promise<void> | void,
	insideTmux = true,
): Promise<void> {
	const previous = process.env['TMUX'];
	if (insideTmux) process.env['TMUX'] = '/tmp/fake-socket,1,0';
	else delete process.env['TMUX'];
	try {
		await fn();
	} finally {
		if (previous === undefined) delete process.env['TMUX'];
		else process.env['TMUX'] = previous;
		setTmuxVersionProbeForTests(null);
	}
}

async function drawsWide(version: string | null): Promise<WideSkinTones> {
	setTmuxVersionProbeForTests(async () => version);
	await resolveTmuxSkinTone();
	return tmuxWideSkinTones();
}

test('stripSkinTones removes every Fitzpatrick modifier and keeps other text', () => {
	expect(stripSkinTones('Ship 👍🏻 👍🏼 👍🏽 👍🏾 👍🏿 now')).toBe(
		'Ship 👍 👍 👍 👍 👍 now',
	);
	expect(stripSkinTones('👩🏽‍🍳 cooks')).toBe('👩‍🍳 cooks');
	expect(stripSkinTones('Plain ✨ ⚙️ 👨‍🍳 title')).toBe('Plain ✨ ⚙️ 👨‍🍳 title');
	expect(stripSkinTones('no emoji here')).toBe('no emoji here');
});

test('an emoji that is text by default keeps its two cells without its skin tone', () => {
	expect(stripSkinTones('✌🏽 🕵🏿‍♀️')).toBe('✌\uFE0F 🕵\uFE0F‍♀️');
	expect(stripSplitSkinTones('✌🏽')).toBe('✌\uFE0F');
});

test('stripSplitSkinTones keeps the skin tones tmux joins', () => {
	expect(stripSplitSkinTones('👍🏽 👊🏽 🏃🏽‍♀️ 👨🏽‍🍳 🕵🏽')).toBe('👍🏽 👊 🏃‍♀️ 👨🏽‍🍳 🕵🏽');
});

test('a bare 3.6 draws every skin tone wide, and later releases some', async () => {
	const expected: Array<[string, WideSkinTones]> = [
		['3.4', 'none'],
		['3.5a', 'none'],
		['3.6', 'all'],
		['3.6a', 'some'],
		['3.7c', 'some'],
		['3.8', 'some'],
		['next-3.9', 'some'],
		['4.0', 'some'],
		['master', 'none'],
	];
	for (const [version, wide] of expected)
		await withTmux(async () => {
			expect(await drawsWide(version), `version ${version}`).toBe(wide);
		});
});

test('an unreadable version inside tmux does not strip', async () => {
	await withTmux(async () => {
		expect(await drawsWide(null)).toBe('none');
		expect(maybeStripSkinTones('💪🏼', tmuxWideSkinTones())).toBe('💪🏼');
	});
});

test('outside tmux the version is never probed', async () => {
	await withTmux(async () => {
		let calls = 0;
		setTmuxVersionProbeForTests(async () => {
			calls++;
			return '3.6';
		});
		await resolveTmuxSkinTone();
		expect(tmuxWideSkinTones()).toBe('none');
		expect(calls).toBe(0);
	}, false);
});

test('a stalled probe leaves the modifiers in place until the version is known', async () => {
	await withTmux(async () => {
		let finish!: (version: string) => void;
		let calls = 0;
		setTmuxVersionProbeForTests(async () => {
			calls++;
			return new Promise(resolve => {
				finish = resolve;
			});
		});
		expect(tmuxWideSkinTones()).toBe('none');
		expect(calls, 'reading the flag must not start a probe').toBe(0);
		const resolved = resolveTmuxSkinTone();
		expect(tmuxWideSkinTones()).toBe('none');
		finish('3.6');
		await resolved;
		expect(tmuxWideSkinTones()).toBe('all');
	});
});

test('maybeStripSkinTones strips only the skin tones tmux mis-draws', () => {
	expect(maybeStripSkinTones('👍🏽 👊🏽', 'all')).toBe('👍 👊');
	expect(maybeStripSkinTones('👍🏽 👊🏽', 'some')).toBe('👍🏽 👊');
	expect(maybeStripSkinTones('👍🏽 👊🏽', 'none')).toBe('👍🏽 👊🏽');
	expect(maybeStripSkinTones(undefined, 'all')).toBe(undefined);
});

test('the version query runs once per process', async () => {
	await withTmux(async () => {
		let calls = 0;
		setTmuxVersionProbeForTests(async () => {
			calls++;
			return '3.6';
		});
		await Promise.all([resolveTmuxSkinTone(), resolveTmuxSkinTone()]);
		await resolveTmuxSkinTone();
		expect(calls).toBe(1);
	});
});

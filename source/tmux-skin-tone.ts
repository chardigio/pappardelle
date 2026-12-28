import {useSyncExternalStore} from 'react';
import {stripSkinTones, stripSplitSkinTones} from './emoji-rail-width.ts';
import {isInTmux} from './tmux.ts';
import {parseTmuxVersion, readTmuxVersion} from './tmux-version.ts';

// tmux 3.6 draws an emoji plus a Fitzpatrick skin-tone modifier (💪🏼) as
// two wide glyphs, 4 cells, while OpenTUI lays the grapheme out as 2 cells and
// outer terminals draw it as 2. A row laid out for 2 cells then runs 2 cells
// past the pane and the rail icons wrap. The combining-order fix
// (tmux/tmux#4726) landed in 3.6a, but only for the emoji on tmux's own list:
// up to next-3.9 at least, about half of those that take a skin tone (✌🏽, 👊🏽)
// are still 4 cells.
//
// 3.5 and earlier join every skin tone, and so does Rex.

/** The emoji whose skin tone the running tmux draws as an extra wide glyph. */
export type WideSkinTones = 'none' | 'some' | 'all';

let skinToneWide: WideSkinTones = 'none';
let resolution: Promise<void> | undefined;
let probe = queryTmuxVersion;
const listeners = new Set<() => void>();

async function queryTmuxVersion(): Promise<string | null> {
	const read = await readTmuxVersion();
	return read?.version ?? null;
}

/** `none` for a version without a release number, which can't be placed. */
function wideSkinTonesOf(version: string): WideSkinTones {
	const release = parseTmuxVersion(version);
	if (release === null) return 'none';
	const {major, minor, letter} = release;
	if (major === 3 && minor === 6 && letter === undefined) return 'all';
	return major > 3 || (major === 3 && minor >= 6) ? 'some' : 'none';
}

/**
 * Probe the running tmux once per process. Until it answers, rows keep the
 * modifiers, since most emoji with one are drawn right.
 */
export async function resolveTmuxSkinTone(): Promise<void> {
	resolution ??= (async () => {
		if (!isInTmux()) return;
		const version = await probe();
		if (version === null) return;
		skinToneWide = wideSkinTonesOf(version);
		if (skinToneWide === 'none') return;
		for (const listener of listeners) listener();
	})();
	return resolution;
}

/** `none` until the TUI is known to run inside a tmux that draws some wide. */
export function tmuxWideSkinTones(): WideSkinTones {
	return skinToneWide;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	void resolveTmuxSkinTone();
	return () => {
		listeners.delete(listener);
	};
}

/** Re-renders the caller once the tmux version is known. */
export function useTmuxSkinToneWide(): WideSkinTones {
	return useSyncExternalStore(subscribe, tmuxWideSkinTones);
}

/** Strip only the skin-tone modifiers the running tmux mis-draws. */
export function maybeStripSkinTones(text: string, wide: WideSkinTones): string;
export function maybeStripSkinTones(
	text: undefined,
	wide: WideSkinTones,
): undefined;
export function maybeStripSkinTones(
	text: string | undefined,
	wide: WideSkinTones,
): string | undefined;
export function maybeStripSkinTones(
	text: string | undefined,
	wide: WideSkinTones,
): string | undefined {
	if (text === undefined || wide === 'none') return text;
	return wide === 'all' ? stripSkinTones(text) : stripSplitSkinTones(text);
}

/** Override the version probe and clear the cache (for tests). */
export function setTmuxVersionProbeForTests(
	next: (() => Promise<string | null>) | null,
): void {
	probe = next ?? queryTmuxVersion;
	skinToneWide = 'none';
	resolution = undefined;
}

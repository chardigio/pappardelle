// Which running split frames show a new arrangement, which wait parked for a
// later one, and which close. A frame is a process of about 80MB, so a dozen
// stay parked for good and any beyond that close once unused for a while,
// the least recently used first.

/** A running split frame: its outer pane and its nested client's tty. */
export type SplitFrame = {paneId: string; tty: string};

export type ParkedFrame = SplitFrame & {parkedAt: number};

export const PARKED_FRAMES_KEPT = 12;
export const PARKED_FRAME_EXPIRY_MS = 3 * 60_000;

/**
 * The frames that show `wanted` splits: the ones on screen first, then the
 * most recently parked. The rest of the frames on screen are to be parked,
 * and the parked ones not used stay parked in their order. `parked` is most
 * recently parked first.
 */
export function shareFrames(
	shown: readonly SplitFrame[],
	parked: readonly ParkedFrame[],
	wanted: number,
): {using: SplitFrame[]; toPark: SplitFrame[]; stillParked: ParkedFrame[]} {
	const fromShown = Math.min(wanted, shown.length);
	const fromParked = Math.min(wanted - fromShown, parked.length);
	return {
		using: [...shown.slice(0, fromShown), ...parked.slice(0, fromParked)],
		toPark: shown.slice(fromShown),
		stillParked: parked.slice(fromParked),
	};
}

/** The parked frames beyond the dozen kept that have gone unused long enough. */
export function expiredFrames(
	parked: readonly ParkedFrame[],
	now: number,
): ParkedFrame[] {
	return parked
		.slice(PARKED_FRAMES_KEPT)
		.filter(frame => now - frame.parkedAt >= PARKED_FRAME_EXPIRY_MS);
}

/** When the next parked frame beyond the dozen expires, or null if none can. */
export function nextExpiry(parked: readonly ParkedFrame[]): number | null {
	const over = parked.slice(PARKED_FRAMES_KEPT);
	if (over.length === 0) return null;
	return (
		Math.min(...over.map(frame => frame.parkedAt)) + PARKED_FRAME_EXPIRY_MS
	);
}

// Bun's pty carries no pixel size, so the nested tmux client asks the frame
// for it, and every program in the pane gets whatever the frame answered. The
// renderer forgets the terminal's resolution on each resize and asks again,
// which is when a new split's client asks, so an answer read from the renderer
// then would be zero and tmux would keep it.

export type CellSize = {width: number; height: number};
export type PaneSize = {cols: number; rows: number};

// tmux holds a lone Escape typed in the pane while its question is unanswered,
// so an answer is not held for longer than tmux would wait anyway.
const MAX_HOLD_MS = 500;

export class PixelSizeReplies {
	private cell: CellSize | undefined;
	private held: Array<() => void> = [];
	private cancelHold: (() => void) | undefined;

	constructor(
		private readonly write: (reply: string) => void,
		private readonly schedule: (callback: () => void, ms: number) => () => void,
	) {}

	/** The cell size the terminal reported; a resize keeps the last one. */
	learn(cell: CellSize | undefined): void {
		if (!cell || cell.width <= 0 || cell.height <= 0) return;
		this.cell = cell;
		this.release();
	}

	answer(size: () => PaneSize): void {
		const reply = () => {
			const {cols, rows} = size();
			const cell = this.cell ?? {width: 0, height: 0};
			this.write(
				`\u001B[4;${Math.round(cell.height * rows)};${Math.round(cell.width * cols)}t`,
			);
		};

		if (this.cell) {
			reply();
			return;
		}

		this.held.push(reply);
		this.cancelHold ??= this.schedule(() => {
			this.release();
		}, MAX_HOLD_MS);
	}

	private release(): void {
		this.cancelHold?.();
		this.cancelHold = undefined;
		const {held} = this;
		this.held = [];
		for (const reply of held) reply();
	}
}

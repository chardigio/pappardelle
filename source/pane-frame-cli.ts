// First, so nothing this process starts inherits the terminal's OSC 7577 token.
import './resume-token/register.ts';
import {Buffer} from 'node:buffer';
import process from 'node:process';
import {
	BoxRenderable,
	createCliRenderer,
	EmbeddedTerminalRenderable,
	type OptimizedBuffer,
} from '@opentui/core';
import {paintFrame} from './components/frame-paint.ts';
import {routeDrops} from './drop-routing.ts';
import {FrameInputRouter} from './frame-input.ts';
import {createLogger} from './logger.ts';
import {interceptInput} from './lone-escape.ts';
import {rendererOutput} from './renderer-output.ts';
import {runProcess, succeeded} from './subprocess.ts';
import {FramedOutput, GraphicsForwarder} from './pane-frame-graphics.ts';
import {ImageIds} from './pane-frame-image-ids.ts';
import {OscScanner, type SizeQuery} from './pane-frame-osc.ts';
import {PixelSizeReplies, type CellSize} from './pane-frame-size.ts';
import {
	loadPty,
	PtyProcess,
	setWindowSize,
	windowSize,
	type WindowSize,
} from './pty.ts';
import {FileTransfers, frameFileWriter} from './pane-frame-file-transfer.ts';
import {FRAME_GRAPHICS_FILES_FLAG} from './companion-graphics-env.ts';
import {
	type FrameColors,
	followTerminalColors,
	embeddedDefaults,
	rendererColorSource,
} from './pane-frame-palette.ts';
import {
	CLIENT_TTY_OPTION,
	FRAME_COMMAND_OPTION,
	PANE_FRAME_SIZE,
	PANE_TITLE_OPTION,
	frameReadyChannel,
	frameStartedChannel,
} from './pane-frame-options.ts';
import {tmuxArgv} from './tmux-argv.ts';

// Draws a rounded, titled frame in a viewer pane and runs the pane's command
// (a nested `tmux attach`, or a message) inside it. tmux can only draw the
// dividers between panes, so the frame has to come from the pane itself.

const args = process.argv.slice(2);
const separator = args.indexOf('--');
const command = separator === -1 ? [] : args.slice(separator + 1);
// Started with its pane, before the rail knows what the pane will show.
const awaitsCommand = args.includes('--await');
const titleFlag = args.indexOf('--title');
const outerSocket = (process.env['TMUX'] ?? '').split(',')[0] ?? '';
const paneId = process.env['TMUX_PANE'] ?? '';

// The renderer puts the size it read on starting back on the frame's pty, so
// a pane resized while the frame started, as the rail's split layout and an
// attaching client both do, kept its old size there. tmux has the pane's own.
// Its answer can be stale by the time it's written, if the pane was resized
// again meanwhile, so it's asked again until the pty agrees.
async function takePaneSize(): Promise<void> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const answer = await outerTmux('#{pane_width} #{pane_height}');
		const [cols = 0, rows = 0] = answer.split(' ').map(Number);
		const own = windowSize(0);
		if (!own || cols <= 0 || rows <= 0) return;
		if (own.cols === cols && own.rows === rows) return;
		setWindowSize(0, {
			cols,
			rows,
			xPixels: own.cols > 0 ? Math.round((cols * own.xPixels) / own.cols) : 0,
			yPixels: own.rows > 0 ? Math.round((rows * own.yPixels) / own.rows) : 0,
		});
		process.kill(process.pid, 'SIGWINCH');
	}
}

/** What the outer tmux makes of `format` for this frame's pane, or '' when it can't be asked. */
async function outerTmux(format: string): Promise<string> {
	if (!outerSocket || !paneId) return '';
	const result = await runProcess(
		'tmux',
		tmuxArgv([
			'-S',
			outerSocket,
			'display-message',
			'-p',
			'-t',
			paneId,
			format,
		]),
	);
	return succeeded(result) ? result.stdout.trim() : '';
}

const flags = separator === -1 ? args : args.slice(0, separator);
const hasTitle = titleFlag !== -1 && flags.includes('--title');
// A space's frames all start at once, and each waits its turn on the outer
// tmux, which a switch keeps busy: a frame that waited for an answer here
// drew nothing for most of a second. Only a frame told no title asks first.
let title = hasTitle
	? (args[titleFlag + 1] ?? '')
	: await outerTmux(`#{${PANE_TITLE_OPTION}}`);
// Drawn dim until tmux says otherwise.
let isActive = false;
function readActive(): void {
	// A frame starting out of sight is its window's active pane, and only
	// joins the user's window later.
	void outerTmux('#{&&:#{pane_active},#{window_active}}').then(active => {
		isActive = active === '1';
		renderer.requestRender();
	});
}

// Everything a pane's program draws waits for this renderer's next frame, so
// the cap is twice the default 60.
const renderer = await createCliRenderer({
	exitOnCtrlC: false,
	exitSignals: [],
	maxFps: 120,
});
await loadPty();
await takePaneSize();
const frame = new BoxRenderable(renderer, {
	id: 'frame',
	width: '100%',
	height: '100%',
	border: true,
	borderStyle: 'rounded',
	renderAfter(this: BoxRenderable, buffer: OptimizedBuffer) {
		paintFrame(this, buffer, {
			title,
			style: 'rounded',
			isDim: !isActive,
			inset: 1,
		});
	},
});
renderer.root.add(frame);
readActive();

// Filled once the child starts; the terminal's callbacks need it first.
const childPty: {current?: PtyProcess} = {};
const childSize = {
	cols: Math.max(1, renderer.width - PANE_FRAME_SIZE),
	rows: Math.max(1, renderer.height - PANE_FRAME_SIZE),
};
const terminal = new EmbeddedTerminalRenderable(renderer, {
	id: 'terminal',
	width: '100%',
	height: '100%',
	// Until its first layout the terminal would otherwise be 80x24, and a
	// program that drew at the pane's real size before then is not asked to
	// draw again.
	...childSize,
	maxScrollback: 0,
	transparentBackground: true,
	selectable: false,
	onData(data) {
		childPty.current?.write(data);
	},
	onTerminalResize(cols, rows) {
		childSize.cols = cols;
		childSize.rows = rows;
		childPty.current?.resize(childWindow());
	},
});
const output = rendererOutput(renderer);
const encoder = new TextEncoder();
const graphics = new GraphicsForwarder(
	sequence => {
		if (output) return output.write(encoder.encode(sequence));
		process.stdout.write(sequence);
		return true;
	},
	Boolean(outerSocket),
	// Room is left for the passthrough wrapping and its doubled escapes.
	output
		? Math.min(512 * 1024, Number(output.maxAtomicWriteBytes) - 4096)
		: undefined,
);
// A terminal on this machine reads an upload's pixels from a file, which
// spares every tmux above the frame from parsing them.
const frameFiles = flags.includes(FRAME_GRAPHICS_FILES_FLAG)
	? await frameFileWriter()
	: undefined;
const fileTransfers = frameFiles
	? new FileTransfers(frameFiles.write)
	: undefined;
process.on('exit', () => frameFiles?.dispose());
const imageIds = new ImageIds(
	Math.imul(process.pid, 0x9e_37_79_b1) >>> 8,
	fileTransfers !== undefined,
);

const framedOutput = new FramedOutput({
	writeScreen(bytes) {
		terminal.write(imageIds.rewriteCells(bytes));
	},
	async writeGraphics(commands) {
		imageIds.nextFrame();
		const translated = commands.flatMap(({command, laterScreen}) =>
			imageIds.translate(command, laterScreen),
		);
		if (!fileTransfers) return graphics.forward(...translated);
		const sent: string[] = [];
		// An upload's chunks are taken in order, and its file is written before
		// the command that names it goes out.
		for (const command of translated)
			sent.push(...(await fileTransfers.rewrite(command)));
		return graphics.forward(...sent);
	},
	requestFrame() {
		renderer.requestRender();
	},
	schedule(callback, ms) {
		const timer = setTimeout(callback, ms);
		return () => {
			clearTimeout(timer);
		};
	},
});
let cellSize: CellSize | undefined;
// The nested tmux client asks for the pane's size, and while a question is
// unanswered tmux holds every lone Escape waiting to see whether it starts
// the reply.
const childReplies: {write?: (reply: string) => void} = {};
const pixelSizes = new PixelSizeReplies(
	reply => childReplies.write?.(reply),
	(callback, ms) => {
		const timer = setTimeout(callback, ms);
		return () => {
			clearTimeout(timer);
		};
	},
);
renderer.setFrameCallback(async () => {
	learnCellSize(terminalCellSize());
	await framedOutput.flushFrame();
});
// Keys go to the program as the bytes tmux wrote, without passing through
// the renderer's input parser; see FrameInputRouter. Until the program has
// started, everything read is the terminal answering the renderer.
const inputRouter = new FrameInputRouter();
let heldInput: ReturnType<typeof setTimeout> | undefined;
interceptInput(renderer, process.stdin, (chunk, parse) => {
	graphics.readReplies(
		typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1'),
	);
	if (!childPty.current || typeof chunk === 'string') {
		parse(chunk);
		return;
	}

	clearTimeout(heldInput);
	for (const segment of inputRouter.route(chunk)) {
		if (segment.to === 'program')
			childPty.current.write(programGraphicsReplies(segment.bytes));
		else parse(Buffer.from(segment.bytes));
	}

	if (!process.stdin.isPaused()) releaseHeldInput();
});
// The program was too far behind for its input to be read until now.
process.stdin.on('resume', () => {
	inputRouter.readAgain();
	releaseHeldInput();
});

// The rest of a sequence the read ended in arrives at once if it is coming.
function releaseHeldInput(): void {
	if (!inputRouter.isHolding) return;
	heldInput = setTimeout(() => {
		const held = inputRouter.release();
		if (held) childPty.current?.write(held);
	}, 3);
}

// The terminal a paste came from has already made it safe to paste. The
// embedded terminal's own encoding would replace Escape, Ctrl+C and Delete in
// it with spaces, so only its bracketing is used: what it puts around a
// single letter says whether the program asked for bracketed paste.
terminal.handlePaste = event => {
	const marker = 0x78;
	const framed = terminal.encodePaste(Uint8Array.of(marker));
	const at = framed.indexOf(marker);
	childPty.current?.write(
		Buffer.concat([
			framed.subarray(0, at),
			event.bytes,
			framed.subarray(at + 1),
		]),
	);
};
frame.add(terminal);
terminal.focus();

renderer.on('focus', () => {
	graphics.probe();
	isActive = true;
	renderer.requestRender();
});
renderer.on('blur', () => {
	isActive = false;
	renderer.requestRender();
});
if (outerSocket && paneId)
	routeDrops(renderer, {socket: outerSocket, paneId, isFocused: isActive});

graphics.probe();

// Agent text has turned dark on dark over SSH without a reproduction
// (pappardelle-mocn), so every palette the frame applies is logged.
const log = createLogger('pane-frame');
const startedAt = performance.now();
// Longer than tmux holds replies behind a palette query the client ignores,
// so a query ends on its own status reply rather than leaving it to the next.
const PALETTE_TIMEOUT_MS = 1000;

function describeColors(colors: FrameColors): string {
	const reported = colors.palette.filter(Boolean).length;
	return [
		`fg=${colors.defaultForeground ?? 'none'}`,
		`bg=${colors.defaultBackground ?? 'none'}`,
		`palette=${reported}/${colors.palette.length}`,
		`color7=${colors.palette[7] ?? 'none'}`,
		`color8=${colors.palette[8] ?? 'none'}`,
	].join(' ');
}

function paneLabel(): string {
	return `pane=${paneId || 'none'} title=${JSON.stringify(title)}`;
}

// Loaded before the child starts so its first output is already in the
// user's colors, and again whenever the terminal switches theme.
await followTerminalColors(
	rendererColorSource(renderer, sequence => {
		process.stdout.write(sequence);
	}),
	({colors, ms, timedOut}, reason) => {
		const environment =
			reason === 'start'
				? ` startedMs=${Math.round(startedAt)} TERM=${process.env['TERM'] ?? ''} COLORTERM=${process.env['COLORTERM'] ?? ''} ssh=${process.env['SSH_CONNECTION'] ? 'yes' : 'no'}`
				: '';
		log.info(
			`palette ${reason} ${paneLabel()} atMs=${Math.round(performance.now() - startedAt)} ms=${ms} timedOut=${timedOut} ${describeColors(colors)}${environment}`,
		);
		terminal.setDefaultColors(embeddedDefaults(colors));
		terminal.invalidate();
		renderer.requestRender();
	},
	PALETTE_TIMEOUT_MS,
);

// Programs in the pane, and the tmux client between them and this frame,
// read the pixel size from the pty. Without it tmux takes its 16x32 default,
// and terminal-browser lays a page out wider than the cells the terminal
// draws it in, so its clicks land beside what they were aimed at.
function learnCellSize(cell: CellSize | undefined): void {
	pixelSizes.learn(cell);
	if (!cell || cell.width <= 0 || cell.height <= 0) return;
	if (cell.width === cellSize?.width && cell.height === cellSize.height) return;
	cellSize = cell;
	childPty.current?.resize(childWindow());
}

function childWindow(): WindowSize {
	return {
		...childSize,
		xPixels: Math.round(childSize.cols * (cellSize?.width ?? 0)),
		yPixels: Math.round(childSize.rows * (cellSize?.height ?? 0)),
	};
}

// The frame's own pty carries the outer tmux's pixel size from the start; the
// renderer learns the resolution only once the terminal has answered.
function terminalCellSize(): CellSize | undefined {
	const own = windowSize(0);
	if (own && own.xPixels > 0 && own.yPixels > 0)
		return {width: own.xPixels / own.cols, height: own.yPixels / own.rows};
	const {resolution} = renderer;
	if (!resolution) return undefined;
	return {
		width: resolution.width / renderer.terminalWidth,
		height: resolution.height / renderer.terminalHeight,
	};
}

function answerSize(query: SizeQuery): void {
	if (query === 'pixels') {
		pixelSizes.answer(() => childSize);
		return;
	}

	childReplies.write?.(`\u001B[8;${childSize.rows};${childSize.cols}t`);
}

// The program's keypad mode was passed on to this pane, and a program that is
// killed does not take it back.
// The terminal answers about the IDs the frame gave the program's images.
function programGraphicsReplies(bytes: Uint8Array): Uint8Array {
	const text = Buffer.from(bytes).toString('latin1');
	if (!text.includes('\u001B_Gi=')) return bytes;
	return Buffer.from(
		text.replaceAll(
			/\u001B_Gi=(\d+)/g,
			(_, id: string) => `\u001B_Gi=${imageIds.programId(Number(id))}`,
		),
		'latin1',
	);
}

function leaveKeypadMode(): void {
	process.stdout.write('\u001B>');
}

const scanner = new OscScanner();
const childEnv = [
	'env',
	'-u',
	'TMUX',
	'-u',
	'TMUX_PANE',
	'TERM=xterm-256color',
	'COLORTERM=truecolor',
];

// tmux takes a client's pixel size only along with a change of rows or
// columns, so the nested client starts with it.
learnCellSize(terminalCellSize());

// The rail moves this pane's nested tmux client between sessions by its tty,
// which only the child can see, so the child publishes it before starting and
// signals the rail, which is waiting for it. A child without a program yet
// waits for the rail's signal first, so that its tty still appears only once
// the program is about to run. The shell that follows the program is added
// here, as tmux 3.4 prints an option's `$SHELL` with a backslash before it.
const child = new PtyProcess(
	[
		...childEnv,
		...(awaitsCommand
			? [
					'/bin/sh',
					'-c',
					't=$(tty); tmux -S "$1" wait-for "$5" && exec /bin/sh -c "$(tmux -S "$1" set-option -p -t "$2" "$3" "$t" \\; wait-for -S "$6" \\; show-option -pqv -t "$2" "$4"); exec \\"\\$SHELL\\" -l"',
					'sh',
					outerSocket,
					paneId,
					CLIENT_TTY_OPTION,
					FRAME_COMMAND_OPTION,
					frameReadyChannel(paneId),
					frameStartedChannel(paneId),
				]
			: [
					'/bin/sh',
					'-c',
					'[ -n "$1" ] && tmux -S "$1" set-option -p -t "$2" "$3" "$(tty)" \\; wait-for -S "$4" 2>/dev/null; shift 4; exec "$@"',
					'sh',
					outerSocket,
					paneId,
					CLIENT_TTY_OPTION,
					frameStartedChannel(paneId),
					...command,
				]),
	],
	childWindow(),
	data => {
		const events = scanner.feed(data);
		if (events.title !== undefined && events.title !== title) {
			title = events.title;
			renderer.requestRender();
		}

		for (const sequence of events.passthrough) process.stdout.write(sequence);
		childReplies.write ??= reply => {
			void child.write(reply);
		};
		for (const query of events.sizeQueries) answerSize(query);
		framedOutput.receive(events.output);
	},
);

// The child runs in its own pty, so closing or respawning the pane signals
// only this process. Without passing it on, the nested client would keep this
// process waiting forever.
let closing = false;
async function close(status: number): Promise<void> {
	if (closing) return;
	closing = true;
	leaveKeypadMode();
	renderer.destroy();
	await child.close();
	process.exitCode = status;
}

for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT'] as const) {
	process.on(signal, () => {
		void child.kill(signal);
		void close(0);
	});
}

childPty.current = child;
child.holdBack(process.stdin);
// Bun runs on while a top-level await is pending, and a child that outlives
// its hangup never exits for this process to see, so its exit is not awaited
// here.
function closeOnExit(): void {
	void child.exited.then(async status => {
		if (closing) return;
		graphics.forward(...imageIds.deleteAll());
		await close(status);
	});
}

closeOnExit();

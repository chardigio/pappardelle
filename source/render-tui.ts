import {createElement, useEffect, type ReactNode} from 'react';
import {deliverHeldKeysAtOnce} from './lone-escape.ts';
import {isInTmux} from './tmux.ts';
import {mainKeyboardKey} from './key-press.ts';
import TuiErrorBoundary from './components/TuiErrorBoundary.tsx';
import {TuiServicesProvider, type TuiServices} from './tui-services.tsx';
import {
	createCliRenderer,
	parseKeypress,
	type CliRenderer,
	type CliRendererConfig,
} from '@opentui/core';
import {createRoot, flushSync} from '@opentui/react';

/**
 * tmux doesn't answer the ?2027 grapheme-width query, so OpenTUI would fall
 * back to wcwidth and split emoji clusters that tmux draws as one 2-cell glyph.
 * The rail never shows images, and tmux puts the graphics probe's payload in
 * the pane title. Passed to the renderer rather than set on process.env so
 * agent sessions spawned from the rail don't inherit them.
 */
export const tmuxRendererEnvironment: Readonly<Record<string, string>> = {
	OPENTUI_FORCE_UNICODE: '1',
	OPENTUI_GRAPHICS: '0',
};

/** Runs `onMounted` once everything under it has mounted its effects. */
function Mounted({
	onMounted,
	children,
}: {
	onMounted: () => void;
	children?: ReactNode;
}): ReactNode {
	useEffect(() => {
		onMounted();
	}, [onMounted]);
	return children;
}

// How long keys typed at start-up wait for a view that never says it is ready.
const TYPED_AHEAD_WAIT_MS = 1000;

/**
 * OpenTUI dispatches every key of one input write before React renders, so a
 * key would act on the state from before the keys ahead of it, and a dialog
 * opened by one key would miss the rest. Each key and paste is committed, its
 * effects included, before the next is dispatched. All listeners of one key
 * still see the same state, so a key one of them hands on is not acted on twice.
 * A keypad key goes out as the main keyboard's, so no listener has to know both.
 */
export function commitEachKey(renderer: CliRenderer): void {
	const {keyInput} = renderer;
	const dispatchKey = keyInput.processParsedKey.bind(keyInput);
	const dispatchPaste = keyInput.processPaste.bind(keyInput);
	keyInput.processParsedKey = key =>
		flushSync(() => dispatchKey(mainKeyboardKey(key)));
	keyInput.processPaste = (bytes, metadata) => {
		flushSync(() => {
			dispatchPaste(bytes, metadata);
		});
	};
}

/**
 * Each terminal (rail or tmux popup) has its own renderer and input stream.
 * `ready` resolves when the view can act on keys; by default, as soon as it
 * has mounted.
 */
export async function renderTui(
	node: ReactNode,
	{
		renderer: options = {},
		services,
		onFailedViewClose,
		ready = Promise.resolve(),
	}: {
		renderer?: CliRendererConfig;
		/** Given to every component under the root. */
		services?: TuiServices;
		onFailedViewClose?: (renderer: CliRenderer) => void;
		ready?: Promise<void>;
	} = {},
) {
	// The renderer reads input as soon as it exists, before the tree has
	// mounted anything that listens for keys. Keys typed in that time are kept
	// and delivered once the view can act on them.
	const typedAhead: string[] = [];
	let isKeepingKeys = true;
	const keepKey = (sequence: string): boolean => {
		if (!isKeepingKeys || !parseKeypress(sequence)) return false;
		// Until the renderer makes the terminal raw, the terminal turns Enter
		// into a line feed.
		typedAhead.push(sequence === '\n' ? '\r' : sequence);
		return true;
	};

	const stdin = options.stdin ?? process.stdin;
	const renderer = await createCliRenderer({
		screenMode: 'alternate-screen',
		// OpenTUI's overlay would replace console.error with an in-memory cache
		// the rail never shows, hiding React and OpenTUI diagnostics from the log.
		consoleMode: 'disabled',
		externalOutputMode: 'passthrough',
		openConsoleOnError: false,
		environment: isInTmux() ? tmuxRendererEnvironment : {},
		targetFps: 60,
		// A key that lands just after a frame waits for the next one.
		maxFps: 120,
		...options,
		prependInputHandlers: [keepKey, ...(options.prependInputHandlers ?? [])],
	});
	commitEachKey(renderer);
	const deliverTypedAhead = () => {
		isKeepingKeys = false;
		renderer.removeInputHandler(keepKey);
		for (const sequence of typedAhead.splice(0))
			renderer.keyInput.processParsedKey(parseKeypress(sequence)!);
	};

	// Delivered from a promise rather than the mount effect itself: a key
	// dispatched inside a React effect cannot commit before the next one.
	const onMounted = () => {
		const timer = setTimeout(deliverTypedAhead, TYPED_AHEAD_WAIT_MS);
		void ready.then(() => {
			clearTimeout(timer);
			deliverTypedAhead();
		});
	};

	// A key that skips the parser skips its input handlers too, and would
	// arrive ahead of the keys still being kept.
	if (isInTmux()) deliverHeldKeysAtOnce(renderer, stdin, keepKey);
	const root = createRoot(renderer);
	const onClose = onFailedViewClose && (() => onFailedViewClose(renderer));
	const rerender = (next: ReactNode) =>
		root.render(
			createElement(
				Mounted,
				{onMounted},
				createElement(
					TuiErrorBoundary,
					{onClose},
					services
						? createElement(TuiServicesProvider, {services}, next)
						: next,
				),
			),
		);
	rerender(node);
	return {renderer, root, rerender};
}

/**
 * OpenTUI's own Ctrl+C exit only destroys the renderer, which would leave the
 * layout's viewer panes behind. Pair with `exitOnCtrlC: false`.
 */
export function quitOnCtrlC(renderer: CliRenderer, quit: () => void): void {
	renderer.keyInput.on('keypress', event => {
		if (event.ctrl && event.name === 'c') quit();
	});
}

const quitSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * OpenTUI's default exit signals but for two kinds. `quitOnSignals` handles the
 * quit signals, so they close the layout like `q` does. SIGPIPE stays ignored,
 * as Bun starts with it: a write to a broken pipe is only that write's error,
 * and once a listener is removed the signal kills the process.
 */
export const rendererExitSignals: NodeJS.Signals[] = [
	'SIGQUIT',
	'SIGABRT',
	'SIGBREAK',
	'SIGBUS',
];

/**
 * A terminal closing (SIGHUP) or a kill would otherwise only destroy the
 * renderer and leave the layout's viewer panes behind, or a session holding
 * only viewers that the next `pappardelle` attaches to. Quitting runs once,
 * and the listener stays for the rest of teardown: with none left, a second
 * signal would kill the process before the renderer restores the terminal.
 */
export function quitOnSignals(quit: () => void): void {
	let quitting = false;
	const onSignal = () => {
		if (quitting) return;
		quitting = true;
		quit();
	};

	for (const signal of quitSignals) process.on(signal, onSignal);
}

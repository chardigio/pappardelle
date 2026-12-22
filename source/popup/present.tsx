import type {CliRenderer} from '@opentui/core';
import {useRenderer} from '@opentui/react';
import {useEffect, useState} from 'react';
import {renderTui} from '../render-tui.ts';
import PopupRoot from '../components/PopupRoot.tsx';
import type {PopupActions, PopupSpec} from './spec.ts';
import type {PopupTerminal} from './terminal.ts';
import type {TuiServices} from '../tui-services.tsx';

// The popup's PTY counts as remote to OpenTUI, which then forwards no
// environment; without TERM and COLORTERM it converts palette colors to RGB.
const popupEnvKeys = [
	'TERM',
	'COLORTERM',
	'TERM_PROGRAM',
	'TERM_PROGRAM_VERSION',
	'TMUX',
];

/**
 * Keeps `PopupRoot` and its OpenTUI renderer sized to the popup PTY even when
 * the host (such as a Rex floating layer) updates `TIOCGWINSZ` after launch.
 */
function SizedPopupRoot({
	spec,
	actions,
	output,
}: {
	spec: PopupSpec;
	actions: PopupActions;
	output: PopupTerminal['output'];
}) {
	const renderer = useRenderer();
	const [dims, setDims] = useState({
		width: output.columns || 80,
		height: output.rows || 24,
	});
	useEffect(() => {
		const sync = () => {
			const width = output.columns || 80;
			const height = output.rows || 24;
			renderer.resize(width, height);
			setDims(prev =>
				prev.width === width && prev.height === height ? prev : {width, height},
			);
		};

		output.on('resize', sync);
		sync();
		return () => {
			output.off('resize', sync);
		};
	}, [output, renderer]);
	return (
		<PopupRoot
			spec={spec}
			actions={actions}
			width={dims.width}
			height={dims.height}
		/>
	);
}

/** Render into the popup PTY, with an independent OpenTUI renderer. */
export function presentPopup(
	spec: PopupSpec,
	actions: PopupActions,
	terminal: PopupTerminal,
	services: TuiServices,
): () => void {
	let renderer: CliRenderer | undefined;
	let closing = false;
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		actions.cancel();
		terminal.close();
	};
	const close = () => {
		closing = true;
		terminal.dismiss();
		// Answers originate in key handlers. Defer teardown until dispatch ends.
		queueMicrotask(() => renderer?.destroy());
	};
	// Once tmux is tearing the popup's tty down, OpenTUI's raw-mode reset on it
	// throws, and the logged throw would show in the rail's error count. A
	// dismissed popup's tty can go at any moment, before either event below.
	const {input} = terminal;
	const setRawMode = input.setRawMode.bind(input);
	input.setRawMode = mode => (closing ? input : setRawMode(mode));
	input.once('close', () => {
		closing = true;
	});
	void terminal.closed.then(close);
	void renderTui(
		<SizedPopupRoot spec={spec} actions={actions} output={terminal.output} />,
		{
			services,
			renderer: {
				stdin: terminal.input,
				stdout: terminal.output,
				forwardEnvKeys: popupEnvKeys,
				// Ctrl+C destroys only this renderer; it does not exit the rail process.
				exitOnCtrlC: true,
				exitSignals: [],
				useMouse: false,
			},
		},
	)
		.then(view => {
			renderer = view.renderer;
			void renderer.closed.catch(finish).then(finish);
			if (closing) renderer.destroy();
		})
		.catch(finish);
	return close;
}

import type {BoxRenderable, ColorInput} from '@opentui/core';
import {useRef, useState} from 'react';
import {terminalColor} from '../tui-style.ts';
import {alignRunsRight} from '../truncate-to-width.ts';
import {useWidthMethod} from './use-width-method.ts';

export type Run = {text: string; fg?: ColorInput; attributes?: number};

const noRuns: Run[] = [];

/**
 * One row that fills its parent's width and ends in '…' when the text does not
 * fit. OpenTUI's own `truncate` cuts from the middle with '...', so the row is
 * measured and cut here. Runs in `trailing` sit against the right edge, and
 * `runs` give up their cells to them first.
 */
export default function TruncatedLine({
	runs,
	trailing = noRuns,
}: {
	runs: Run[];
	trailing?: Run[];
}) {
	const box = useRef<BoxRenderable>(null);
	const [width, setWidth] = useState<number>();
	const widthMethod = useWidthMethod();
	const shown: Run[] =
		width === undefined
			? [...runs, ...trailing]
			: alignRunsRight(runs, trailing, width, widthMethod);
	return (
		<box
			ref={box}
			flexDirection="row"
			width="100%"
			height={1}
			overflow="hidden"
			onSizeChange={() => {
				if (box.current) setWidth(box.current.width);
			}}
		>
			<text flexShrink={0} wrapMode="none">
				{shown.map((run, index) => (
					<span
						key={index}
						fg={run.fg ?? terminalColor()}
						attributes={run.attributes}
					>
						{run.text}
					</span>
				))}
			</text>
		</box>
	);
}

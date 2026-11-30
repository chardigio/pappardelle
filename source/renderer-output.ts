import type {CliRenderer} from '@opentui/core';

/** The renderer's native output queue, as far as Pappardelle writes to it. */
export type RendererOutput = {
	/** False once the session has failed or is closing. */
	readonly open: boolean;
	/** False when the queue is full and the bytes were not taken. */
	write(bytes: Uint8Array): boolean;
	/** Settles once accepted output has gone out. */
	idle(): Promise<void>;
	readonly maxAtomicWriteBytes: bigint;
};

// OpenTUI keeps the session private. A sequence written to it goes out in the
// same queue as the renderer's frames, so it never lands inside one.
export function rendererOutput(
	renderer: CliRenderer,
): RendererOutput | undefined {
	return (renderer as unknown as {nativeSession?: RendererOutput})
		.nativeSession;
}

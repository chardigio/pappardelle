/**
 * Ends a CLI run from wherever the failure is found: the entry point prints
 * the message and exits with the code.
 */
export class CliExit extends Error {
	constructor(
		message: string,
		readonly exitCode: number,
	) {
		super(message);
		this.name = 'CliExit';
	}
}

/** The code `run` ends with, or the one a CliExit it threw carries, once its message is printed. */
export async function cliExitCode(
	run: () => Promise<number> | number,
): Promise<number> {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof CliExit)) throw error;
		console.error(error.message);
		return error.exitCode;
	}
}

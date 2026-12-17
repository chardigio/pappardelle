/**
 * Ends a CLI run from inside a verb, where a callback has no way to hand back
 * a failure: the entry point prints the message and exits with the code.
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

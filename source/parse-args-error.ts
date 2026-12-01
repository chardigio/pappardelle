/** Whether `node:util`'s `parseArgs` threw it: a usage error, not a failed command. */
export function isParseArgsError(error: unknown): error is Error {
	return (
		error instanceof Error &&
		'code' in error &&
		typeof error.code === 'string' &&
		error.code.startsWith('ERR_PARSE_ARGS_')
	);
}

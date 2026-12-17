/** The variable's value; without one, prints how to set it. */
export function requiredEnv(name: string, example: string): string | undefined {
	const value = process.env[name];
	if (value) return value;
	console.error(`\u274C ${name} is required. Example:\n  ${example}`);
	return undefined;
}

/**
 * Bun's loose comparison reads a key holding `undefined` as a missing key, so
 * a status or row that only gained or lost such a key would pass as unchanged.
 */
export function isDeepStrictEqual(a: unknown, b: unknown): boolean {
	return Bun.deepEquals(a, b, true);
}

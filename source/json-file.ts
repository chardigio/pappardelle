export async function readJsonFile(file: string): Promise<unknown> {
	try {
		return (await Bun.file(file).json()) as unknown;
	} catch {
		return undefined;
	}
}

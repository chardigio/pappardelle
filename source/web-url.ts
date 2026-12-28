/**
 * macOS `open` reads an argument that is not a URL as a file path, so a slug,
 * an empty string, or a provider's error text opens Finder (or an app, for a
 * value that starts with `-`) and looks like a success. Only a value that
 * passes this check may reach `open`.
 */
export function isWebUrl(value: string): boolean {
	if (!/^https?:\/\//i.test(value)) return false;
	try {
		return new URL(value).hostname !== '';
	} catch {
		return false;
	}
}

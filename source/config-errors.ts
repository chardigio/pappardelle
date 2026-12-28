import {errorMessage} from './error-message.ts';

/** The keys from the config's top level down to a setting; a number is a list index. */
export type KeyPath = ReadonlyArray<string | number>;

export type ConfigError = {
	/** The file it comes from, by its layer's label; unset when no one file explains it. */
	file?: string;
	/** Empty when it isn't about a key, as for a file that doesn't parse. */
	path: KeyPath;
	message: string;
};

export function configError(path: KeyPath, message: string): ConfigError {
	return {path, message};
}

/** As a person would write it: `profiles.api.commands[0].run`. */
export function formatKeyPath(path: KeyPath): string {
	return path
		.map((key, index) => {
			if (typeof key === 'number') return `[${key}]`;
			const name = /^\S+$/.test(key) ? key : `"${key}"`;
			return index === 0 ? name : `.${name}`;
		})
		.join('');
}

function errorText({path, message}: ConfigError): string {
	return path.length > 0 ? `${formatKeyPath(path)}: ${message}` : message;
}

/** The error on its own, naming its file where one explains it. */
export function configErrorText(error: ConfigError): string {
	return error.file ? `${error.file}: ${errorText(error)}` : errorText(error);
}

/** The one file all the errors come from, if there is one. */
function brokenFile(errors: readonly ConfigError[]): string | undefined {
	const files = new Set(errors.map(({file}) => file));
	return files.size === 1 ? [...files][0] : undefined;
}

/** What to call the config in a sentence about its errors: the broken file, if there is one. */
export function brokenConfigName(errors: readonly ConfigError[]): string {
	return brokenFile(errors) ?? 'the config';
}

/** Each error for text that names the broken file, if there is one, so they don't repeat it. */
function errorTexts(errors: readonly ConfigError[]): string[] {
	const isFileNamed = brokenFile(errors) !== undefined;
	return errors.map(error =>
		isFileNamed ? errorText(error) : configErrorText(error),
	);
}

export function formatConfigErrors(errors: readonly ConfigError[]): string {
	return `Invalid ${brokenFile(errors) ?? 'Pappardelle'} configuration:\n${errorTexts(
		errors,
	)
		.map(text => `  - ${text}`)
		.join('\n')}`;
}

/** The errors on one line, for text that names the broken file; a YAML error's code excerpt is dropped. */
export function inlineConfigErrors(errors: readonly ConfigError[]): string {
	return errorTexts(errors)
		.map(text => text.split('\n')[0]!.trim().replace(/:$/, ''))
		.join('; ');
}

/** What is invalid and why, for the rail and other one-line places. */
export function invalidConfigLine(errors: readonly ConfigError[]): string {
	return `${brokenFile(errors) ?? 'The config'} is invalid: ${inlineConfigErrors(errors)}`;
}

export class ConfigNotFoundError extends Error {
	repoRoot: string;

	constructor(repoRoot: string) {
		super(`No .pappardelle.yml found at repository root: ${repoRoot}`);
		this.name = 'ConfigNotFoundError';
		this.repoRoot = repoRoot;
	}
}

export class ConfigValidationError extends Error {
	errors: ConfigError[];

	constructor(errors: ConfigError[]) {
		super(formatConfigErrors(errors));
		this.name = 'ConfigValidationError';
		this.errors = errors;
	}
}

/** What a thrown error says is wrong with the config, or with `file`. */
export function thrownConfigErrors(
	error: unknown,
	file?: string,
): ConfigError[] {
	return error instanceof ConfigValidationError
		? error.errors
		: [{file, path: [], message: errorMessage(error)}];
}

export class NotInGitRepoError extends Error {
	constructor() {
		super('Not in a git repository');
		this.name = 'NotInGitRepoError';
	}
}

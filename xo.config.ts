import type {FlatXoConfig, XoConfigItem} from 'xo';

type Rules = NonNullable<XoConfigItem['rules']>;
type RuleEntry = NonNullable<Rules[string]>;

// A rule set in a later block replaces the earlier setting for the files it
// matches, so every no-restricted-imports setting starts from xo's own list.
const XO_RESTRICTED_IMPORTS = [
	'error',
	'domain',
	'freelist',
	'smalloc',
	'punycode',
	'sys',
	'querystring',
	'colors',
];

type RestrictedImport = {name: string; importNames?: string[]; message: string};

/** The node: module and its bare name. */
const nodeModule = (
	name: string,
	ban: Omit<RestrictedImport, 'name'>,
): RestrictedImport[] => [
	{name: `node:${name}`, ...ban},
	{name, ...ban},
];

const SYNC_FS_MESSAGE =
	'Use the async API: node:fs/promises, Bun.file, Bun.write or pathExists from source/path-exists.ts.';
const READ_FILE_MESSAGE = 'Use Bun.file(path).text() or .json().';
const SLEEP_MESSAGE = 'Use Bun.sleep.';

/** Packages Bun has built in, banned everywhere, tests included. */
const PACKAGE_BANS: RestrictedImport[] = [
	{name: 'sonic-boom', message: 'Use Bun.file(path).writer().'},
	{name: 'string-width', message: 'Use Bun.stringWidth.'},
	{name: 'widest-line', message: 'Use Bun.stringWidth on each line.'},
	{name: 'semver', message: 'Use Bun.semver.'},
	{name: 'node:test', message: 'Use bun:test.'},
];

/** Node APIs Bun replaces, banned outside tests. */
const RUNTIME_IMPORT_BANS: RestrictedImport[] = [
	...nodeModule('child_process', {
		message:
			'Start processes with runProcess, runTiedProcess, readProcess, startProcess or startDetached from source/subprocess.ts.',
	}),
	...nodeModule('crypto', {
		message: 'Use the global crypto or Bun.CryptoHasher.',
	}),
	...nodeModule('net', {
		message: 'Use Bun.listen and Bun.connect through source/line-socket.ts.',
	}),
	...nodeModule('url', {
		message: 'Use Bun.fileURLToPath and Bun.pathToFileURL.',
	}),
	...nodeModule('timers/promises', {
		importNames: ['setTimeout'],
		message:
			'Use Bun.sleep, or sleep from source/sleep.ts to stop on an AbortSignal.',
	}),
	...nodeModule('fs/promises', {
		importNames: ['readFile'],
		message: READ_FILE_MESSAGE,
	}),
	...nodeModule('fs', {importNames: ['readFile'], message: READ_FILE_MESSAGE}),
	...nodeModule('fs', {
		importNames: ['promises'],
		message: 'Import what you use from node:fs/promises by name.',
	}),
];

const SYNC_FS_IMPORTS = {
	regex: '^(node:)?fs$',
	importNamePattern: 'Sync$',
	message: SYNC_FS_MESSAGE,
};

// Named imports only, so the bans on sync calls and readFile see every use.
const FS_MODULE_IMPORTS = [
	'ImportDefaultSpecifier',
	'ImportNamespaceSpecifier',
].map(specifier => ({
	selector: `ImportDeclaration:matches([source.value='fs'], [source.value='node:fs'], [source.value='fs/promises'], [source.value='node:fs/promises']) > ${specifier}`,
	message: 'Import what you use from node:fs or node:fs/promises by name.',
}));

// A setTimeout with a third argument resolves a value, as a race's timer does.
const PROMISED_TIMEOUTS = [
	{
		selector:
			"NewExpression[callee.name='Promise'] > ArrowFunctionExpression > CallExpression.body[callee.name='setTimeout'][arguments.length=2]",
		message: SLEEP_MESSAGE,
	},
	{
		selector:
			"NewExpression[callee.name='Promise'] > :function > BlockStatement.body[body.length=1] > ExpressionStatement > CallExpression.expression[callee.name='setTimeout'][arguments.length=2]",
		message: SLEEP_MESSAGE,
	},
];

// unicorn/no-process-exit lets a file with a hashbang exit.
const PROCESS_EXIT = {
	object: 'process',
	property: 'exit',
	message: 'Set process.exitCode and close what keeps the process running.',
};

const BUN_SPAWN = ['spawn', 'spawnSync'].map(property => ({
	object: 'Bun',
	property,
	message: 'Start processes through source/subprocess.ts.',
}));

const restrictedImports = (
	paths: RestrictedImport[],
	patterns: Array<typeof SYNC_FS_IMPORTS> = [],
): RuleEntry => [
	'error',
	{
		paths: [...XO_RESTRICTED_IMPORTS, ...paths],
		...(patterns.length > 0 ? {patterns} : {}),
	},
];

/** The runtime bans, with or without the ban on sync node:fs calls. */
const runtimeBans = ({syncFs}: {syncFs: boolean}): Rules => ({
	'@typescript-eslint/no-restricted-imports': restrictedImports(
		[...PACKAGE_BANS, ...RUNTIME_IMPORT_BANS],
		syncFs ? [SYNC_FS_IMPORTS] : [],
	),
	'no-restricted-syntax': ['error', ...PROMISED_TIMEOUTS, ...FS_MODULE_IMPORTS],
});

const config: FlatXoConfig = [
	{
		react: true,
		prettier: true,
		semicolon: true,
		rules: {
			'react/prop-types': 'off',
			'react/prefer-read-only-props': 'off',
			'react/jsx-no-leaked-render': 'off',
			'react/no-array-index-key': 'off',
			'react/no-unescaped-entities': 'off',
			'@typescript-eslint/naming-convention': 'off',
			'@typescript-eslint/consistent-type-definitions': 'off',
			'@typescript-eslint/no-unsafe-call': 'off',
			'@typescript-eslint/no-unsafe-assignment': 'off',
			'@typescript-eslint/no-unsafe-argument': 'off',
			'@typescript-eslint/no-unsafe-member-access': 'off',
			'@typescript-eslint/no-unsafe-return': 'off',
			'@typescript-eslint/no-confusing-void-expression': 'off',
			'@typescript-eslint/prefer-nullish-coalescing': 'off',
			'@typescript-eslint/padding-line-between-statements': 'off',
			'@typescript-eslint/no-restricted-types': 'off',
			'@typescript-eslint/prefer-optional-chain': 'off',
			'unicorn/filename-case': 'off',
			'unicorn/catch-error-name': 'off',
			'unicorn/prevent-abbreviations': 'off',
			'unicorn/text-encoding-identifier-case': 'off',
			'unicorn/numeric-separators-style': 'off',
			'unicorn/explicit-length-check': 'off',
			'unicorn/prefer-export-from': 'off',
			'unicorn/prefer-ternary': 'off',
			'unicorn/no-negated-condition': 'off',
			'n/prefer-global/process': 'off',
			'n/file-extension-in-import': 'off',
			'capitalized-comments': 'off',
			complexity: 'off',
			'no-await-in-loop': 'off',
			'unicorn/escape-case': 'off',
			'unicorn/no-hex-escape': 'off',
			'unicorn/better-regex': 'off',
			'unicorn/prefer-number-properties': 'off',
			'unicorn/prefer-string-raw': 'off',
			'@stylistic/padding-line-between-statements': 'off',
			'import-x/order': 'off',
			'import-x/no-duplicates': 'off',
			'react/jsx-sort-props': 'off',
			'no-implicit-coercion': 'off',
			'logical-assignment-operators': 'off',
			'@typescript-eslint/prefer-regexp-exec': 'off',
			'import-x/first': 'off',
			'promise/prefer-await-to-then': 'off',
			'@typescript-eslint/no-empty-function': 'off',
			'@typescript-eslint/no-floating-promises': 'off',
			'@typescript-eslint/restrict-plus-operands': 'off',
			'@typescript-eslint/no-unnecessary-type-assertion': 'off',
			'@typescript-eslint/no-base-to-string': 'off',
			'@typescript-eslint/restrict-template-expressions': 'off',
			'@typescript-eslint/member-ordering': 'off',
			'unicorn/no-for-loop': 'off',
			'@typescript-eslint/parameter-properties': 'off',
			'unicorn/prefer-string-replace-all': 'off',
			'unicorn/prefer-includes': 'off',
			'no-negated-condition': 'off',
			'react/react-in-jsx-scope': 'off',
			'react/no-unknown-property': 'off',
			'no-bitwise': 'off',
			'no-restricted-properties': ['error', PROCESS_EXIT],
			'@eslint-community/eslint-comments/no-use': 'error',
			'@typescript-eslint/prefer-promise-reject-errors': [
				'error',
				{allowThrowingUnknown: true},
			],
			'no-control-regex': 'off',
			'no-template-curly-in-string': 'off',
		},
	},
	{
		files: ['**/*.{ts,tsx}'],
		rules: {
			'@typescript-eslint/no-restricted-imports':
				restrictedImports(PACKAGE_BANS),
		},
	},
	{
		files: ['source/**/*.{ts,tsx}', 'scripts/**/*.{ts,tsx}'],
		rules: {
			...runtimeBans({syncFs: true}),
			'no-restricted-properties': ['error', PROCESS_EXIT, ...BUN_SPAWN],
		},
	},
	{
		// The one module that starts child processes.
		files: ['source/subprocess.ts'],
		rules: {'no-restricted-properties': ['error', PROCESS_EXIT]},
	},
	{
		// Exit listeners, which can't await: the logger's last lines and the
		// frame's file ring removal.
		files: ['source/logger.ts', 'source/pane-frame-file-transfer.ts'],
		rules: runtimeBans({syncFs: false}),
	},
	{
		files: ['**/*.test.{ts,tsx}'],
		rules: {
			'@typescript-eslint/no-restricted-imports':
				restrictedImports(PACKAGE_BANS),
			'no-restricted-syntax': 'off',
			'no-restricted-properties': ['error', PROCESS_EXIT],
		},
	},
	{
		files: ['source/**/*.tsx', 'source/**/*.test.ts'],
		rules: {'@typescript-eslint/promise-function-async': 'off'},
	},
	{ignores: ['scripts/benchmarks/tui-fixture.mjs']},
];

export default config;

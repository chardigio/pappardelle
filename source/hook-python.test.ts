import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {setTestEnv} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {defaultPluginInstallDeps, installPlugin} from './plugin-install.ts';

const PLUGIN = path.join(import.meta.dir, '../plugins/pappardelle');
const LAUNCHER = path.join(PLUGIN, 'hooks/run-python.sh');

function executable(file: string, script: string): string {
	fs.mkdirSync(path.dirname(file), {recursive: true});
	fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, {mode: 0o755});
	return file;
}

/** A home, a python3 first on PATH, and the launcher run with both. */
function hookMachine() {
	const dir = tempDir('hook-python-');
	const home = path.join(dir, 'home');
	const record = path.join(home, '.pappardelle', 'hook-python');
	fs.mkdirSync(path.dirname(record), {recursive: true});
	executable(path.join(dir, 'bin/python3'), 'echo "from PATH: $*"');
	return {
		dir,
		record: (python: string) => fs.writeFileSync(record, `${python}\n`),
		run(...args: string[]) {
			const {stdout, stderr, status} = spawnSync(LAUNCHER, args, {
				encoding: 'utf8',
				env: {
					HOME: home,
					PATH: `${dir}/bin:/usr/bin:/bin`,
					python: '/bin/echo',
				},
				input: '{"hook_event_name":"Stop"}\nsecond line',
			});
			return {stdout, stderr, status};
		},
	};
}

test('a hook runs on the recorded interpreter, with its input, arguments and exit code passed through', () => {
	const machine = hookMachine();
	machine.record(
		executable(
			path.join(machine.dir, 'python 3.13/bin/python3'),
			'printf "%s|" "$@"; cat; exit 3',
		),
	);
	expect(machine.run('/a hook.py', '', 'last')).toStrictEqual({
		stdout: '/a hook.py||last|{"hook_event_name":"Stop"}\nsecond line',
		stderr: '',
		status: 3,
	});
});

test('a hook runs python3 from PATH once the recorded interpreter is gone', () => {
	const machine = hookMachine();
	machine.record(path.join(machine.dir, 'removed/bin/python3'));
	expect(machine.run('hook.py')).toStrictEqual({
		stdout: 'from PATH: hook.py\n',
		stderr: '',
		status: 0,
	});
});

test('a hook runs python3 from PATH where no interpreter was recorded, whatever $python holds', () => {
	expect(hookMachine().run('hook.py')).toStrictEqual({
		stdout: 'from PATH: hook.py\n',
		stderr: '',
		status: 0,
	});
});

test("every Python hook of the plugin goes through the launcher, not PATH's python3", () => {
	for (const manifest of ['hooks/hooks.json', 'hooks.json']) {
		const commands = [
			...fs
				.readFileSync(path.join(PLUGIN, manifest), 'utf8')
				.matchAll(/"command": "(.*\.py.*)"/g),
		].map(match => match[1]!);
		expect(commands.length).toBeGreaterThan(0);
		expect(
			commands.filter(command => !command.includes('hooks/run-python.sh')),
		).toStrictEqual([]);
	}
});

/** What the install records and prints first where python3 is `script`, given a real Python. */
async function installWith(script: (python: string) => string) {
	// The first that runs: a mise shim refuses to under the run's HOME.
	const PATH = process.env['PATH'] ?? '';
	const python = PATH.split(path.delimiter)
		.map(
			bin =>
				spawnSync(
					path.join(bin, 'python3'),
					['-c', 'import sys; print(sys.executable)'],
					{encoding: 'utf8'},
				).stdout?.trim() ?? '',
		)
		.find(Boolean)!;

	const dir = tempDir('hook-python-install-');
	executable(path.join(dir, 'python3'), script(python));
	setTestEnv('PATH', `${dir}:${PATH}`);
	const hookPythonPath = path.join(dir, '.pappardelle', 'hook-python');
	const printed: string[] = [];
	await installPlugin({
		...defaultPluginInstallDeps('/unused'),
		hookPythonPath,
		agyConfigDir: path.join(dir, 'no-agy'),
		run: () => ({kind: 'not-found'}),
		print: line => printed.push(line),
		isLinkedWorktree: () => false,
	});
	return {
		python,
		recorded: fs.existsSync(hookPythonPath)
			? fs.readFileSync(hookPythonPath, 'utf8')
			: undefined,
		printed: printed[0],
	};
}

test('the install records the interpreter behind a shim', async () => {
	const {python, recorded} = await installWith(real => `exec "${real}" "$@"`);
	expect(recorded).toBe(`${python}\n`);
});

test('the install does not record a Python too old for the hooks', async () => {
	const {recorded, printed} = await installWith(
		real => `exec "${real}" -c "import sys; sys.version_info = (3, 8, 0)
$2"`,
	);
	expect(recorded).toBeUndefined();
	expect(printed).toContain(
		'it is Python 3.8, and the hooks need 3.9 or newer',
	);
});

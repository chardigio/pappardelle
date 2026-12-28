import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import {teardown} from './teardown.ts';

// Far above a source run's start-up on a slow runner; an entry that never
// ends is killed here.
export const HANG_MS = 20_000;

export type Run = {code: number | null; stdout: string; stderr: string};

export async function run(
	argv: string[],
	options: {cwd?: string; env?: Record<string, string>; stdin?: 'pipe'} = {},
): Promise<Run> {
	const [command, ...args] = argv;
	const child = spawn(command!, args, {
		cwd: options.cwd,
		env: {...process.env, ...options.env},
		stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'],
	});
	teardown(() => child.kill('SIGKILL'));
	const hang = setTimeout(() => child.kill('SIGKILL'), HANG_MS);
	let stdout = '';
	let stderr = '';
	child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
		stdout += chunk;
	});
	child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	const [code] = (await once(child, 'close')) as [number | null];
	clearTimeout(hang);
	return {code, stdout, stderr};
}

export const cli = (...args: string[]) => [
	process.execPath,
	path.resolve(import.meta.dirname, '../../source/cli.tsx'),
	...args,
];

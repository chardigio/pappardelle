import {spawn, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {confirm} from './confirm.ts';
import {
	buildNewSessionArgs,
	extractIssueKeyFromIdowOutput,
	idowSkippedAgentOverride,
	IDOW_SKIPPED_AGENT_OVERRIDE,
} from './session-routing.ts';
import type {SpaceRegistryDao} from './space-registry.ts';

export interface OpenSpaceCommandOptions {
	command: string;
	prompt: string;
	issueKey: string | null;
	resume?: boolean;
	profileName?: string;
	/** Launches the space's agent on this agent profile, which the space keeps. */
	agentProfileName?: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** Resolves false when the space's agent didn't start after `since`. */
	waitForAgent?: (issueKey: string, since: number) => Promise<boolean>;
	registry: Pick<SpaceRegistryDao, 'add'>;
}

async function writeOutput(
	stream: NodeJS.WritableStream,
	text: string,
): Promise<void> {
	return new Promise((resolve, reject) => {
		stream.write(text, error => {
			if (error) reject(error);
			else resolve();
		});
	});
}

export type ConfirmNewIssueDeps = {
	isTTY: boolean;
	confirm: (question: string) => Promise<boolean>;
	printError: (message: string) => void;
};

export type ConfirmNewIssueOutcome = 'proceed' | 'cancelled' | 'rejected';

export async function confirmNewIssue(
	prompt: string,
	yes: boolean,
	deps: ConfirmNewIssueDeps,
): Promise<ConfirmNewIssueOutcome> {
	if (yes) return 'proceed';
	if (!deps.isTTY) {
		deps.printError(
			`"${prompt}" is not a known command or issue key, so opening it would file a new issue.\nPass --yes to file a new issue non-interactively, or run pappardelle --help for commands.`,
		);
		return 'rejected';
	}

	const ok = await deps.confirm(
		`Create a new issue "${prompt}" and open a space? [y/N] `,
	);
	return ok ? 'proceed' : 'cancelled';
}

export function defaultConfirmNewIssueDeps(): ConfirmNewIssueDeps {
	return {
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		confirm,
		printError(message) {
			console.error(message);
		},
	};
}

export async function runOpenSpaceCommand(
	options: OpenSpaceCommandOptions,
): Promise<number> {
	const since = Date.now();
	let stdout = '';
	// idow's marker is read below, not shown to whoever reads its output.
	let partialLine = '';
	let code: number | null;
	let signal: NodeJS.Signals | null;
	let child: ChildProcess | undefined;
	let exited: ReturnType<typeof once> | undefined;
	let terminationSignal: NodeJS.Signals | undefined;
	const stopChild = (signal: NodeJS.Signals = 'SIGTERM') => {
		if (!child?.pid) return;
		try {
			process.kill(-child.pid, signal);
		} catch {
			child.kill(signal);
		}
	};
	const handleOutputError = () => stopChild();
	const handleTermination = (signal: NodeJS.Signals) => {
		terminationSignal = signal;
		stopChild(signal);
	};
	process.stdout.on('error', handleOutputError);
	process.on('SIGINT', handleTermination);
	process.on('SIGTERM', handleTermination);
	process.on('SIGHUP', handleTermination);
	try {
		child = spawn(
			options.command,
			[
				...(options.resume ? ['--resume'] : []),
				...buildNewSessionArgs(options.prompt, {
					profileName: options.profileName,
					agentProfileName: options.agentProfileName,
					inputIsIssueKey: options.issueKey !== null,
				}),
			],
			{
				cwd: options.cwd,
				env: options.env,
				// Setup commands must stop with idow when forwarding its output fails.
				detached: true,
				stdio: ['inherit', 'pipe', 'inherit'],
			},
		);
		exited = once(child, 'exit');
		const [exit] = await Promise.all([
			exited,
			pipeline(
				child.stdout!.setEncoding('utf8'),
				new Writable({
					decodeStrings: false,
					write(chunk: string, _encoding, callback) {
						stdout += chunk;
						const lines = (partialLine + chunk).split('\n');
						partialLine = lines.pop()!;
						process.stdout.write(
							lines
								.filter(line => line !== IDOW_SKIPPED_AGENT_OVERRIDE)
								.map(line => `${line}\n`)
								.join(''),
							callback,
						);
					},
					final(callback) {
						process.stdout.write(
							partialLine === IDOW_SKIPPED_AGENT_OVERRIDE ? '' : partialLine,
							callback,
						);
					},
				}),
			),
		]);
		[code, signal] = exit as [number | null, NodeJS.Signals | null];
		// The startup banner may still be buffered even when idow produced no output.
		await writeOutput(process.stdout, '');
	} catch (error) {
		stopChild();
		// Bun may close the stdout pipe before emitting a failed spawn's error.
		// Prefer that actionable error over the secondary 'Premature close'.
		let failure = error;
		try {
			await exited;
		} catch (spawnError) {
			failure = spawnError;
		}

		await writeOutput(
			process.stderr,
			`Failed to run idow: ${failure instanceof Error ? failure.message : String(failure)}\n`,
		);
		if (!process.stdout.errored)
			await writeOutput(process.stdout, '').catch(() => {});
		return 1;
	} finally {
		process.stdout.off('error', handleOutputError);
		process.off('SIGINT', handleTermination);
		process.off('SIGTERM', handleTermination);
		process.off('SIGHUP', handleTermination);
		if (terminationSignal) process.kill(process.pid, terminationSignal);
	}

	if (code !== 0) {
		if (signal)
			await writeOutput(process.stderr, `idow terminated by ${signal}\n`);
		return code ?? 1;
	}

	const issueKey = options.issueKey ?? extractIssueKeyFromIdowOutput(stdout);
	if (!issueKey) {
		await writeOutput(
			process.stderr,
			'Workspace setup completed, but could not register the space: no issue key found in idow output\n',
		);
		return 1;
	}

	try {
		await options.registry.add(issueKey);
	} catch (error) {
		await writeOutput(
			process.stderr,
			`Workspace setup completed, but could not register ${issueKey}: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}

	if (options.agentProfileName && idowSkippedAgentOverride(stdout)) {
		await writeOutput(
			process.stderr,
			`${issueKey}: agent already running, ${options.agentProfileName} not applied\n`,
		);
	}

	if (options.waitForAgent && !(await options.waitForAgent(issueKey, since))) {
		await writeOutput(
			process.stderr,
			`${issueKey} is open, but its agent was not confirmed to start\n`,
		);
		return 3;
	}

	return 0;
}

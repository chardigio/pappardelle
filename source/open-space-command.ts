import {confirm} from './confirm.ts';
import {
	buildNewSessionArgs,
	extractIssueKeyFromIdowOutput,
	idowSkippedAgentOverride,
	IDOW_SKIPPED_AGENT_OVERRIDE,
} from './session-routing.ts';
import type {HighlightDao} from './highlight.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import {ProcessError, startProcess, textChunks} from './subprocess.ts';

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
	/** Asks a running TUI to select the space once it lists it. */
	select?: Pick<HighlightDao, 'request'>;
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
	let signal: NodeJS.Signals | number | null;
	let child: Bun.Subprocess<'inherit', 'pipe', 'inherit'> | undefined;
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
		const args = [
			...(options.resume ? ['--resume'] : []),
			...buildNewSessionArgs(options.prompt, {
				profileName: options.profileName,
				agentProfileName: options.agentProfileName,
				inputIsIssueKey: options.issueKey !== null,
			}),
		];
		const started = startProcess(options.command, args, {
			cwd: options.cwd,
			env: options.env,
			// Setup commands must stop with idow when forwarding its output fails.
			detached: true,
			stdin: 'inherit',
			stdout: 'pipe',
			stderr: 'inherit',
		});
		if (started.kind !== 'started')
			throw new ProcessError(options.command, args, started);
		child = started.process;
		const idow = child;
		// Each write is awaited, so a reader slower than idow slows idow down
		// instead of filling this process's memory.
		const forward = async () => {
			for await (const chunk of textChunks(idow.stdout)) {
				stdout += chunk;
				const lines = (partialLine + chunk).split('\n');
				partialLine = lines.pop()!;
				await writeOutput(
					process.stdout,
					lines
						.filter(line => line !== IDOW_SKIPPED_AGENT_OVERRIDE)
						.map(line => `${line}\n`)
						.join(''),
				);
			}

			await writeOutput(
				process.stdout,
				partialLine === IDOW_SKIPPED_AGENT_OVERRIDE ? '' : partialLine,
			);
		};

		await Promise.all([idow.exited, forward()]);
		code = idow.exitCode;
		signal = idow.signalCode;
	} catch (error) {
		stopChild();
		await child?.exited;
		await writeOutput(
			process.stderr,
			`Failed to run idow: ${error instanceof Error ? error.message : String(error)}\n`,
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

	if (options.select) {
		try {
			await options.select.request({issueKey, focus: false, untilListed: true});
		} catch (error) {
			await writeOutput(
				process.stderr,
				`${issueKey} is open, but the TUI could not be asked to select it: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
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

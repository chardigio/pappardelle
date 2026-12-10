// Utility for running pre_workspace_deinit commands before workspace deletion.

import {pathExists} from './path-exists.ts';
import {runProcess, succeeded} from './subprocess.ts';
import type {CommandConfig, TemplateVars} from './config.ts';
import {expandTemplate} from './config.ts';

export interface DeinitResult {
	success: boolean;
	failedCommand?: string;
}

export interface DeinitContext {
	issueKey?: string;
	repoRoot?: string;
	mainRepoRoot?: string;
	repoName?: string;
}

async function passes(command: string, cwd: string): Promise<boolean> {
	return succeeded(
		// The hook's output must not reach the TUI, nor a process it leaves
		// behind hold the close up.
		await runProcess('bash', ['-c', command], {
			cwd,
			timeoutMs: 30_000,
			output: 'ignore',
		}),
	);
}

/**
 * Run pre_workspace_deinit commands sequentially.
 * Returns {success: true} if all commands pass (or are skipped via continue_on_error).
 * Returns {success: false, failedCommand} on first hard failure.
 */
export async function runPreWorkspaceDeinit(
	commands: CommandConfig[],
	worktreePath: string,
	context?: DeinitContext,
): Promise<DeinitResult> {
	if (commands.length === 0) {
		return {success: true};
	}

	for (const cmd of commands) {
		const expandedRun = expandVars(cmd.run, worktreePath, context);

		const cwd = (await pathExists(worktreePath)) ? worktreePath : process.cwd();
		if (!(await passes(expandedRun, cwd))) {
			if (cmd.continue_on_error) {
				continue;
			}
			return {success: false, failedCommand: cmd.name};
		}
	}

	return {success: true};
}

/**
 * Expand template variables in a command string.
 * Reuses expandTemplate from config.ts for consistent variable expansion
 * (including env-var fallback for unknown ${...} references).
 */
function expandVars(
	template: string,
	worktreePath: string,
	context?: DeinitContext,
): string {
	const vars: TemplateVars = {
		ISSUE_KEY: context?.issueKey ?? '',
		WORKTREE_PATH: worktreePath,
		REPO_ROOT: context?.repoRoot ?? '',
		// Falls back to REPO_ROOT: the two coincide outside a linked worktree,
		// which is where deinit runs from in every case but a nested one.
		MAIN_REPO_ROOT: context?.mainRepoRoot ?? context?.repoRoot ?? '',
		REPO_NAME: context?.repoName ?? '',
	};
	if (context?.issueKey) {
		vars['ISSUE_NUMBER'] = context.issueKey.replace(/^[A-Z]+-/, '');
	}
	return expandTemplate(template, vars);
}

// Attach partners under any backend. An attach partner's agent runs in a tmux
// session on its own server, which Pappardelle never starts or ends. What the
// backend runs for the partner is only a viewer: a tmux client in a pane or a
// block. So reading the agent and typing into it go to the agent's own
// session, whatever the backend, and starting and ending go to the backend,
// where they start and end only the viewer.

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {named} from './agent-keys.ts';
import type {
	AgentFacts,
	AgentFactsLookup,
	Capture,
	SpaceRef,
	TerminalRuntime,
} from './backend-port.ts';
import {readConfig} from './config.ts';
import {
	attachServerArgs,
	attachTmuxBinary,
	attachedPartnerSessions,
	type PartnerAgentAttach,
} from './partner-agents.ts';
import {
	failureOnTarget,
	pasteIntoPane,
	pressInPane,
	type SendTmuxRunner,
} from './tmux-send.ts';
import {exactSessionTarget, tmuxFailure} from './tmux.ts';

/** The attach partners: the one behind a space key, and every key that has one. */
export type AttachLookup = {
	get(key: string): PartnerAgentAttach | undefined;
	keys(): string[];
};

/** Runs tmux on an attach partner's own server. */
export type AttachTmux = (attach: PartnerAgentAttach) => SendTmuxRunner;

/**
 * The server's own tmux binary when the config names one and it is there,
 * else the `tmux` on PATH: a client from another tmux build may not talk to
 * the server.
 */
export function attachTmuxCommand(attach: PartnerAgentAttach): string {
	const binary = attachTmuxBinary(attach);
	if (!binary) return 'tmux';
	try {
		fs.accessSync(binary, fs.constants.X_OK);
		return binary;
	} catch {
		return 'tmux';
	}
}

export const spawnAttachTmux: AttachTmux = attach => async (args, input) =>
	new Promise(resolve => {
		let stdout = '';
		let stderr = '';
		const child = spawn(
			attachTmuxCommand(attach),
			[...attachServerArgs(attach), ...args],
			{stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000},
		);
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('error', error => {
			resolve({error, status: null, stdout, stderr});
		});
		child.on('close', status => {
			resolve({status, stdout, stderr});
		});
		// tmux exiting early (a bad target) closes stdin under a large paste.
		child.stdin.on('error', () => {});
		child.stdin.end(input);
	});

const CONFIG_TTL_MS = 1000;

/**
 * The attach partners of the config on disk. A send reads the agent's screen
 * every 50 ms, so the config is read at most once a second.
 */
export function configuredAttachPartners(now = Date.now): AttachLookup {
	let read: {at: number; sessions: Map<string, PartnerAgentAttach>} | undefined;
	const sessions = () => {
		if (!read || now() - read.at > CONFIG_TTL_MS) {
			let load;
			try {
				load = readConfig();
			} catch {
				load = undefined;
			}

			read = {
				at: now(),
				sessions: attachedPartnerSessions(
					load?.kind === 'valid' ? load.config : null,
				),
			};
		}

		return read.sessions;
	};

	return {
		get: key => sessions().get(key),
		keys: () => [...sessions().keys()],
	};
}

const FACTS_FORMAT = [
	'#{pane_dead}',
	'#{pane_pid}',
	'#{session_created}',
	'#{pane_current_command}',
	'#{pane_current_path}',
].join('\t');

/**
 * Routes reads and typing for attach partners to their own tmux sessions.
 * Every other space, and every start and end, goes to `runtime` unchanged.
 */
export function withAttachPartners(
	runtime: TerminalRuntime,
	attached: AttachLookup,
	tmux: AttachTmux = spawnAttachTmux,
): TerminalRuntime {
	const session = (space: SpaceRef) => {
		const attach = attached.get(space.key);
		return attach
			? {run: tmux(attach), target: exactSessionTarget(attach.session)}
			: undefined;
	};

	const facts = async (
		run: SendTmuxRunner,
		target: string,
	): Promise<AgentFactsLookup> => {
		const read = await run([
			'display-message',
			'-p',
			'-t',
			target,
			FACTS_FORMAT,
		]);
		if (read.error || read.status !== 0) {
			const failure = failureOnTarget(read);
			return failure.kind === 'no-session'
				? failure
				: {kind: 'unavailable', reason: failure.reason};
		}

		const [dead, pid, created, command, ...cwd] = read.stdout
			.replace(/\n$/, '')
			.split('\t');
		const agent: AgentFacts = {
			// The agent reports through its hook; nothing collects its OSC reports.
			reported: null,
			cwd: cwd.join('\t') || null,
			currentCommand: command || null,
			exited: dead === '1',
			startedAtMs: Number(created) > 0 ? Number(created) * 1000 : null,
			pid: Number(pid) > 0 ? Number(pid) : null,
		};
		return {kind: 'agent', facts: agent};
	};

	const {textEntry} = runtime;
	return {
		...runtime,

		async capture(space, lines): Promise<Capture> {
			const partner = session(space);
			if (!partner) return runtime.capture(space, lines);
			// Never resized to be read, as a space's own window is: the session
			// has clients of its own.
			const read = await partner.run([
				'capture-pane',
				'-p',
				'-e',
				'-J',
				'-S',
				`-${lines}`,
				'-t',
				partner.target,
			]);
			if (read.error || read.status !== 0) {
				const failure = failureOnTarget(read);
				return failure.kind === 'no-session'
					? failure
					: {kind: 'unavailable', reason: tmuxFailure(read)};
			}

			return {kind: 'screen', text: read.stdout, styled: true};
		},

		async agentFacts(space) {
			const partner = session(space);
			return partner
				? facts(partner.run, partner.target)
				: runtime.agentFacts(space);
		},

		async agents(repo) {
			const listing = await runtime.agents(repo);
			if (listing.kind !== 'agents') return listing;
			// What the backend lists under a partner's key is its viewer. The
			// agent is listed while its own session is up, shown or not.
			const merged = new Map(
				[...listing.facts].filter(([key]) => !attached.get(key)),
			);
			await Promise.all(
				attached.keys().map(async key => {
					const partner = session({repo, key});
					if (!partner) return;
					const lookup = await facts(partner.run, partner.target);
					if (lookup.kind === 'agent') merged.set(key, lookup.facts);
				}),
			);
			return {kind: 'agents', facts: merged};
		},

		textEntry:
			textEntry.mode === 'paste'
				? {
						mode: 'paste',
						async paste(space, text) {
							const partner = session(space);
							return partner
								? pasteIntoPane(partner.run, partner.target, text)
								: textEntry.paste(space, text);
						},
					}
				: textEntry,

		async submitText(space, text) {
			const partner = session(space);
			if (!partner) return runtime.submitText(space, text);
			const pasted = await pasteIntoPane(partner.run, partner.target, text);
			if (pasted.kind !== 'pasted') return pasted;
			return pressInPane(partner.run, partner.target, [named('Enter')]);
		},

		async press(space, keys) {
			const partner = session(space);
			return partner
				? pressInPane(partner.run, partner.target, keys)
				: runtime.press(space, keys);
		},
	};
}

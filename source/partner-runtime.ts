// Attach partners under any backend. An attach partner's agent runs in a tmux
// session on its own server, which Pappardelle never starts or ends. What the
// backend runs for the partner is only a viewer: a tmux client in a pane or a
// block. So reading the agent and typing into it go to the agent's own
// session, whatever the backend, and starting and ending go to the backend,
// where they start and end only the viewer.

import {constants} from 'node:fs';
import {access} from 'node:fs/promises';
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
import {runProcess} from './subprocess.ts';
import {tmuxArgv} from './tmux-argv.ts';
import {tmuxFailure, tmuxResult} from './tmux-result.ts';
import {failureOnTarget, pasteIntoPane, pressInPane} from './tmux-send.ts';
import {
	exactSessionTarget,
	TMUX_SERVER_CWD,
	type SendTmuxRunner,
} from './tmux.ts';

/** Every attach partner, by space key. */
export type AttachLookup = () => Promise<
	ReadonlyMap<string, PartnerAgentAttach>
>;

/** Runs tmux on an attach partner's own server. */
export type AttachTmux = (attach: PartnerAgentAttach) => SendTmuxRunner;

/**
 * The server's own tmux binary when the config names one and it can run,
 * else the `tmux` on PATH: a client from another tmux build may not talk to
 * the server.
 */
export async function attachTmuxCommand(
	attach: PartnerAgentAttach,
): Promise<string> {
	const binary = attachTmuxBinary(attach);
	if (!binary) return 'tmux';
	try {
		await access(binary, constants.X_OK);
		return binary;
	} catch {
		return 'tmux';
	}
}

export const spawnAttachTmux: AttachTmux = attach => async (args, input) =>
	tmuxResult(
		await runProcess(
			await attachTmuxCommand(attach),
			tmuxArgv([...attachServerArgs(attach), ...args]),
			{cwd: TMUX_SERVER_CWD, input, timeoutMs: 5000},
		),
	);

const CONFIG_TTL_MS = 1000;

/**
 * The attach partners of the config on disk. A send reads the agent's screen
 * every 50 ms, so the config is read at most once a second.
 */
export function configuredAttachPartners(now = Date.now): AttachLookup {
	let read: {at: number; sessions: ReturnType<AttachLookup>} | undefined;
	const load = async () => {
		const config = await readConfig().catch(() => undefined);
		return attachedPartnerSessions(
			config?.kind === 'valid' ? config.config : null,
		);
	};

	return async () => {
		if (!read || now() - read.at > CONFIG_TTL_MS)
			read = {at: now(), sessions: load()};
		return read.sessions;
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
	const sessionOf = (attach: PartnerAgentAttach) => ({
		run: tmux(attach),
		target: exactSessionTarget(attach.session),
	});
	const session = async (space: SpaceRef) => {
		const partners = await attached();
		const attach = partners.get(space.key);
		return attach && sessionOf(attach);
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
		if (read.status !== 0) {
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
			const partner = await session(space);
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
			if (read.status !== 0) {
				const failure = failureOnTarget(read);
				return failure.kind === 'no-session'
					? failure
					: {kind: 'unavailable', reason: tmuxFailure(read)};
			}

			return {kind: 'screen', text: read.stdout, styled: true};
		},

		async agentFacts(space) {
			const partner = await session(space);
			return partner
				? facts(partner.run, partner.target)
				: runtime.agentFacts(space);
		},

		async agents(repo) {
			const listing = await runtime.agents(repo);
			if (listing.kind !== 'agents') return listing;
			// What the backend lists under a partner's key is its viewer. The
			// agent is listed while its own session is up, shown or not.
			const partners = await attached();
			const merged = new Map(
				[...listing.facts].filter(([key]) => !partners.has(key)),
			);
			await Promise.all(
				[...partners].map(async ([key, attach]) => {
					const partner = sessionOf(attach);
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
							const partner = await session(space);
							return partner
								? pasteIntoPane(partner.run, partner.target, text)
								: textEntry.paste(space, text);
						},
					}
				: textEntry,

		async submitText(space, text) {
			const partner = await session(space);
			if (!partner) return runtime.submitText(space, text);
			const pasted = await pasteIntoPane(partner.run, partner.target, text);
			if (pasted.kind !== 'pasted') return pasted;
			return pressInPane(partner.run, partner.target, [named('Enter')]);
		},

		async press(space, keys) {
			const partner = await session(space);
			return partner
				? pressInPane(partner.run, partner.target, keys)
				: runtime.press(space, keys);
		},
	};
}

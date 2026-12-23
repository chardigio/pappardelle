// Program status as the status daemon holds it: in memory only. Each pane's
// monitor sends its snapshots to the daemon, and readers answer from this
// process's copy. A pane's lease is a file, and is its permission to publish:
// closing a space deletes it.

import {Buffer} from 'node:buffer';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {createLogger} from './logger.ts';
import {
	type LocatedStatusPane,
	checkedProgramSnapshot,
	listStatusPanes,
	markerPid,
	parseStatusPane,
	programStatusDir,
	programStatusLeased,
	programStatusPath,
	removeProgramStatusLeases,
	runStatusTmux,
	shellQuoteStatus,
	STATUS_MONITOR_OPTION,
	STATUS_PANE_FORMAT,
	STATUS_PANE_OPTION,
	statusMarker,
	statusTmuxArgs,
	type ProgramStatusDao,
	type SnapshotPublisher,
	type StatusPane,
	type StatusTmuxRunner,
	type ProgramStatusSnapshot,
} from './program-status-monitor.ts';
import {resumeWatchArgv} from './resume-monitor.ts';
import {readTmux} from './tmux-result.ts';
import {internalEntryCommand} from './runtime.ts';
import {firstChange, StatusClient} from './status-client.ts';
import {backgroundTimers, type StatusTimers} from './status-protocol.ts';
import {tmuxFormatLiteral} from './tmux-format.ts';

const log = createLogger('program-status');

export class DaemonProgramStatusDao implements ProgramStatusDao {
	constructor(
		readonly repo: string,
		/** Where the panes' leases are. */
		readonly dir: string,
		readonly socketPath: string,
		private readonly client: StatusClient,
		/** The state database the agent panes' resume records are in. */
		private readonly dbPath: string,
	) {}

	async attach(
		key: string,
		session: string,
		socket: string,
		run?: StatusTmuxRunner,
		monitorTokenFile?: string,
	): Promise<StatusPane | null> {
		const panes = await listStatusPanes(socket, run);
		return this.monitor(
			key,
			session,
			panes.get(session),
			socket,
			run,
			monitorTokenFile,
		);
	}

	async monitor(
		key: string,
		session: string,
		located: LocatedStatusPane | undefined,
		socket: string,
		run: StatusTmuxRunner = runStatusTmux,
		monitorTokenFile?: string,
	): Promise<StatusPane | null> {
		const {repo, dir} = this;
		// The token is read by the monitor this attach starts. Without one, no
		// one would delete the file.
		let started = false;
		try {
			if (!located?.pane) return null;
			const target = `=${session}:`;
			const {pinned} = located;
			let {pane} = located;
			const pin = pinned
				? []
				: ['set-option', '-t', target, STATUS_PANE_OPTION, pane.id];
			if (pin.length > 0 && (pane.dead || pane.piped))
				await readTmux(run, statusTmuxArgs(pin, socket));
			if (pane.dead) return pane;
			// respawn-pane leaves the pipe to the monitor of the program it ended,
			// which closes only once the new one prints something.
			const monitored = markerPid(pane.marker);
			const respawned =
				pane.piped && monitored !== undefined && monitored !== pane.pid;
			if (pane.piped && !respawned) {
				if (monitored === undefined)
					log.debug(
						`Status monitoring skipped for ${session}: pane already has a pipe`,
					);
				return pane;
			}
			// `!:` needs tmux 3.6, so the unpiped check is spelled with `==:`.
			const attachCondition = respawned
				? `#{==:#{${STATUS_MONITOR_OPTION}},${pane.marker}}`
				: '#{==:#{pane_pipe},0}';
			const marker = statusMarker(pane.pid);
			pane = parseStatusPane(
				`${pane.id}\t${pane.pid}\t0\t0\t${marker}`,
				socket,
			)!;
			await mkdir(dir, {recursive: true});
			const lease = `${programStatusPath(dir, key, pane.generation)}.lease`;
			await writeFile(lease, '');
			const command = [
				...internalEntryCommand(
					'--internal-status-monitor',
					'program-status-monitor-cli',
				),
				'watch',
				repo,
				key,
				Buffer.from(JSON.stringify(pane)).toString('base64'),
				dir,
				process.env['PAPPARDELLE_PROGRAM_STATUS_TRACE_DIR'] ?? '',
				// pipe-pane starts the monitor with the tmux server's environment,
				// which may name another socket than this process uses.
				this.socketPath,
				// Attached again without a launch, it still looks after the
				// pane's records, dropping them as their owners exit.
				...resumeWatchArgv({
					repo,
					key,
					pane: {kind: 'agent'},
					panePid: Number(pane.pid),
					tmuxPaneId: pane.id,
					tmuxSocket: socket,
					monitorTokenFile,
					dbPath: this.dbPath,
				}),
			]
				.map(value => shellQuoteStatus(value))
				.join(' ');
			const commands = [
				...(pin.length > 0 ? [pin] : []),
				['set-option', '-p', '-t', pane.id, STATUS_MONITOR_OPTION, marker],
				[
					'pipe-pane',
					respawned ? '-O' : '-Oo',
					'-t',
					pane.id,
					tmuxFormatLiteral(command.replaceAll('%', '%%')),
				],
			]
				.map(args => args.map(value => shellQuoteStatus(value)).join(' '))
				.join(' ; ');
			// The tmux command queue keeps the pin, marker and pipe owned by the
			// same attachment, and the read that follows sees what it left. tmux
			// resolves a closed pane's id without error, so the condition checks
			// the pane still exists before pinning the session to it.
			const attached = parseStatusPane(
				await readTmux(
					run,
					statusTmuxArgs(
						[
							'if-shell',
							'-F',
							'-t',
							pane.id,
							`#{&&:#{pane_id},${attachCondition}}`,
							commands,
							';',
							'display-message',
							'-p',
							'-t',
							pane.id,
							STATUS_PANE_FORMAT,
						],
						socket,
					),
				),
				socket,
			);
			started = attached?.generation === pane.generation;
			if (started) {
				// A session has one status pane, so earlier generations' leases
				// belong to panes that no longer exist.
				await this.remove(key, pane.generation);
			} else {
				await rm(lease, {force: true});
			}

			return attached;
		} catch (error) {
			log.debug(`Cannot monitor ${session}: ${String(error)}`);
			return null;
		} finally {
			if (!started && monitorTokenFile)
				await rm(monitorTokenFile, {force: true});
		}
	}

	async monitored(key: string, generation: string): Promise<boolean> {
		return programStatusLeased(this.dir, key, generation);
	}

	async read(
		key: string,
		pane: StatusPane,
	): Promise<ProgramStatusSnapshot | null> {
		await this.client.ready();
		const held = this.client.snapshot(key, pane.generation);
		// The check rewrites the status of a snapshot whose pane has died, and
		// the copy this process holds is checked again on the next read.
		return held
			? checkedProgramSnapshot(structuredClone(held), this.repo, key, pane)
			: null;
	}

	/**
	 * This process's own copy drops the snapshots when the daemon tells its
	 * subscribers, a moment after this resolves.
	 */
	async remove(key: string, keepGeneration?: string): Promise<void> {
		const generations = await removeProgramStatusLeases(
			this.dir,
			key,
			keepGeneration,
		);
		await this.client.send({
			type: 'forget',
			repo: this.repo,
			key,
			...(keepGeneration === undefined ? {} : {keep: keepGeneration}),
			generations,
		});
	}

	watch(listener: (key: string) => void): () => void {
		return this.client.onChange(change => {
			if (change.kind === 'snapshot') listener(change.key);
		});
	}

	async waitForChange(ms: number): Promise<void> {
		return firstChange(listener => this.watch(listener), ms);
	}
}

export function createProgramStatusDao(options: {
	repo: string;
	stateDir: string;
	socketPath: string;
	statusClient: StatusClient;
	dbPath: string;
}): ProgramStatusDao {
	return new DaemonProgramStatusDao(
		options.repo,
		programStatusDir(options.repo, options.stateDir),
		options.socketPath,
		options.statusClient,
		options.dbPath,
	);
}

/**
 * How long a monitor whose pane has died waits for its last snapshot to be
 * written. A daemon that has stopped reading never takes it, and the monitor
 * of a pane that is gone must not stay for that.
 */
export const LAST_SEND_WAIT_MS = 2000;

type PublisherClient = Pick<StatusClient, 'send' | 'onConnect' | 'close'>;

export type DaemonPublisherOptions = {
	/** Where the pane's lease is. */
	dir: string;
	socketPath: string;
	timers?: StatusTimers;
	connect?: (socketPath: string) => PublisherClient;
};

/** Where a monitor's snapshots go: to the status daemon. */
export function daemonPublisher(
	options: DaemonPublisherOptions,
): SnapshotPublisher {
	const {dir, socketPath} = options;
	const timers = options.timers ?? backgroundTimers;
	const connect =
		options.connect ??
		((daemonSocket: string) => new StatusClient(daemonSocket, {start: true}));
	let latest: ProgramStatusSnapshot | undefined;
	let lastSend: Promise<void> = Promise.resolve();
	let unsettledSends = 0;
	// A send queued behind the one in flight, which sends whatever is latest
	// when its turn comes.
	let queued = false;

	// Generations whose drop the daemon has taken, or is being sent.
	const dropped = new Set<string>();

	// A space's close can come between a lease check and the send after it,
	// and its forget then reach the daemon before the snapshot does.
	const drop = async (to: PublisherClient, snapshot: ProgramStatusSnapshot) => {
		const {repo, key, pane} = snapshot;
		if (dropped.has(pane.generation)) return;
		dropped.add(pane.generation);
		const result = await to.send({
			type: 'drop',
			repo,
			key,
			generation: pane.generation,
		});
		if (result !== 'sent') dropped.delete(pane.generation);
	};

	const sendLatest = async (to: PublisherClient) => {
		const snapshot = latest;
		if (!snapshot) return;
		const {key, pane} = snapshot;
		if (!(await programStatusLeased(dir, key, pane.generation))) {
			await drop(to, snapshot);
			return;
		}

		const result = await to.send({type: 'snapshot', snapshot});
		if (result !== 'sent') return;
		if (!(await programStatusLeased(dir, key, pane.generation)))
			await drop(to, snapshot);
	};

	// One send at a time, so the lease checks can't let an older snapshot
	// reach the daemon after a newer one.
	const send = (to: PublisherClient) => {
		if (!latest || queued) return;
		queued = true;
		unsettledSends++;
		lastSend = lastSend.then(async () => {
			queued = false;
			try {
				await sendLatest(to);
			} finally {
				unsettledSends--;
			}
		});
	};

	const client = connect(socketPath);
	// A daemon that has just started holds nothing, and nothing was kept for it
	// while it could not be reached. A send that was waiting for this
	// connection is written to it, and is the latest.
	client.onConnect(() => {
		if (unsettledSends === 0) send(client);
	});

	return {
		publish(snapshot) {
			latest = snapshot;
			send(client);
		},
		async close() {
			await new Promise<void>(resolve => {
				const cancel = timers.after(LAST_SEND_WAIT_MS, resolve);
				void lastSend.then(() => {
					cancel();
					resolve();
				});
			});
			client.close();
		},
	};
}

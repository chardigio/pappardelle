import {createLogger} from './logger.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import {isSimctlUnavailableError} from './simctl-check.ts';
import {
	ProcessError,
	runProcess,
	stdoutOf,
	succeeded,
	type ProcessOutcome,
} from './subprocess.ts';

const log = createLogger('qa-simulator');
type SimctlRunner = (
	args: string[],
	timeout: number,
) => Promise<ProcessOutcome>;
const runSimctl: SimctlRunner = async (args, timeout) =>
	runProcess('xcrun', ['simctl', ...args], {timeoutMs: timeout});

export class QaSimulatorCleanup {
	private readonly pending = new Map<string, (success: boolean) => void>();
	private readonly jobs = new Map<string, Promise<boolean>>();
	private running = false;
	private unavailableUntil = 0;

	constructor(
		private readonly run: SimctlRunner = runSimctl,
		private readonly shouldDelete?: (key: string) => boolean,
		private readonly now: () => number = Date.now,
	) {}

	async delete(issueKey: string): Promise<boolean> {
		const existing = this.jobs.get(issueKey);
		if (existing) return existing;
		const job = new Promise<boolean>(resolve => {
			this.pending.set(issueKey, resolve);
		});
		this.jobs.set(issueKey, job);
		this.schedule();
		return job;
	}

	private schedule(): void {
		if (this.running || this.pending.size === 0) return;
		this.running = true;
		setImmediate(() => {
			void this.flush();
		});
	}

	private async flush(): Promise<void> {
		const batch = new Map(this.pending);
		this.pending.clear();
		try {
			const devices = await this.listDevices();
			for (const [key, resolve] of batch) {
				const device = devices.find(item => item.name === `QA-${key}`);
				let success = true;
				if (device && this.shouldDelete?.(key) !== false) {
					const args = ['delete', device.udid];
					const outcome = await this.run(args, 30_000);
					if (succeeded(outcome)) {
						log.info(`Deleted QA simulator: ${device.name} (${device.udid})`);
					} else {
						log.error(
							`Failed to delete simulator for ${key}`,
							new ProcessError('xcrun', ['simctl', ...args], outcome),
						);
						success = false;
					}
				}
				this.jobs.delete(key);
				resolve(success);
			}
		} catch (err) {
			log.error(
				'Failed to list simulators',
				err instanceof Error ? err : undefined,
			);
			for (const [key, resolve] of batch) {
				this.jobs.delete(key);
				resolve(false);
			}
		} finally {
			this.running = false;
			this.schedule();
		}
	}

	private async listDevices(): Promise<Array<{name: string; udid: string}>> {
		if (this.now() < this.unavailableUntil) return [];
		const args = ['list', 'devices', '-j'];
		const outcome = await this.run(args, 10_000);
		if (
			outcome.kind === 'not-found' ||
			(outcome.kind === 'exited' && isSimctlUnavailableError(outcome.stderr))
		) {
			// Recheck later so installing/selecting Xcode does not require restarting the UI.
			this.unavailableUntil = this.now() + 60_000;
			return [];
		}

		const data = JSON.parse(
			stdoutOf('xcrun', ['simctl', ...args], outcome),
		) as {
			devices: Record<string, Array<{name: string; udid: string}>>;
		};
		return Object.values(data.devices).flat();
	}
}

/** Deletes a closed space's simulator, unless the space has opened again by then. */
export function qaSimulatorCleanup(
	registry: Pick<SpaceRegistryDao, 'has'>,
): QaSimulatorCleanup {
	return new QaSimulatorCleanup(undefined, key => !registry.has(key));
}

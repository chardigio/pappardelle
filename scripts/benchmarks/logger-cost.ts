// Main-thread cost of logging at the peak volume seen in real logs: a status
// poll plus relayout writes ~250 debug lines of ~120 bytes within a frame.
// Prints one JSON sample. Compare loggers by alternating runs, e.g. against the
// base branch's copy: git show <base>:source/logger.ts > /some/dir/logger.ts
// Usage: bun scripts/benchmarks/logger-cost.ts <path/to/logger.ts>
import {mkdir, mkdtemp, readdir, rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {processFailure, startProcess} from '../../source/subprocess.ts';

const BURSTS = 20;
const LINES_PER_BURST = 250;
const FRAME_MS = 16;

async function measure(loggerPath: string) {
	const {createLogger} = (await import(loggerPath)) as {
		createLogger: (component: string) => {debug: (message: string) => void};
	};
	const log = createLogger('bench');
	const padding = 'x'.repeat(80);

	const delay = monitorEventLoopDelay({resolution: 1});
	delay.enable();
	const burstMs: number[] = [];
	for (let burst = 0; burst < BURSTS; burst++) {
		const start = performance.now();
		for (let line = 0; line < LINES_PER_BURST; line++) {
			log.debug(`burst ${burst} line ${line} ${padding}`);
		}

		burstMs.push(performance.now() - start);
		await Bun.sleep(FRAME_MS);
	}

	delay.disable();
	await Bun.sleep(500);

	const logDir = path.join(homedir(), '.pappardelle', 'logs');
	const files = await readdir(logDir);
	const logs = await Promise.all(
		files.map(async file => Bun.file(path.join(logDir, file)).text()),
	);
	const written = logs
		.join('')
		.split('\n')
		.filter(line => line.includes('[bench]')).length;

	const sorted = [...burstMs].sort((a, b) => a - b);
	const at = (fraction: number) =>
		sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
	console.log(
		JSON.stringify({
			logger: loggerPath,
			linesWritten: written,
			linesExpected: BURSTS * LINES_PER_BURST,
			burstMs: {median: at(0.5), p95: at(0.95), max: sorted.at(-1)},
			eventLoopDelayMs: {
				p99: delay.percentile(99) / 1e6,
				max: delay.max / 1e6,
			},
		}),
	);
}

// Bun reads HOME once at startup, so the logger only lands in a scratch HOME
// when the measurement runs in a child spawned with it. /tmp is often tmpfs,
// which would hide the cost of synchronous disk writes, so stay on ~.
async function measureInScratchHome(loggerPath: string) {
	const cacheDir = path.join(homedir(), '.cache');
	await mkdir(cacheDir, {recursive: true});
	const home = await mkdtemp(path.join(cacheDir, 'pappardelle-logger-bench-'));
	try {
		const child = startProcess(
			process.execPath,
			[import.meta.filename, loggerPath, '--measure'],
			{
				env: {...process.env, HOME: home},
				stdin: 'inherit',
				stdout: 'inherit',
				stderr: 'inherit',
			},
		);
		if (child.kind !== 'started') throw new Error(processFailure(child));
		await child.process.exited;
		process.exitCode = child.process.exitCode ?? 1;
	} finally {
		await rm(home, {recursive: true, force: true});
	}
}

const [loggerPath, mode] = process.argv.slice(2);
if (!loggerPath) throw new Error('Usage: logger-cost.ts <logger module>');
if (mode === '--measure') await measure(loggerPath);
else await measureInScratchHome(path.resolve(loggerPath));

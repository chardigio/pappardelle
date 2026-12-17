// OS user timers that run `pappardelle schedule fire ID`: systemd on Linux and
// launchd on macOS. Both survive the TUI restarting, which is the point: a
// usage limit can be days away.

import {mkdir, rm} from 'node:fs/promises';
import path from 'node:path';
import type {Job, TimerWhen} from './schedule.ts';
import {processFailure, succeeded, type ProcessOutcome} from './subprocess.ts';

export type RunCommand = (
	command: string,
	args: string[],
) => Promise<ProcessOutcome>;

export type TimerContext = {
	repo: string;
	/** The main checkout, where `pappardelle` finds the repo's config. */
	cwd: string;
	/** The executable and arguments that run this build's CLI. */
	launch: string[];
	/** Passed through, since timer services don't start with the shell's. */
	env: Record<string, string>;
	run: RunCommand;
};

export interface TimerBackend {
	create(job: Job, when: TimerWhen): Promise<void>;
	remove(job: Job): Promise<void>;
	/** Whether the job's timer is still loaded; a reboot drops systemd's. */
	exists(job: Job): Promise<boolean>;
}

export class TimerError extends Error {}

function fireArgs(context: TimerContext, job: Job): string[] {
	return [...context.launch, 'schedule', 'fire', job.id];
}

function check(result: ProcessOutcome, what: string): void {
	if (succeeded(result)) return;
	const detail =
		result.kind === 'exited' ? result.stderr.trim() : processFailure(result);
	throw new TimerError(`${what} failed: ${detail}`);
}

function pad(value: number): string {
	return String(value).padStart(2, '0');
}

/** Local time in the form systemd's OnCalendar takes. */
export function onCalendar(at: Date): string {
	return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

function timerId(job: Job): string {
	return job.kind !== 'keep_going' && job.arm > 0
		? `${job.id}-${job.arm}`
		: job.id;
}

export function systemdUnitName(repo: string, job: Job): string {
	return `pappardelle-${repo.replaceAll(/[^\w:.-]/g, '_')}-${timerId(job)}`;
}

export function systemdBackend(context: TimerContext): TimerBackend {
	return {
		async create(job, when) {
			const unit = systemdUnitName(context.repo, job);
			const schedule =
				'at' in when
					? [`--on-calendar=${onCalendar(when.at)}`]
					: [
							`--on-active=${when.everySeconds}s`,
							`--on-unit-active=${when.everySeconds}s`,
						];
			check(
				await context.run('systemd-run', [
					'--user',
					`--unit=${unit}`,
					`--description=Pappardelle wake-up for ${job.key}`,
					// An elapsed one-shot timer otherwise stays loaded and holds its name.
					'--timer-property=RemainAfterElapse=no',
					// systemd otherwise batches timers to the minute.
					'--timer-property=AccuracySec=1s',
					`--working-directory=${context.cwd}`,
					...Object.entries(context.env).map(
						([name, value]) => `--setenv=${name}=${value}`,
					),
					...schedule,
					'--',
					...fireArgs(context, job),
				]),
				'systemd-run',
			);
		},
		async remove(job) {
			const unit = systemdUnitName(context.repo, job);
			// Stopping only the timer: a fired job removes itself from inside the
			// service, which stopping would kill mid-run.
			await context.run('systemctl', ['--user', 'stop', `${unit}.timer`]);
		},
		async exists(job) {
			const unit = systemdUnitName(context.repo, job);
			const active = await context.run('systemctl', [
				'--user',
				'is-active',
				'--quiet',
				`${unit}.timer`,
			]);
			return succeeded(active);
		},
	};
}

export function launchdLabel(repo: string, job: Job): string {
	return `dev.pappardelle.${repo.replaceAll(/[^\w.-]/g, '_')}.${timerId(job)}`;
}

function plistValue(value: unknown, indent: string): string {
	if (typeof value === 'number') return `${indent}<integer>${value}</integer>`;
	if (typeof value === 'string') {
		const escaped = value
			.replaceAll('&', '&amp;')
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;');
		return `${indent}<string>${escaped}</string>`;
	}

	if (Array.isArray(value)) {
		return [
			`${indent}<array>`,
			...value.map(item => plistValue(item, `${indent}\t`)),
			`${indent}</array>`,
		].join('\n');
	}

	const entries = Object.entries(value as Record<string, unknown>);
	return [
		`${indent}<dict>`,
		...entries.flatMap(([name, item]) => [
			`${indent}\t<key>${name}</key>`,
			plistValue(item, `${indent}\t`),
		]),
		`${indent}</dict>`,
	].join('\n');
}

// launchd matches whole minutes, and a minute already under way never
// matches, so a time with seconds goes to the next minute.
function calendarMinute(time: Date) {
	const at = new Date(Math.ceil(time.getTime() / 60_000) * 60_000);
	return {
		Month: at.getMonth() + 1,
		Day: at.getDate(),
		Hour: at.getHours(),
		Minute: at.getMinutes(),
	};
}

export function launchdPlist(
	context: TimerContext,
	job: Job,
	when: TimerWhen,
): string {
	const schedule =
		'at' in when
			? {StartCalendarInterval: calendarMinute(when.at)}
			: {StartInterval: when.everySeconds};
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		plistValue(
			{
				Label: launchdLabel(context.repo, job),
				ProgramArguments: fireArgs(context, job),
				WorkingDirectory: context.cwd,
				EnvironmentVariables: context.env,
				...schedule,
			},
			'',
		),
		'</plist>',
		'',
	].join('\n');
}

export function launchdBackend(
	context: TimerContext & {home: string; uid: number},
): TimerBackend {
	const plistPath = (job: Job) =>
		path.join(
			context.home,
			'Library',
			'LaunchAgents',
			`${launchdLabel(context.repo, job)}.plist`,
		);
	return {
		async create(job, when) {
			const file = plistPath(job);
			await mkdir(path.dirname(file), {recursive: true});
			await Bun.write(file, launchdPlist(context, job, when), {
				createPath: false,
			});
			check(
				await context.run('launchctl', [
					'bootstrap',
					`gui/${context.uid}`,
					file,
				]),
				'launchctl bootstrap',
			);
		},
		async remove(job) {
			await rm(plistPath(job), {force: true});
			// Last, since booting out a job that is running ends its process.
			await context.run('launchctl', [
				'bootout',
				`gui/${context.uid}/${launchdLabel(context.repo, job)}`,
			]);
		},
		async exists(job) {
			const printed = await context.run('launchctl', [
				'print',
				`gui/${context.uid}/${launchdLabel(context.repo, job)}`,
			]);
			return succeeded(printed);
		},
	};
}

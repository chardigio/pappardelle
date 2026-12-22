// First, so nothing this process starts inherits the terminal's OSC 7577 token.
import './resume-token/register.ts';
import {Buffer} from 'node:buffer';
import {
	createProgramStatusDao,
	daemonPublisher,
} from './program-status-daemon.ts';
import {monitorPane, type StatusPane} from './program-status-monitor.ts';
import {
	monitorResumePane,
	parseResumeWatchArgv,
	watchResume,
} from './resume-monitor.ts';
import {DEFAULT_STATE_DIR} from './state-db.ts';
import {readStateSettings} from './state-env.ts';
import {StatusClient} from './status-client.ts';

// This entry runs once per agent launch and stays up for the life of each
// agent pane, and once per companion pane for its resume records.

const settings = readStateSettings(process.env);

async function attach(args: string[]): Promise<number> {
	const [repo, key, session, socket, monitorTokenFile] = args;
	if (!repo || !key || !session) return 1;
	await createProgramStatusDao({
		repo,
		stateDir: DEFAULT_STATE_DIR,
		socketPath: settings.statusSocket,
		statusClient: new StatusClient(settings.statusSocket),
		dbPath: settings.dbPath,
	}).attach(
		key,
		session,
		socket ?? settings.innerSocket,
		undefined,
		monitorTokenFile,
	);
	return 0;
}

async function watch(args: string[]): Promise<number> {
	const [repo, key, pane, dir, traceDir, statusSocket, ...resumeArgs] = args;
	if (!repo || !key || !pane || !dir || !statusSocket) return 1;
	// An agent pane's monitor also keeps its resume records, and records new
	// reports when its launch gave it a token file.
	const resume = parseResumeWatchArgv(repo, key, resumeArgs);
	monitorPane(
		repo,
		key,
		JSON.parse(Buffer.from(pane, 'base64').toString('utf8')) as StatusPane,
		daemonPublisher({dir, socketPath: statusSocket}),
		traceDir || undefined,
		resume && (await watchResume(resume, settings)),
	);
	return 0;
}

// A companion pane's monitor, started by pipe-pane with the pane's own
// session. Its argv is the space, then resumeWatchArgv.
async function resumeWatch(args: string[]): Promise<number> {
	const [repo, key, ...resumeArgs] = args;
	const resume =
		repo && key ? parseResumeWatchArgv(repo, key, resumeArgs) : undefined;
	if (!resume) return 1;
	monitorResumePane(await watchResume(resume, settings), resume.panePid);
	return 0;
}

const [command, ...args] = process.argv.slice(2);
switch (command ?? '') {
	case 'attach': {
		process.exitCode = await attach(args);
		break;
	}
	case 'watch': {
		process.exitCode = await watch(args);
		break;
	}
	case 'resume-watch': {
		process.exitCode = await resumeWatch(args);
		break;
	}
	case 'prepare':
	case 'commit': {
		// start-agent-session.sh's launch of a resumable pane, so the restore
		// logic lives here only.
		const {runLaunchVerb} = await import('./resume-launch-cli.ts');
		process.exitCode = await runLaunchVerb(
			command === 'prepare' ? 'prepare' : 'commit',
			args,
			settings,
		);
		break;
	}
	default: {
		process.exitCode = 1;
	}
}

import type {AgentFacts} from '../../source/backend-port.ts';

/** An agent that runs and reports nothing. */
export const RUNNING_AGENT: AgentFacts = {
	reported: null,
	cwd: null,
	currentCommand: 'claude',
	exited: false,
	startedAtMs: 0,
	pid: null,
};

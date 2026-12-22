// The TUI's side of the automations child: started while the config has
// automations, started again when it ends, and let go when the TUI quits by
// closing its stdin, so it ends its scripts before it exits.

import {createLogger} from './logger.ts';
import {
	parseAutomationEvent,
	type AutomationEvent,
} from './automation-events.ts';
import type {PappardelleConfig} from './config.ts';
import {keepChild, type KeptChild} from './kept-child.ts';
import {listPartnerAgents} from './partner-agents.ts';
import {selfLaunchArgs} from './runtime.ts';

const log = createLogger('automations');

export type AutomationsChild = Pick<KeptChild, 'stop'>;

export function hasAutomations(config: PappardelleConfig | null): boolean {
	return listPartnerAgents(config).some(
		agent => (agent.automations?.length ?? 0) > 0,
	);
}

export function keepAutomationsChild(options: {
	cwd: string;
	onEvent: (event: AutomationEvent) => void;
}): AutomationsChild {
	const raised = new Set<string>();
	return keepChild({
		name: 'Automations',
		command: () => [
			process.execPath,
			...selfLaunchArgs(),
			'tui',
			'automations',
		],
		cwd: options.cwd,
		onLine(line) {
			if (!line.trim()) return;
			const event = parseAutomationEvent(line);
			if (!event) {
				log.warn(`Ignored a line from the automations child: ${line}`);
				return;
			}

			if (event.kind === 'raise') raised.add(event.line);
			if (event.kind === 'dismiss') raised.delete(event.line);
			options.onEvent(event);
		},
		// The next child knows nothing of the lines this one raised.
		onEnd() {
			for (const line of raised) options.onEvent({kind: 'dismiss', line});
			raised.clear();
		},
		// So it ends its scripts before it exits.
		stopBy: 'close-stdin',
	});
}

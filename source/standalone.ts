// First, so nothing this process starts inherits the terminal's OSC 7577 token.
// eslint-disable-next-line import-x/no-unassigned-import
import './resume-token.ts';
// The compiled process can run one of these without initializing the UI.
const internalEntries: Record<string, () => Promise<unknown>> = {
	'--internal-status-monitor': async () =>
		import('./program-status-monitor-cli.ts'),
	'--internal-status-daemon': async () => import('./status-daemon-cli.ts'),
	'--internal-pane-frame': async () => import('./pane-frame-cli.ts'),
	'--internal-graphics-proxy': async () => import('./graphics-proxy-cli.ts'),
	'--internal-status-filter': async () => import('./rex/status-filter-cli.ts'),
	'--internal-state': async () => import('./state-cli.ts'),
	'--internal-runtime': async () => import('./runtime-cli.ts'),
	'--internal-codex-daemon': async () => import('./codex-daemon-cli.ts'),
};
const internalEntry = internalEntries[process.argv[2] ?? ''];
if (internalEntry) {
	process.argv.splice(2, 1);
	await internalEntry();
} else {
	await import('./cli.tsx');
}

// Which terminal backend Pappardelle drives.
//
// There are three programs that can hold Pappardelle's panes, and the code
// supports all three. The choice is made once per process:
//
//   backend: tmux | herdr | herdr-app     in .pappardelle.yml, or
//   PAPPARDELLE_BACKEND                   in the environment (wins, per run).
//
// The default is tmux, so nothing changes for anyone who has not asked.
//
// What each backend owns:
//
//   tmux        sessions (agent/companion) and the pane layout; a pane is a
//               viewer running `tmux attach`, repointed with `switch-client`
//   herdr       the `herdr` CLI's workspaces and panes; a pane is a viewer
//               running `hc attach`
//   herdr-app   the Herdr desktop window; a pane draws a core terminal, and
//               `terminal.show` points it at another one

export type TerminalBackendName = 'tmux' | 'herdr' | 'herdr-app';

/** Every name a config may use for a backend, for the error message. */
export const BACKEND_NAMES: readonly TerminalBackendName[] = [
	'tmux',
	'herdr',
	'herdr-app',
];

export type BackendSelection = {
	name: TerminalBackendName;
};

export function parseBackendName(
	value: string | undefined,
): TerminalBackendName | null {
	return BACKEND_NAMES.find(name => name === value) ?? null;
}

/**
 * Pick the backend. The environment wins so a single run can try one without
 * editing a repo's config; otherwise the config's `backend:` decides;
 * otherwise tmux.
 */
export function selectBackend(
	options: {
		env?: NodeJS.ProcessEnv;
		configured?: string | undefined;
	} = {},
): BackendSelection {
	const env = options.env ?? process.env;
	const fromEnv = parseBackendName(env['PAPPARDELLE_BACKEND']);
	if (fromEnv) return {name: fromEnv};

	const fromConfig = parseBackendName(options.configured);
	if (fromConfig) return {name: fromConfig};

	return {name: 'tmux'};
}

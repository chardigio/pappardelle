// Which terminal backend Pappardelle drives.
//
// The choice is made once per process:
//
//   backend: tmux | herdr | herdr-app     in .pappardelle.yml, or
//   PAPPARDELLE_BACKEND                   in the environment (wins, per run).
//
// The default is tmux, so nothing changes for anyone who has not asked. The
// names are exact, with no aliases; any other value is an error, never a
// fallback to tmux. `backends.ts` turns a name into its adapters.
//
// What runs a space's programs, and what shows them:
//
//   tmux        sessions on the inner server; a viewer pane runs
//               `tmux attach`, repointed with `switch-client`
//   herdr       herdr-core (hc) terminals; the herdr server's panes are
//               viewers running `hc attach`, driven over its socket
//   herdr-app   herdr-core (hc) terminals; a Herdr window pane draws one,
//               and `terminal.show` points it at another

export const BACKEND_NAMES = ['tmux', 'herdr', 'herdr-app'] as const;

export type TerminalBackendName = (typeof BACKEND_NAMES)[number];

/** The backend a process runs, or the value that names none. */
export type BackendChoice =
	| {kind: 'chosen'; name: TerminalBackendName}
	| {kind: 'invalid-env'; value: string}
	| {kind: 'invalid-config'; value: string};

export function parseBackendName(
	value: string | undefined,
): TerminalBackendName | null {
	return BACKEND_NAMES.find(name => name === value) ?? null;
}

/**
 * Pick the backend. The environment wins so a single run can try one without
 * editing a repo's config; otherwise the config's `backend:` decides;
 * otherwise tmux. A value that names no backend is reported rather than
 * skipped, since skipping it would start a layout the user did not ask for.
 * An empty PAPPARDELLE_BACKEND counts as unset, as the scripts read it.
 */
export function selectBackend({
	env,
	configured,
}: {
	env: NodeJS.ProcessEnv;
	configured: string | undefined;
}): BackendChoice {
	const fromEnv = env['PAPPARDELLE_BACKEND'];
	if (fromEnv) {
		const name = parseBackendName(fromEnv);
		return name
			? {kind: 'chosen', name}
			: {kind: 'invalid-env', value: fromEnv};
	}

	if (configured !== undefined) {
		const name = parseBackendName(configured);
		return name
			? {kind: 'chosen', name}
			: {kind: 'invalid-config', value: configured};
	}

	return {kind: 'chosen', name: 'tmux'};
}

/** Why an invalid choice names no backend, for the user. */
export function invalidBackendMessage(
	choice: Exclude<BackendChoice, {kind: 'chosen'}>,
): string {
	const named =
		choice.kind === 'invalid-env'
			? `PAPPARDELLE_BACKEND=${choice.value}`
			: `backend: ${choice.value}`;
	return `${named} is not a backend. Use one of: ${BACKEND_NAMES.join(', ')}`;
}

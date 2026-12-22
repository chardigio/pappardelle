import {providerSettings, type ConfigRepository} from './config-repository.ts';
import {inlineConfigErrors} from './config-errors.ts';
import {loadEnvrcIntoProcessEnv} from './envrc.ts';
import {
	createProviders,
	type Providers,
	type ProviderStores,
} from './providers/index.ts';
import {IssueReads} from './tracker.ts';
import {discoverWorkspaceRepositories} from './providers/workspace-repositories.ts';
import {stateDaosByRepo, type StateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {initTmuxState} from './tmux.ts';
import {createLogger} from './logger.ts';
import type {Checkout} from './space-target.ts';

const log = createLogger('repo-bootstrap');

/**
 * Per-repo process setup shared by the TUI and its popup child. The popup is
 * a fresh Bun process, so anything the TUI set up at startup is missing
 * there until this runs again.
 */
export async function bootstrapRepo(
	config: ConfigRepository,
	checkout: Checkout,
): Promise<{
	daos: StateDaos;
	providers: Providers;
	issues: IssueReads;
}> {
	// Load $REPO_ROOT/.envrc (plain `export KEY=VAL` lines) into process.env so
	// per-repo Linear credentials and similar reach the providers even when
	// pappardelle was launched from a shell or tmux server that didn't have
	// direnv hooked. Mirrors STA-1422's idow-level fix one layer up so the TUI's
	// bulk GraphQL fetch — which reads LINCTL_API_KEY from process.env — uses
	// the right workspace's key instead of falling back to ~/.linctl-auth.json.
	// Existing process.env values win; .envrc only fills gaps.
	await loadEnvrcIntoProcessEnv(checkout.repoRoot);

	// Initialize per-repo state directories so state is kept separate
	// from other repos that may also use pappardelle.
	const {repoName, mainRoot} = checkout;
	await prepareStateDb({mainRoot: () => mainRoot});
	const daos = stateDaosByRepo({mainRoot: () => mainRoot})(repoName);
	initTmuxState(daos, config, checkout);
	const stores: ProviderStores = {
		mainRoot,
		stateColors: daos.stateColors,
		prLinkStamp: daos.prLinkStamp,
		workspaceDiscovery: async (directory, host, spaceKey) =>
			discoverWorkspaceRepositories(
				directory,
				host,
				spaceKey,
				key => daos.spaceState.read(key)?.prLinks ?? [],
			),
	};

	// Built once: a change to issue_tracker or vcs_host needs a restart. The
	// provider settings survive validation errors in unrelated sections (e.g.
	// profiles), so the tracker still works while those are broken.
	let providers: Providers;
	try {
		const settings = providerSettings(config.current());
		if (settings.layerErrors.length > 0)
			log.error(
				`The tracker and VCS host settings of a config file that can't be used are ignored: ${inlineConfigErrors(settings.layerErrors)}`,
			);
		providers = createProviders(settings, stores);
	} catch (error) {
		log.error(
			'Could not set up the tracker and VCS host; using the defaults',
			error instanceof Error ? error : undefined,
		);
		providers = createProviders({}, stores);
	}

	return {
		daos,
		providers,
		issues: new IssueReads(providers.tracker, daos.spaceState),
	};
}

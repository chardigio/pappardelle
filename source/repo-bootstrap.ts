import {
	providerSettings,
	type ConfigRepository,
	type ProviderSettings,
} from './config-repository.ts';
import {readSettings, type Settings} from './backends.ts';
import {inlineConfigErrors} from './config-errors.ts';
import {errorMessage} from './error-message.ts';
import {reportConfigEvent, reportWhileInvalid} from './config-report.ts';
import {isDeepStrictEqual} from './deep-equal.ts';
import {loadEnvrcIntoProcessEnv} from './envrc.ts';
import {
	createProviders,
	type Providers,
	type ProviderStores,
} from './providers/index.ts';
import {IssueReads} from './tracker.ts';
import {discoverWorkspaceRepositories} from './providers/workspace-repositories.ts';
import {createStateDaos, type StateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import type {Checkout} from './space-target.ts';

/** Per-repo process setup shared by the TUI and the CLI verbs that reach a repo's spaces. */
export async function bootstrapRepo(
	config: ConfigRepository,
	checkout: Checkout,
): Promise<{
	settings: Settings;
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
	const settings = await readSettings(process.env);
	const place = {settings: settings.state, mainRoot: () => mainRoot};
	await prepareStateDb(place);
	const daos = createStateDaos({...place, repo: repoName});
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
	const configured = providerSettings(config.current());
	if (configured.layerErrors.length > 0)
		reportWhileInvalid(
			`The tracker and VCS host settings of a config file that can't be used are ignored: ${inlineConfigErrors(configured.layerErrors)}`,
		);
	let builtFrom: ProviderChoice = configured;
	let providers: Providers;
	try {
		providers = createProviders(configured, stores);
	} catch (error) {
		reportWhileInvalid(
			`Could not set up the tracker and VCS host; using the defaults: ${errorMessage(error)}`,
		);
		builtFrom = {};
		providers = createProviders({}, stores);
	}

	if (config.current().load.kind === 'invalid')
		reportProvidersOutdated(config, builtFrom);

	return {
		settings,
		daos,
		providers,
		issues: new IssueReads(providers.tracker, daos.spaceState),
	};
}

type ProviderChoice = Pick<ProviderSettings, 'issue_tracker' | 'vcs_host'>;

/**
 * Once the config loads again, says whether it names other providers than the
 * ones built: the lines about the broken config go then, and the TUI would keep
 * using the wrong tracker in silence.
 */
function reportProvidersOutdated(
	config: ConfigRepository,
	builtFrom: ProviderChoice,
): void {
	const stop = config.observe(snapshot => {
		if (snapshot.load.kind === 'invalid') return;
		stop();
		const {issue_tracker, vcs_host} = providerSettings(snapshot);
		if (
			!isDeepStrictEqual(
				{issue_tracker, vcs_host},
				{
					issue_tracker: builtFrom.issue_tracker,
					vcs_host: builtFrom.vcs_host,
				},
			)
		)
			reportConfigEvent(
				'The tracker and VCS host settings changed since Pappardelle started; restart it to use them',
			);
	});
}

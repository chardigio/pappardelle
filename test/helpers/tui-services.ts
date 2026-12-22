import {createStore} from 'jotai/vanilla';
import {configPathsOf} from '../../source/config.ts';
import {fileConfigSource, openConfig} from '../../source/config-repository.ts';
import {errorLog} from '../../source/logger.ts';
import {createProviders, type Providers} from '../../source/providers/index.ts';
import type {SpaceStateDao} from '../../source/space-state.ts';
import type {Checkout} from '../../source/space-target.ts';
import {IssueReads} from '../../source/tracker.ts';
import type {TuiServices} from '../../source/tui-services.tsx';

/**
 * The TUI's services over the config files of `checkout`, read once, with
 * beads providers the caller may stub.
 */
export async function fileTuiServices(
	titles: SpaceStateDao,
	checkout: Checkout,
	providers: Providers = createProviders({issue_tracker: {provider: 'beads'}}),
): Promise<TuiServices> {
	const store = createStore();
	return {
		store,
		config: await openConfig(
			fileConfigSource({paths: configPathsOf({kind: 'checkout', checkout})}),
			store,
		),
		checkout,
		providers,
		issues: new IssueReads(providers.tracker, titles),
		errors: errorLog,
	};
}

import {createStore} from 'jotai/vanilla';
import {configPathsOf} from '../../source/config.ts';
import {fileConfigSource, openConfig} from '../../source/config-repository.ts';
import {errorLog} from '../../source/logger.ts';
import {createPopupLayer} from '../../source/popup/layer.ts';
import {createProviders, type Providers} from '../../source/providers/index.ts';
import type {SpaceStateDao} from '../../source/space-state.ts';
import type {Checkout} from '../../source/space-target.ts';
import {IssueReads} from '../../source/tracker.ts';
import type {TuiServices} from '../../source/tui-services.tsx';
import {fixedConfig} from './memory-config-source.ts';
import {readStateSettings} from '../../source/state-env.ts';

/** Services with no config, for a component that asks for them without reading more. */
export function memoryTuiServices(
	providers: Providers = createProviders({}),
): TuiServices {
	return {
		store: createStore(),
		config: fixedConfig(),
		settings: {state: readStateSettings(process.env)},
		checkout: {repoName: 'repo', repoRoot: '/project', mainRoot: '/project'},
		providers,
		issues: new IssueReads(providers.tracker, {
			read() {},
			async write() {},
		} as unknown as SpaceStateDao),
		errors: errorLog,
		popups: createPopupLayer(null),
	};
}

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
		settings: {state: readStateSettings(process.env)},
		checkout,
		providers,
		issues: new IssueReads(providers.tracker, titles),
		errors: errorLog,
		popups: createPopupLayer(null),
	};
}

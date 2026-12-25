import type {ConfigPaths, PappardelleConfig} from '../../source/config.ts';
import {
	fileConfigSource,
	requireConfig,
	type ConfigSnapshot,
	readConfigOnce,
} from '../../source/config-repository.ts';

/** The config files at `paths` (the home layer alone when absent), read once. */
export async function configAt(paths?: ConfigPaths): Promise<ConfigSnapshot> {
	return readConfigOnce(fileConfigSource({paths}));
}

/** The config at `paths`, throwing as every caller that needs one does. */
export async function loadConfigAt(
	paths?: ConfigPaths,
): Promise<PappardelleConfig> {
	return requireConfig(await configAt(paths));
}

import {homedir} from 'node:os';
import path from 'node:path';

/** A path a person wrote in the config, with a leading `~/` as the home folder. */
export function expandHome(file: string, home = homedir()): string {
	return file.startsWith('~/') ? path.join(home, file.slice(2)) : file;
}

import {openStateDb, prepareConnection} from '../../source/state-db.ts';

/**
 * The connection to the database at `dbPath`, prepared without the one-time
 * import, as a test of the database itself or a build from before the import
 * left it.
 */
export async function openBareStateDb(dbPath: string) {
	await prepareConnection(dbPath, async () => {});
	return openStateDb(dbPath);
}

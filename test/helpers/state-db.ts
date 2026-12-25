import {openStateDb, prepareConnection} from '../../source/state-db.ts';

/**
 * The connection to the database at `dbPath`, prepared without the one-time
 * import, as a test of the database itself or a build from before the import
 * left it.
 */
export async function openBareStateDb(dbPath: string, movedDbPath?: string) {
	await prepareConnection({dbPath, movedDbPath}, async () => {});
	return openStateDb(dbPath);
}

/**
 * The parent links table as it was before a partner agent could be a parent.
 * A hand-built database from then needs it for the migration that rebuilds
 * it.
 */
export const SPACE_PARENTS_BEFORE_PARTNERS = `CREATE TABLE space_parents (
	repo TEXT NOT NULL,
	key TEXT NOT NULL,
	parent_key TEXT NOT NULL,
	base_branch TEXT NOT NULL,
	PRIMARY KEY (repo, key),
	CHECK (key <> parent_key),
	CHECK (key <> 'main' AND parent_key <> 'main')
) STRICT`;

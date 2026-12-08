/**
 * The spaces of one repo that `pappardelle restart --hard` took down, for the
 * repo's next TUI to start again. Rex keeps the spaces its own server restart
 * took down apart (see rex/block-meta.ts).
 */
export interface RestoredSpacesDao {
	mark(keys: readonly string[]): Promise<void>;
	/** The marked keys, forgotten as they are read. */
	take(): Promise<string[]>;
}

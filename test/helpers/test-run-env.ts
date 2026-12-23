/**
 * The variables scripts/unit-tests.ts sets for a run and test-guard.ts checks
 * in every test file.
 */
export const TEST_HOME = 'PAPPARDELLE_TEST_HOME';
export const TEST_TMPDIR = 'PAPPARDELLE_TEST_TMPDIR';
export const TEST_TMUX_TMPDIR = 'PAPPARDELLE_TEST_TMUX_TMPDIR';
export const TEST_TMUX_GUARD = 'PAPPARDELLE_TEST_TMUX_GUARD';
export const TEST_TMUX_REFUSALS = 'PAPPARDELLE_TEST_TMUX_REFUSALS';
export const TEST_TMUX_SHARED_START = 'PAPPARDELLE_TEST_TMUX_SHARED_START';
export const TEST_HC_GUARD = 'PAPPARDELLE_TEST_HC_GUARD';
export const TEST_HC_REFUSALS = 'PAPPARDELLE_TEST_HC_REFUSALS';
/**
 * The real `hc` the hc guard runs, or empty without one. Suites that need a
 * real core gate on this, not on `Bun.which('hc')`, which finds the guard.
 */
export const TEST_REAL_HC = 'PAPPARDELLE_TEST_REAL_HC';
export const HC_GUARDED_BINARIES = ['hc', 'herdr', 'herdr-app'] as const;
export const TEST_REX_GUARD = 'PAPPARDELLE_TEST_REX_GUARD';
export const TEST_REX_REFUSALS = 'PAPPARDELLE_TEST_REX_REFUSALS';
/**
 * The copy of the real `rex` the rex guard runs, or empty without one. Suites
 * that need a real Rex server gate on this, not on `Bun.which('rex')`, which
 * finds the guard.
 */
export const TEST_REAL_REX = 'PAPPARDELLE_TEST_REAL_REX';
/**
 * A real `codex` to run its app-server against, set by the developer: a run
 * doesn't look for one, since Codex may update itself as it starts.
 */
export const TEST_REAL_CODEX = 'PAPPARDELLE_TEST_REAL_CODEX';
/**
 * The dir whose `bin`, first on PATH, holds a stand-in for each of
 * STANDIN_AGENTS that fails every call: a real Claude session could use the
 * developer's account, and a Codex launch starts the app-server daemon, which
 * mustn't be the user's. A test that wants either puts a stub of its own ahead.
 */
export const TEST_AGENT_STANDINS = 'PAPPARDELLE_TEST_AGENT_STANDINS';
export const STANDIN_AGENTS = ['claude', 'codex'] as const;

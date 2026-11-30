/**
 * Which spaces the TUI reports to its terminal as OSC 7501 program status.
 * `sous_chef`: only the main space, so a terminal that rings on a finished
 * turn rings for the coordinator and not for every agent working in parallel.
 * `all`: every space. `off`: none.
 */
export const TERMINAL_STATUS_SCOPES = ['sous_chef', 'all', 'off'] as const;
export type TerminalStatusScope = (typeof TERMINAL_STATUS_SCOPES)[number];
export const DEFAULT_TERMINAL_STATUS_SCOPE: TerminalStatusScope = 'sous_chef';

/**
 * How the TUI reports spaces to its terminal as OSC 7501 program status, and
 * so which spaces can make it notify (Rex rings for blocked, error and done).
 * `sous_chef`: every space shows, but only the main space reports the states
 * the terminal rings for, so a finished turn rings for the coordinator and not
 * for every agent working in parallel. `all`: every space with its real
 * state. `off`: nothing.
 */
export const STATUS_NOTIFICATIONS_MODES = ['sous_chef', 'all', 'off'] as const;
export type StatusNotificationsMode =
	(typeof STATUS_NOTIFICATIONS_MODES)[number];
export const DEFAULT_STATUS_NOTIFICATIONS: StatusNotificationsMode =
	'sous_chef';

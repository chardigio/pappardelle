import {test, expect} from 'bun:test';
import {trackerIssue} from '../test/helpers/space-fixtures.ts';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {testState} from '../test/helpers/state.ts';
import {resolveSpaceEmoji, resolveSpaceProfileName} from './space-emoji.ts';

test('the rail emoji honors saved profiles and backfills without dropping other state', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			a: {display_name: 'A', emoji: '🅰️'},
			b: {display_name: 'B', emoji: '🅱️', tracker_projects: ['Project B']},
		},
	});
	const args = {
		config,
		spaceState,
		issueKey: 'STA-1',
		cachedIssue: trackerIssue({project: {name: 'Project B'}}),
	};
	await spaceState.write('STA-1', {profile: 'a'});
	expect(resolveSpaceEmoji(args)).toBe('🅰️');
	await spaceState.write('STA-2', {
		pipeline: 'passing',
		unresolvedCommentCount: 3,
	});
	expect(resolveSpaceEmoji({...args, issueKey: 'STA-2'})).toBe('🅱️');
	expect(spaceState.read('STA-2')?.profile).toBe('b');
	expect(spaceState.read('STA-2')?.unresolvedCommentCount).toBe(3);
	expect(resolveSpaceEmoji({...args, issueKey: undefined})).toBe('');
});

// ============================================================================
// Persisted-profile fast path — first paint after `idow` writes the profile.
// ============================================================================

test('reads persisted profile and returns its emoji directly', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	await spaceState.write('STA-1', {profile: 'pappardelle'});
	const config = testConfig({
		profiles: {pappardelle: {display_name: 'Pappardelle', emoji: '🍝'}},
	});
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-1',
			cachedIssue: null,
		}),
	).toBe('🍝');
});

test('persisted profile takes precedence over a cached-issue project match', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	await spaceState.write('STA-1', {profile: 'a'});
	const config = testConfig({
		profiles: {
			a: {display_name: 'A', emoji: '🅰️', tracker_projects: ['Project B']},
			b: {display_name: 'B', emoji: '🅱️', tracker_projects: ['Project B']},
		},
	});
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-1',
			cachedIssue: trackerIssue({project: {name: 'Project B'}}),
		}),
	).toBe('🅰️');
});

// ============================================================================
// Backfill path — covers existing spaces (pre-STA-930) and any space added
// to the rail without going through `idow`. The cached-issue project match
// is no longer a render-time fallback: when it fires, we PERSIST so the
// next call (and every call after) reads the same single source of truth.
// ============================================================================

test('backfills persisted profile from cached-issue project match', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			pappardelle: {
				display_name: 'Pappardelle',
				emoji: '🍝',
				tracker_projects: ['Pappardelle Quality'],
			},
		},
	});
	const result = resolveSpaceEmoji({
		config,
		spaceState,
		issueKey: 'STA-2',
		cachedIssue: trackerIssue({project: {name: 'Pappardelle Quality'}}),
	});
	expect(result).toBe('🍝');
	expect(spaceState.read('STA-2')?.profile).toBe('pappardelle');
});

test('after backfill, subsequent calls resolve emoji without needing the cached issue', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			pappardelle: {
				display_name: 'Pappardelle',
				emoji: '🍝',
				tracker_projects: ['Pappardelle Quality'],
			},
		},
	});
	resolveSpaceEmoji({
		config,
		spaceState,
		issueKey: 'STA-2',
		cachedIssue: trackerIssue({project: {name: 'Pappardelle Quality'}}),
	});
	// Now act as if the in-memory issue cache was evicted — we still get the
	// emoji from the persisted profile alone.
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-2',
			cachedIssue: null,
		}),
	).toBe('🍝');
});

test('does not re-write space-state when profile is already persisted', async () => {
	let seconds = 0;
	const {
		daos: {spaceState},
	} = await testState({
		clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds++)),
	});
	await spaceState.write('STA-3', {profile: 'pappardelle'});
	const before = spaceState.read('STA-3');
	const config = testConfig({
		profiles: {pappardelle: {display_name: 'P', emoji: '🍝'}},
	});
	resolveSpaceEmoji({
		config,
		spaceState,
		issueKey: 'STA-3',
		cachedIssue: trackerIssue({project: {name: 'Some Other Project'}}),
	});
	// A backfill is written without being awaited.
	await new Promise<void>(resolve => {
		setTimeout(resolve, 50);
	});
	expect(spaceState.read('STA-3')).toStrictEqual(before);
});

test('does not persist when cached-issue project does not match any profile', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			pappardelle: {
				display_name: 'Pappardelle',
				emoji: '🍝',
				tracker_projects: ['Pappardelle Quality'],
			},
		},
	});
	resolveSpaceEmoji({
		config,
		spaceState,
		issueKey: 'STA-4',
		cachedIssue: trackerIssue({project: {name: 'Some Other Project'}}),
	});
	expect(spaceState.read('STA-4')).toBe(null);
});

test('does not persist when cached issue is null', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {pappardelle: {display_name: 'P', emoji: '🍝'}},
	});
	resolveSpaceEmoji({
		config,
		spaceState,
		issueKey: 'STA-5',
		cachedIssue: null,
	});
	expect(spaceState.read('STA-5')).toBe(null);
});

// ============================================================================
// Stale persisted profile — single source of truth: the persisted name is
// authoritative. If it no longer maps to a real config entry we let the
// footgun guard render a blank slot, rather than re-introducing a second
// resolution path. Users can recover by editing/deleting the json.
// ============================================================================

test('persisted profile that no longer exists in config returns blank slot, not a cached-issue fallthrough', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	await spaceState.write('STA-8', {profile: 'deleted_profile'});
	const config = testConfig({
		profiles: {
			pappardelle: {
				display_name: 'Pappardelle',
				emoji: '🍝',
				tracker_projects: ['Pappardelle Quality'],
			},
		},
	});
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-8',
			cachedIssue: trackerIssue({project: {name: 'Pappardelle Quality'}}),
		}),
	).toBe('');
});

// ============================================================================
// Footgun guard from getProfileEmoji — unmatched rows still reserve the
// emoji column so they line up with emoji-bearing siblings.
// ============================================================================

test('returns blank slot when no profile resolves and any sibling has emoji', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			a: {display_name: 'A', emoji: '🎸'},
			b: {display_name: 'B'},
		},
	});
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-6',
			cachedIssue: null,
		}),
	).toBe('');
});

test('returns blank slot when issueKey is undefined (main worktree) and a sibling has emoji', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {a: {display_name: 'A', emoji: '🎸'}},
	});
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: undefined,
			cachedIssue: null,
		}),
	).toBe('');
});

// ============================================================================
// Master-equivalence: emoji-free configs must stay byte-identical to master,
// even though backfill still writes the profile name (it's harmless metadata).
// ============================================================================

test('emoji-free config returns undefined for every signal combination', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			a: {display_name: 'A', tracker_projects: ['Project A']},
			b: {display_name: 'B'},
		},
	});
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-9',
			cachedIssue: trackerIssue({project: {name: 'Project A'}}),
		}),
	).toBe(undefined);
	expect(
		resolveSpaceEmoji({
			config,
			spaceState,
			issueKey: 'STA-9',
			cachedIssue: null,
		}),
	).toBe(undefined);
});

// ============================================================================
// null config — happens when .pappardelle.yml is missing or invalid; the TUI
// loads with config: null and downstream lookups must not crash or write.
// ============================================================================

test('null config returns undefined and does not persist anything', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	expect(
		resolveSpaceEmoji({
			config: null,
			spaceState,
			issueKey: 'STA-10',
			cachedIssue: trackerIssue({project: {name: 'Project A'}}),
		}),
	).toBe(undefined);
	expect(spaceState.read('STA-10')).toBe(null);
});

// ============================================================================
// resolveSpaceProfileName — the shared lookup behind both the rail emoji and
// the `d` key's ide_command. Emoji-free configs still need a profile name, so
// these assert the name rather than the emoji it happens to produce.
// ============================================================================

test('resolveSpaceProfileName returns the persisted profile', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	await spaceState.write('STA-20', {profile: 'backend'});
	const config = testConfig({
		profiles: {backend: {display_name: 'Backend'}},
	});
	expect(
		resolveSpaceProfileName({
			config,
			spaceState,
			issueKey: 'STA-20',
			cachedIssue: null,
		}),
	).toBe('backend');
});

test('resolveSpaceProfileName prefers the persisted profile over a project match', async () => {
	// The case title-keyword matching gets wrong: a space created as `a` whose
	// issue belongs to `b`'s project must still resolve to `a`.
	const {
		daos: {spaceState},
	} = await testState();
	await spaceState.write('STA-21', {profile: 'a'});
	const config = testConfig({
		profiles: {
			a: {display_name: 'A'},
			b: {display_name: 'B', tracker_projects: ['Project B']},
		},
	});
	expect(
		resolveSpaceProfileName({
			config,
			spaceState,
			issueKey: 'STA-21',
			cachedIssue: trackerIssue({project: {name: 'Project B'}}),
		}),
	).toBe('a');
});

test('resolveSpaceProfileName backfills from a project match and persists it', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({
		profiles: {
			backend: {display_name: 'Backend', tracker_projects: ['Project B']},
		},
	});
	expect(
		resolveSpaceProfileName({
			config,
			spaceState,
			issueKey: 'STA-22',
			cachedIssue: trackerIssue({project: {name: 'Project B'}}),
		}),
	).toBe('backend');
	expect(spaceState.read('STA-22')?.profile).toBe('backend');
});

test('resolveSpaceProfileName returns undefined with neither signal', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({profiles: {backend: {display_name: 'Backend'}}});
	expect(
		resolveSpaceProfileName({
			config,
			spaceState,
			issueKey: 'STA-23',
			cachedIssue: null,
		}),
	).toBe(undefined);
	expect(spaceState.read('STA-23')).toBe(null);
});

test('resolveSpaceProfileName returns undefined for the main worktree row', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const config = testConfig({profiles: {backend: {display_name: 'Backend'}}});
	expect(
		resolveSpaceProfileName({
			config,
			spaceState,
			issueKey: undefined,
			cachedIssue: trackerIssue({project: {name: 'Project B'}}),
		}),
	).toBe(undefined);
});

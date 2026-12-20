#!/usr/bin/env bun
/**
 * Local verification of config loading against real .pappardelle.yml files.
 * Tests: config exists → loads → validates → local overrides merge → profile matching
 *
 * NOT a unit test — run manually with `bun integration-tests/verify-config.ts`
 *
 * Must be run from inside a repo that has a .pappardelle.yml.
 */

import {
	configPathsOf,
	getIssueWatchlist,
	listProfiles,
	getDefaultProfile,
	getProfile,
	matchProfiles,
	matchProfileByProject,
	getTeamPrefix,
	getKeybindings,
	getInitializationCommand,
	getDangerouslySkipPermissions,
	type PappardelleConfig,
} from '../source/config.ts';
import {
	configExists,
	fileConfigSource,
	providerSettings,
	requireConfig,
	readConfigOnce,
} from '../source/config-repository.ts';
import {readCheckout} from '../source/space-target.ts';

let failed = false;

function header(title: string) {
	console.log(`\n${'='.repeat(60)}`);
	console.log(`  ${title}`);
	console.log('='.repeat(60));
}

function pass(msg: string) {
	console.log(`  \u2705 ${msg}`);
}

function fail(msg: string) {
	console.log(`  \u274c ${msg}`);
	failed = true;
}

function info(label: string, value: unknown) {
	const str = JSON.stringify(value) ?? 'undefined';
	// Truncate long values
	console.log(
		`  ${label}: ${str.length > 200 ? str.slice(0, 200) + '...' : str}`,
	);
}

async function main(): Promise<number> {
	console.log('Config System — Local Verification');

	// ── configExists ──────────────────────────────────────────
	const snapshot = await readConfigOnce(
		fileConfigSource({paths: configPathsOf(readCheckout(process.env))}),
	);
	header('configExists()');
	const exists = configExists(snapshot);
	info('result', exists);

	if (exists) {
		pass('Config file found');
	} else {
		fail('No .pappardelle.yml found — run from a repo that has one');
		return 1;
	}

	// ── requireConfig ─────────────────────────────────────────
	header('requireConfig()');
	let config: PappardelleConfig;
	try {
		config = requireConfig(snapshot);
		pass('Config loaded and validated successfully');
	} catch (err) {
		fail(`requireConfig() threw: ${err instanceof Error ? err.message : err}`);
		return 1;
	}

	// ── providerSettings ──────────────────────────────────────
	header('providerSettings()');
	const providerConfigs = providerSettings(snapshot);
	info('issue_tracker', providerConfigs.issue_tracker);
	info('vcs_host', providerConfigs.vcs_host);

	if (providerConfigs.issue_tracker) {
		pass(`Issue tracker configured: ${providerConfigs.issue_tracker.provider}`);
	} else {
		pass('No issue tracker configured (optional)');
	}

	if (providerConfigs.vcs_host) {
		pass(`VCS host configured: ${providerConfigs.vcs_host.provider}`);
	} else {
		pass('No VCS host configured (optional)');
	}

	// ── Team prefix ───────────────────────────────────────────
	header('getTeamPrefix()');
	const prefix = getTeamPrefix(config);
	info('prefix', prefix);
	pass(`Team prefix: ${prefix}`);

	// ── Profiles ──────────────────────────────────────────────
	header('Profiles');
	const profiles = listProfiles(config);
	info('count', profiles.length);

	if (profiles.length === 0) {
		pass('No profiles configured (optional)');
	} else {
		pass(`${profiles.length} profiles found`);
		for (const p of profiles) {
			console.log(`    ${p.name} — ${p.displayName}`);
		}

		// Default profile
		try {
			const defaultProfile = getDefaultProfile(config);
			pass(`Default profile: ${defaultProfile.name}`);
		} catch {
			pass('No default profile set');
		}

		// Test getProfile on first profile
		const firstProfile = getProfile(config, profiles[0]!.name);
		if (firstProfile) {
			pass(`getProfile("${profiles[0]!.name}") returned successfully`);
		} else {
			fail(`getProfile("${profiles[0]!.name}") returned undefined`);
		}

		// Test matchProfiles with a profile's display name
		const matches = matchProfiles(config, profiles[0]!.displayName);
		info('matchProfiles result count', matches.length);
		if (matches.length > 0) {
			pass(`matchProfiles matched: ${matches.map(m => m.name).join(', ')}`);
		}
	}

	// ── Issue watchlist ───────────────────────────────────────
	header('getIssueWatchlist()');
	const watchlist = getIssueWatchlist(config);

	if (watchlist) {
		pass('Issue watchlist configured');
		info('assignee', watchlist.assignee);
		info('statuses', watchlist.statuses);
		info('labels', watchlist.labels);

		if (watchlist.assignee) {
			pass('Assignee is set');
		} else {
			fail('Assignee is missing');
		}

		if (Array.isArray(watchlist.statuses) && watchlist.statuses.length > 0) {
			pass(`${watchlist.statuses.length} statuses configured`);
		} else {
			fail('No statuses configured');
		}

		if (watchlist.labels !== undefined) {
			if (Array.isArray(watchlist.labels)) {
				pass(`${watchlist.labels.length} label filters configured`);
			} else {
				fail('labels is not an array');
			}
		} else {
			pass('No label filters (all issues pass through)');
		}
	} else {
		pass('No issue watchlist configured (optional)');
	}

	// ── Keybindings ───────────────────────────────────────────
	header('getKeybindings()');
	const keybindings = getKeybindings(config);
	info('count', keybindings.length);

	if (keybindings.length > 0) {
		pass(`${keybindings.length} keybindings configured`);
		for (const kb of keybindings.slice(0, 5)) {
			console.log(`    ${kb.key} → ${kb.name}`);
		}

		if (keybindings.length > 5) {
			console.log(`    ... and ${keybindings.length - 5} more`);
		}
	} else {
		pass('No custom keybindings (optional)');
	}

	// ── tracker_projects / matchProfileByProject ─────────────
	header('matchProfileByProject()');

	// Collect all tracker_projects across profiles
	const allTrackerProjects: Array<{
		profileName: string;
		project: string;
	}> = [];
	for (const p of profiles) {
		const profile = getProfile(config, p.name);
		if (profile?.tracker_projects) {
			for (const tp of profile.tracker_projects) {
				allTrackerProjects.push({profileName: p.name, project: tp});
			}
		}
	}

	if (allTrackerProjects.length === 0) {
		pass('No tracker_projects configured in any profile (optional)');
	} else {
		pass(
			`${allTrackerProjects.length} tracker_projects entries across profiles`,
		);

		// Test each one matches the right profile
		for (const {profileName, project} of allTrackerProjects) {
			const match = matchProfileByProject(config, project);
			if (match && match.name === profileName) {
				pass(`"${project}" → ${profileName}`);
			} else if (match) {
				fail(
					`"${project}" matched ${match.name} instead of expected ${profileName}`,
				);
			} else {
				fail(`"${project}" returned no match (expected ${profileName})`);
			}
		}

		// Test case-insensitivity with a known project
		const first = allTrackerProjects[0]!;
		const ciMatch = matchProfileByProject(config, first.project.toUpperCase());
		if (ciMatch && ciMatch.name === first.profileName) {
			pass(
				`Case-insensitive match: "${first.project.toUpperCase()}" → ${ciMatch.name}`,
			);
		} else {
			fail(
				`Case-insensitive match failed for "${first.project.toUpperCase()}"`,
			);
		}

		// Test non-existent project returns null
		const noMatch = matchProfileByProject(
			config,
			'__nonexistent_project_12345__',
		);
		if (noMatch === null) {
			pass('Non-existent project correctly returns null');
		} else {
			fail(`Non-existent project matched: ${noMatch.name}`);
		}
	}

	// ── Claude config ─────────────────────────────────────────
	header('Claude config');
	const initCmd = getInitializationCommand(config);
	const skipPerms = getDangerouslySkipPermissions(config);
	info('initialization_command', initCmd);
	info('dangerously_skip_permissions', skipPerms);

	if (initCmd) {
		pass(
			`Initialization command: ${initCmd.slice(0, 80)}${initCmd.length > 80 ? '...' : ''}`,
		);
	} else {
		pass('No initialization command (optional)');
	}

	pass(`Skip permissions: ${skipPerms}`);

	// ── Summary ───────────────────────────────────────────────
	header('Summary');
	if (failed) {
		fail('Some checks failed — see above');
		return 1;
	}
	pass('All config checks passed');

	return 0;
}

process.exitCode = await main();

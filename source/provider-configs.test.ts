import {test, expect} from 'bun:test';
import {configAt} from '../test/helpers/config-at.ts';
import {providerSettings} from './config-repository.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function setupTempDir(files: Record<string, string>): {
	dir: string;
	cleanup: () => void;
} {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pappardelle-providers-'));
	for (const [name, content] of Object.entries(files)) {
		const filePath = path.join(dir, name);
		fs.mkdirSync(path.dirname(filePath), {recursive: true});
		fs.writeFileSync(filePath, content, 'utf-8');
	}

	return {
		dir,
		cleanup() {
			fs.rmSync(dir, {recursive: true, force: true});
		},
	};
}

// ============================================================================
// loadProviderConfigs — layered, validation-free provider lookup
// ============================================================================

test('loadProviderConfigs takes issue_tracker and vcs_host from the home layer', async () => {
	const {dir, cleanup} = setupTempDir({
		'home/.pappardelle.yml': `version: 1
issue_tracker:
  provider: jira
  base_url: https://example.atlassian.net
vcs_host:
  provider: gitlab
  host: gitlab.example.com
`,
		'project/.pappardelle.yml': `version: 1
profiles:
  api:
    display_name: API
`,
	});
	try {
		const cfg = providerSettings(
			await configAt({
				homeConfigDir: path.join(dir, 'home'),
				projectDir: path.join(dir, 'project'),
			}),
		);
		expect(cfg.issue_tracker?.provider).toBe('jira');
		expect(cfg.issue_tracker?.base_url).toBe('https://example.atlassian.net');
		expect(cfg.vcs_host?.provider).toBe('gitlab');
		expect(cfg.vcs_host?.host).toBe('gitlab.example.com');
	} finally {
		cleanup();
	}
});

test('loadProviderConfigs lets project and local layers override home key by key', async () => {
	const {dir, cleanup} = setupTempDir({
		'home/.pappardelle.yml': `version: 1
issue_tracker:
  provider: jira
  base_url: https://home.atlassian.net
vcs_host:
  provider: gitlab
  host: gitlab.home.example
`,
		'project/.pappardelle.yml': `version: 1
issue_tracker:
  base_url: https://project.atlassian.net
`,
		'project/.pappardelle.local.yml': `vcs_host:
  host: gitlab.local.example
`,
	});
	try {
		const cfg = providerSettings(
			await configAt({
				homeConfigDir: path.join(dir, 'home'),
				projectDir: path.join(dir, 'project'),
			}),
		);
		expect(cfg.issue_tracker?.provider).toBe('jira');
		expect(cfg.issue_tracker?.base_url).toBe('https://project.atlassian.net');
		expect(cfg.vcs_host?.provider).toBe('gitlab');
		expect(cfg.vcs_host?.host).toBe('gitlab.local.example');
	} finally {
		cleanup();
	}
});

test('loadProviderConfigs ignores validation errors elsewhere and skips an unparseable layer', async () => {
	const {dir, cleanup} = setupTempDir({
		'home/.pappardelle.yml': `version: 1
vcs_host:
  provider: gitlab
  host: gitlab.example.com
`,
		'project/.pappardelle.yml': `version: 1
issue_tracker:
  provider: beads
profiles:
  broken:
    keywords: not-a-list
`,
		'project/.pappardelle.local.yml': `vcs_host: [unclosed
`,
	});
	try {
		const cfg = providerSettings(
			await configAt({
				homeConfigDir: path.join(dir, 'home'),
				projectDir: path.join(dir, 'project'),
			}),
		);
		expect(cfg.issue_tracker?.provider).toBe('beads');
		expect(cfg.vcs_host?.host).toBe('gitlab.example.com');
		expect(cfg.layerErrors.length).toBe(1);
		expect(cfg.layerErrors[0]!.startsWith('.pappardelle.local.yml')).toBe(true);
	} finally {
		cleanup();
	}
});

test('loadProviderConfigs returns empty when no layer exists', async () => {
	const {dir, cleanup} = setupTempDir({});
	try {
		expect(
			providerSettings(
				await configAt({
					homeConfigDir: path.join(dir, 'home'),
					projectDir: path.join(dir, 'project'),
				}),
			),
		).toStrictEqual({
			issue_tracker: undefined,
			vcs_host: undefined,
			layerErrors: [],
		});
	} finally {
		cleanup();
	}
});

import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import React from 'react';
import {render} from '../../test/helpers/render.ts';
import {memoryTuiServices} from '../../test/helpers/tui-services.ts';
import {TuiServicesProvider} from '../tui-services.tsx';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {plainTracker} from '../../test/helpers/trackers.ts';
import {until} from '../../test/helpers/wait.ts';
import {
	memoryConfigSource,
	type ConfigFiles,
} from '../../test/helpers/memory-config-source.ts';
import {openConfig} from '../config-repository.ts';
import type {TrackerProviderName} from '../providers/types.ts';
import PromptDialog from './PromptDialog.tsx';

const beads =
	'version: 1\nissue_tracker:\n  provider: beads\nprofiles:\n  dev:\n    display_name: Dev\n';
const linear =
	'version: 1\nteam_prefix: qa\nprofiles:\n  dev:\n    display_name: Dev\n';
// A profile without its required display_name: the config reads as invalid.
const invalid = (valid: string) => valid.replace('    display_name: Dev\n', '');

async function dialogFrame(
	tracker: TrackerProviderName,
	...edits: ConfigFiles[]
): Promise<string> {
	// The beads prefix comes from the checkout's .beads/config.yaml, as in a real repo.
	const root = tempDir('pappa-examples-');
	mkdirSync(path.join(root, '.beads'));
	writeFileSync(
		path.join(root, '.beads', 'config.yaml'),
		'issue-prefix: pap\n',
	);
	const [first, ...rest] = edits;
	const source = memoryConfigSource(first);
	const repository = await openConfig(source);
	for (const files of rest) {
		source.set(files);
		await repository.refresh();
	}

	const view = await render(
		React.createElement(
			TuiServicesProvider,
			{services: memoryTuiServices()},
			React.createElement(PromptDialog, {
				snapshot: repository.current(),
				tracker: {...plainTracker, name: tracker},
				checkout: {repoName: 'repo', repoRoot: root, mainRoot: root},
				onSubmit() {},
				onCancel() {},
				availableWidth: 100,
				hasPopup: false,
			}),
		),
	);
	teardown(async () => view.unmount());
	const line = () =>
		view
			.lastFrame()
			?.split('\n')
			.find(row => row.includes('= open workspace')) ?? '';
	await until(() => !line().includes('bd-'), {what: 'the beads prefix'});
	return view.lastFrame() ?? '';
}

const invalidLine = 'Fix .pappardelle.yml to create a space';

test('an invalid edit keeps the beads example of the last good config', async () => {
	const frame = await dialogFrame(
		'beads',
		{project: beads},
		{project: invalid(beads)},
	);
	expect(frame).toContain(invalidLine);
	expect(frame).toContain('- pap-a1b2 = open workspace');
});

test('a config that never loaded shows the example of the tracker in use', async () => {
	const frame = await dialogFrame('beads', {project: invalid(beads)});
	expect(frame).toContain(invalidLine);
	expect(frame).toContain('- pap-a1b2 = open workspace');
});

test('an invalid edit keeps the team prefix of the last good config', async () => {
	const frame = await dialogFrame(
		'linear',
		{project: linear},
		{project: invalid(linear)},
	);
	expect(frame).toContain(invalidLine);
	expect(frame).toContain('- QA-123 or 123 = open workspace');
});

test('a loaded config names the tracker, not the provider started with', async () => {
	expect(await dialogFrame('linear', {project: beads})).toContain(
		'- pap-a1b2 = open workspace',
	);
});

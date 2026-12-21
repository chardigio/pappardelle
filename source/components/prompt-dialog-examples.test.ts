import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterAll, test, expect} from 'bun:test';
import React from 'react';
import {render} from '../../test/helpers/render.ts';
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

// The beads prefix comes from the checkout's .beads/config.yaml, as in a real repo.
const root = realpathSync(
	mkdtempSync(path.join(os.tmpdir(), 'pappa-examples-')),
);
mkdirSync(path.join(root, '.beads'));
writeFileSync(path.join(root, '.beads', 'config.yaml'), 'issue-prefix: pap\n');

afterAll(() => {
	rmSync(root, {recursive: true, force: true});
});

const beads =
	'version: 1\nissue_tracker:\n  provider: beads\nprofiles:\n  dev:\n    display_name: Dev\n';
const linear =
	'version: 1\nteam_prefix: qa\nprofiles:\n  dev:\n    display_name: Dev\n';
// A profile without its required display_name: the config reads as invalid.
const invalid = (valid: string) => valid.replace('    display_name: Dev\n', '');

async function examplesLine(
	tracker: TrackerProviderName,
	...edits: ConfigFiles[]
): Promise<string> {
	const [first, ...rest] = edits;
	const source = memoryConfigSource(first);
	const repository = await openConfig(source);
	for (const files of rest) {
		source.set(files);
		await repository.refresh();
	}

	const view = await render(
		React.createElement(PromptDialog, {
			snapshot: repository.current(),
			tracker: {...plainTracker, name: tracker},
			checkout: {repoName: 'repo', repoRoot: root, mainRoot: root},
			onSubmit() {},
			onCancel() {},
			availableWidth: 100,
			hasPopup: false,
		}),
	);
	teardown(async () => view.unmount());
	const line = () =>
		view
			.lastFrame()
			?.split('\n')
			.find(row => row.includes('= open workspace')) ?? '';
	await until(() => !line().includes('bd-'), {what: 'the beads prefix'});
	return line();
}

test('an invalid edit keeps the beads example of the last good config', async () => {
	expect(
		await examplesLine('beads', {project: beads}, {project: invalid(beads)}),
	).toContain('- pap-a1b2 = open workspace');
});

test('a config that never loaded shows the example of the tracker in use', async () => {
	expect(await examplesLine('beads', {project: invalid(beads)})).toContain(
		'- pap-a1b2 = open workspace',
	);
});

test('an invalid edit keeps the team prefix of the last good config', async () => {
	expect(
		await examplesLine('linear', {project: linear}, {project: invalid(linear)}),
	).toContain('- QA-123 or 123 = open workspace');
});

test('a loaded config names the tracker, not the provider started with', async () => {
	expect(await examplesLine('linear', {project: beads})).toContain(
		'- pap-a1b2 = open workspace',
	);
});

import {test, expect} from 'bun:test';
import {memoryConfigSource} from '../test/helpers/memory-config-source.ts';
import {openConfig, type ConfigSnapshot} from './config-repository.ts';
import {reloadOutcome} from './config-reload.ts';

const project = (extra = '') =>
	`version: 1\nteam_prefix: ABC\nprofiles: {}\n${extra}`;

/** The snapshot before and after the project file goes from `before` to `after`. */
async function reload(
	before: string | undefined,
	after: string | undefined,
): Promise<[ConfigSnapshot, ConfigSnapshot]> {
	const source = memoryConfigSource({project: before});
	const repository = await openConfig(source);
	const previous = repository.current();
	source.set({project: after});
	return [previous, await repository.refresh()];
}

test('a save that changes nothing is not a reload', async () => {
	const [previous, next] = await reload(project(), project());
	expect(reloadOutcome(previous, next)).toStrictEqual({kind: 'unchanged'});
});

test('a changed setting is a reload that leaves dragged widths alone', async () => {
	const [previous, next] = await reload(
		project(),
		project('list_view:\n  layout: two_line\n'),
	);
	expect(reloadOutcome(previous, next)).toStrictEqual({
		kind: 'changed',
		paneWidthsChanged: false,
	});
});

test('a pane_widths edit is a reload that replaces dragged widths', async () => {
	const [previous, next] = await reload(
		project(),
		project('layout:\n  rail_width: 40\n'),
	);
	expect(reloadOutcome(previous, next)).toStrictEqual({
		kind: 'changed',
		paneWidthsChanged: true,
	});
});

test('an invalid edit is not a reload, and the rail keeps the last good config', async () => {
	const [previous, next] = await reload(
		project(),
		'version: 1\nteam_prefix: ABC\n',
	);
	expect(reloadOutcome(previous, next)).toStrictEqual({kind: 'invalid'});
	expect(next.config).toStrictEqual(previous.config);
});

test('fixing an invalid edit back to the last good config changes nothing', async () => {
	const source = memoryConfigSource({project: project()});
	const repository = await openConfig(source);
	source.set({project: 'version: 1\nteam_prefix: ABC\n'});
	const invalid = await repository.refresh();
	source.set({project: project()});
	const fixed = await repository.refresh();
	expect(reloadOutcome(invalid, fixed)).toStrictEqual({kind: 'unchanged'});
});

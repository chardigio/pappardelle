import {expect, test} from 'bun:test';
import {
	memoryConfigSource,
	type ConfigFiles,
} from '../test/helpers/memory-config-source.ts';
import {formatConfigErrors, invalidConfigLine} from './config-errors.ts';
import {readConfigOnce} from './config-repository.ts';

const VALID = 'version: 1\nprofiles: {}\n';
const BAD_EMOJI = 'default_emoji: 1\n';

async function errorsOf(files: ConfigFiles) {
	const {load} = await readConfigOnce(memoryConfigSource(files));
	return load.kind === 'invalid' ? load.errors : [];
}

for (const [label, files] of [
	['~/.pappardelle/.pappardelle.yml', {home: BAD_EMOJI, project: VALID}],
	['.pappardelle.yml', {project: VALID + BAD_EMOJI}],
	['.pappardelle.local.yml', {project: VALID, local: BAD_EMOJI}],
] as const)
	test(`an error in ${label} is headed by that file, named once`, async () => {
		const errors = await errorsOf(files);
		expect(invalidConfigLine(errors)).toBe(
			`${label} is invalid: default_emoji: must be a string when specified`,
		);
		expect(formatConfigErrors(errors)).toBe(
			`Invalid ${label} configuration:\n  - default_emoji: must be a string when specified`,
		);
	});

test('errors in two files are each named under a headline that blames neither', async () => {
	expect(
		invalidConfigLine(
			await errorsOf({
				home: 'ide_command: 1\n',
				project: VALID,
				local: BAD_EMOJI,
			}),
		),
	).toBe(
		'The config is invalid: .pappardelle.local.yml: default_emoji: must be a string when specified; ~/.pappardelle/.pappardelle.yml: ide_command: must be a string',
	);
});

test('an error no one file explains blames none', async () => {
	expect(
		formatConfigErrors(
			await errorsOf({home: 'team_prefix: ABC\n', project: 'profiles: {}\n'}),
		),
	).toBe('Invalid Pappardelle configuration:\n  - version: must be 1');
});

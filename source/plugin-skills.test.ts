import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';

const skills = path.join(
	import.meta.dirname,
	'..',
	'plugins/pappardelle/skills',
);

const readSkill = (name: string) =>
	fs.readFileSync(path.join(skills, name, 'SKILL.md'), 'utf8');

// The line-cook skill names the sous-chef skill's sections instead of copying
// their routines, so a heading renamed there would leave a line cook following
// a section that no longer exists.
test('every sous-chef section the line-cook skill names exists', () => {
	const headings = new Set(
		[...readSkill('sous-chef').matchAll(/^## (.+)$/gm)].map(match => match[1]!),
	);
	const named = [
		...readSkill('line-cook').matchAll(
			/\[([^\]]+)]\(\.\.\/sous-chef\/SKILL\.md\)/g,
		),
	].map(match => match[1]!);

	expect(named).not.toStrictEqual([]);
	expect(named.filter(name => !headings.has(name))).toStrictEqual([]);
});

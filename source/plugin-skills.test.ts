import path from 'node:path';
import {test, expect} from 'bun:test';

const skills = path.join(import.meta.dir, '..', 'plugins/pappardelle/skills');

const readSkill = async (name: string) =>
	Bun.file(path.join(skills, name, 'SKILL.md')).text();

// The line-cook skill names the sous-chef skill's sections instead of copying
// their routines, so a heading renamed there would leave a line cook following
// a section that no longer exists.
test('every sous-chef section the line-cook skill names exists', async () => {
	const [sousChef, lineCook] = await Promise.all([
		readSkill('sous-chef'),
		readSkill('line-cook'),
	]);
	const headings = new Set(
		[...sousChef.matchAll(/^## (.+)$/gm)].map(match => match[1]!),
	);
	const named = [
		...lineCook.matchAll(/\[([^\]]+)]\(\.\.\/sous-chef\/SKILL\.md\)/g),
	].map(match => match[1]!);

	expect(named).not.toStrictEqual([]);
	expect(named.filter(name => !headings.has(name))).toStrictEqual([]);
});

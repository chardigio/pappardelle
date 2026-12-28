import path from 'node:path';
import {test, expect} from 'bun:test';

const skills = path.join(import.meta.dir, '..', 'plugins/pappardelle/skills');

const readSkill = async (name: string) =>
	Bun.file(path.join(skills, name, 'SKILL.md')).text();

// The station-chef skill names the sous-chef skill's sections instead of copying
// their routines, so a heading renamed there would leave a station chef following
// a section that no longer exists.
test('every sous-chef section the station-chef skill names exists', async () => {
	const [sousChef, stationChef] = await Promise.all([
		readSkill('sous-chef'),
		readSkill('station-chef'),
	]);
	const headings = new Set(
		[...sousChef.matchAll(/^## (.+)$/gm)].map(match => match[1]!),
	);
	const named = [
		...stationChef.matchAll(/\[([^\]]+)]\(\.\.\/sous-chef\/SKILL\.md\)/g),
	].map(match => match[1]!);

	expect(named).not.toStrictEqual([]);
	expect(named.filter(name => !headings.has(name))).toStrictEqual([]);
});

import {test, expect} from 'bun:test';
import {invocationsOf} from './shell-walk.ts';

function read(command: string) {
	const reading = invocationsOf(command, {cwd: ['/w'], tempDir: '/tmp'});
	if (reading.kind === 'unreadable') throw new Error(reading.reason);
	return reading.invocations;
}

/** What the last word of each `rm` can be, and where it can run. */
function targets(command: string) {
	return read(command)
		.filter(
			({words, dropped}) => words[0]?.spelled === 'rm' && dropped.length === 0,
		)
		.map(({words}) => words.at(-1)!.values);
}

const places = (command: string) => read(command).at(-1)!.cwd;

test('a word is every string the paths to it allow', () => {
	expect(targets('D=/a; rm $D/x')).toStrictEqual([['/a/x']]);
	expect(targets('D=/a; if b; then D=/c; fi; rm $D')).toStrictEqual([
		['/c', '/a'],
	]);
	expect(targets('D=/a && E=$D/b && rm "$E"/{c,d}')).toStrictEqual([
		['/a/b/c', '/a/b/d'],
	]);
	expect(targets('for D in /a /b; do rm $D; done')).toStrictEqual([
		['/a', '/b'],
	]);
	expect(targets('for D in /a/*; do rm $D; done')).toStrictEqual([null]);
	// The shell expands $D before the assignment in front of rm.
	expect(targets('D=/a; D=/b rm $D')).toStrictEqual([['/a']]);
	// bash splits this into two words.
	expect(targets('D="/a /b"; rm $D')).toStrictEqual([null]);
	expect(targets('D="/a /b"; rm "$D"')).toStrictEqual([['/a /b']]);
});

test('a word that may be empty is read with it and without it', () => {
	const words = (command: string) =>
		read(command)
			.filter(({words}) => words[0]?.spelled === 'git')
			.map(({words}) => words.slice(1).map(({spelled}) => spelled));
	expect(words('E=; git $E push')).toStrictEqual([['', 'push'], ['push']]);
	expect(words('git $E push')).toStrictEqual([['$E', 'push'], ['push']]);
	expect(words('E=; git "$E" push')).toStrictEqual([['', 'push']]);
	expect(words('E=a; git $E push')).toStrictEqual([['a', 'push']]);
});

test('mktemp gives a new path when it works and nothing when it fails', () => {
	const made = '/tmp/tmp.XXXXXXXXXX';
	expect(targets('D=$(mktemp -d); rm $D/x')).toStrictEqual([
		[`${made}/x`, '/x'],
	]);
	expect(targets('D=$(mktemp -d) && rm $D/x')).toStrictEqual([[`${made}/x`]]);
	expect(targets('D=$(mktemp -d) || exit; rm $D/x')).toStrictEqual([
		[`${made}/x`],
	]);
	expect(targets('if ! D=$(mktemp -d); then rm $D/x; fi')).toStrictEqual([
		['/x'],
	]);
	expect(targets('D=$(mktemp -d -p /b n.XXX) && rm $D')).toStrictEqual([
		['/b/n.XXX'],
	]);
	expect(targets('TMPDIR=/b; D=$(mktemp -d) && rm $D')).toStrictEqual([
		['/b/tmp.XXXXXXXXXX'],
	]);
});

test('a loop is followed until nothing changes, or forgotten', () => {
	expect(
		targets('D=/a; while b; do rm $D; D=/c; done; rm $D').at(-1),
	).toStrictEqual(['/a', '/c']);
	expect(targets('D=/a; while b; do D=$D/c; done; rm $D')).toStrictEqual([
		null,
	]);
	expect(
		targets('D=/a; for i in 1 2; do D=/b; break; D=/c; done; rm $D'),
	).toStrictEqual([['/a', '/b']]);
});

test('a function runs with what is set at each call', () => {
	expect(targets('f() { rm $D; }; D=/a; f; D=/b; f')).toStrictEqual([
		['/a'],
		['/b'],
	]);
	expect(targets('f() { D=/b; return; D=/c; }; D=/a; f; rm $D')).toStrictEqual([
		['/a', '/b'],
	]);
	expect(targets('D=/a; f() { rm $D; }')).toStrictEqual([null]);
});

test('a trap can run in every state from where it is set', () => {
	expect(targets("D=/a; trap 'rm $D' EXIT")).toStrictEqual([['/a']]);
	expect(targets("D=/a; trap -- 'rm $D' EXIT; D=/b")).toStrictEqual([
		['/a', '/b'],
	]);
	// The second mktemp can fail after the first set the trap.
	expect(
		targets(
			"for i in 1 2; do D=$(mktemp -d) || exit; trap 'rm $D/x' EXIT; done",
		),
	).toStrictEqual([null]);
	expect(targets("(D=/a; trap 'rm $D' EXIT); D=/b")).toStrictEqual([['/a']]);
});

test('the directory is each one the shell may be in', () => {
	expect(places('cd /a && ls')).toStrictEqual(['/a']);
	expect(places('chdir /a && ls')).toStrictEqual(['/a']);
	expect(places('cd b; ls')).toStrictEqual(['/w/b', '/w']);
	expect(places('(cd /a); ls')).toStrictEqual(['/w']);
	for (const command of [
		'cd "$A" && ls',
		'cd - && ls',
		'cd .. && ls',
		'pushd /a && ls',
		'. ./env.sh; ls',
	])
		expect(places(command), command).toBeNull();
});

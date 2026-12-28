import {afterEach, expect, test} from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {unreachable} from '../test/helpers/unreachable.ts';
import {fileConfigSource, openConfig} from './config-repository.ts';
import {writeConfigFilesAtomically} from './config-write.ts';
import {runPartnerCommand, type PartnerCommandDeps} from './partner-command.ts';

const PROJECT = `# shared settings
version: 1 # schema
profiles:
  default:
    display_name: Default
agent_profiles:
  codex:
    command: codex
`;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		fs.rmSync(dir, {recursive: true, force: true});
});

/** A main checkout and a home folder with the given config files. */
function checkout(files: {home?: string; project?: string; local?: string}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'partner-command-'));
	dirs.push(root);
	const main = path.join(root, 'main');
	const home = path.join(root, 'home');
	fs.mkdirSync(main);
	fs.mkdirSync(home);
	if (files.home !== undefined)
		fs.writeFileSync(path.join(home, '.pappardelle.yml'), files.home);
	if (files.project !== undefined)
		fs.writeFileSync(path.join(main, '.pappardelle.yml'), files.project);
	if (files.local !== undefined)
		fs.writeFileSync(path.join(main, '.pappardelle.local.yml'), files.local);
	return {main, home};
}

async function run(
	where: {main: string; home: string},
	argv: string[],
	dryRun: PartnerCommandDeps['dryRun'] = async () => unreachable('dryRun'),
) {
	const repository = await openConfig(
		fileConfigSource({
			paths: {
				homeConfigDir: where.home,
				projectDir: where.main,
				fallbackProjectDir: () => where.main,
			},
		}),
	);
	const out: string[] = [];
	const err: string[] = [];
	const code = await runPartnerCommand(argv, {
		read: async () => repository.refresh(),
		mainRoot: where.main,
		write: writeConfigFilesAtomically,
		dryRun,
		out: text => out.push(text),
		err: text => err.push(text),
	});
	return {code, out: out.join('\n'), err: err.join('\n')};
}

const read = (file: string) => fs.readFileSync(file, 'utf8');

test('add creates the local file in the main checkout when there is none', async () => {
	const where = checkout({project: PROJECT});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=local',
		'--description=Answers the team chat',
		'--agent-profile=codex',
		'--initialization-command=/bot-start',
	]);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.local.yml'))).toBe(
		'agents:\n  bot:\n    description: Answers the team chat\n    agent_profile: codex\n    initialization_command: /bot-start\n',
	);
	expect(read(path.join(where.main, '.pappardelle.yml'))).toBe(PROJECT);
});

test('add replaces an entry in place and keeps the rest of the file and its comments', async () => {
	const where = checkout({
		project: `${PROJECT}agents:\n  bot:\n    description: Old role\n    emoji: '🐴'\n  other:\n    description: Stays\n`,
	});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=New role',
	]);
	expect(result.code).toBe(0);
	expect(result.out).toContain('Replaced partner bot');
	expect(read(path.join(where.main, '.pappardelle.yml'))).toBe(
		`${PROJECT}agents:\n  bot:\n    description: New role\n  other:\n    description: Stays\n`,
	);
});

test('add replacing an entry keeps what is written by hand', async () => {
	const byHand =
		'    instructions_file: agents/bot.md\n    automations:\n      - name: poll\n        run: scripts/poll.py\n        every: 5m\n';
	const where = checkout({
		project: `${PROJECT}agents:\n  bot:\n    description: Old role\n${byHand}`,
	});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=New role',
	]);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.yml'))).toBe(
		`${PROJECT}agents:\n  bot:\n    description: New role\n${byHand}`,
	);
});

test('add replacing a launched partner with an attach one drops the instructions file, which it cannot have', async () => {
	const where = checkout({
		project: `${PROJECT}agents:\n  bot:\n    instructions_file: bot.md\n`,
	});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=Chat bot',
		'--attach-socket=bot',
		'--attach-session=bot',
	]);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.yml'))).not.toContain(
		'instructions_file',
	);
});

test('add refuses a name another config file defines, since the files merge', async () => {
	const local = 'agents:\n  bot:\n    description: Mine\n';
	const where = checkout({project: PROJECT, local});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=Shared',
	]);
	expect(result.code).toBe(1);
	expect(result.err).toContain('.pappardelle.local.yml');
	expect(read(path.join(where.main, '.pappardelle.yml'))).toBe(PROJECT);
});

test('add writes nothing when the config would not load', async () => {
	const where = checkout({project: PROJECT});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=Bot',
		'--agent-profile=nope',
	]);
	expect(result.code).toBe(1);
	expect(result.err).toContain('agent profile "nope" not found');
	expect(read(path.join(where.main, '.pappardelle.yml'))).toBe(PROJECT);
});

test('add refuses a name that could read as an issue key or main', async () => {
	const where = checkout({project: PROJECT});
	for (const name of ['STA-1', 'main']) {
		const result = await run(where, [
			'add',
			name,
			'--layer=local',
			'--description=Bot',
		]);
		expect(result.code).toBe(1);
	}

	expect(fs.existsSync(path.join(where.main, '.pappardelle.local.yml'))).toBe(
		false,
	);
});

test('add refuses the project file when the checkout has none', async () => {
	const where = checkout({});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=Bot',
	]);
	expect(result.code).toBe(1);
	expect(fs.existsSync(path.join(where.main, '.pappardelle.yml'))).toBe(false);
});

test('add writes a symlinked config at its target and keeps the link', async () => {
	const where = checkout({});
	const target = path.join(where.home, 'dotfiles-pappardelle.yml');
	fs.writeFileSync(target, PROJECT);
	const link = path.join(where.main, '.pappardelle.yml');
	fs.symlinkSync(target, link);
	const result = await run(where, [
		'add',
		'bot',
		'--layer=project',
		'--description=Bot',
	]);
	expect(result.code).toBe(0);
	expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
	expect(read(target)).toContain('description: Bot');
});

test('a description that starts with a dash stays a value', async () => {
	const where = checkout({project: PROJECT});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=local',
		'--description=--watches the queue',
	]);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.local.yml'))).toContain(
		'description: --watches the queue',
	);
});

test('add writes an attach partner with its attach map', async () => {
	const where = checkout({project: PROJECT});
	const result = await run(where, [
		'add',
		'trot',
		'--layer=local',
		'--description=iMessage bot',
		'--attach-socket=trot',
		'--attach-session=main',
		'--attach-resize',
	]);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.local.yml'))).toBe(
		'agents:\n  trot:\n    description: iMessage bot\n    attach:\n      socket: trot\n      session: main\n      resize: true\n',
	);
});

test('add refuses a first prompt for an attach partner, which Pappardelle never launches', async () => {
	const where = checkout({project: PROJECT});
	const result = await run(where, [
		'add',
		'trot',
		'--layer=local',
		'--description=iMessage bot',
		'--attach-socket=trot',
		'--attach-session=main',
		'--initialization-command=hi',
	]);
	expect(result.code).toBe(1);
	expect(result.err).toContain(
		'agents.trot.initialization_command: does not apply to an attach agent',
	);
});

test('remove takes the partner out of every repo file that has it and drops an emptied agents:', async () => {
	const where = checkout({
		project: `${PROJECT}agents:\n  bot:\n    description: Shared\n  other:\n    description: Stays\n`,
		local: '# mine\nagents:\n  bot:\n    emoji: x\n',
	});
	const result = await run(where, ['remove', 'bot']);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.yml'))).toBe(
		`${PROJECT}agents:\n  other:\n    description: Stays\n`,
	);
	expect(read(path.join(where.main, '.pappardelle.local.yml'))).toBe('');
});

test('remove refuses a partner only the home file defines, which every repo reads', async () => {
	const home = 'agents:\n  bot:\n    description: Everywhere\n';
	const where = checkout({home, project: PROJECT});
	const result = await run(where, ['remove', 'bot']);
	expect(result.code).toBe(1);
	expect(result.err).toContain('~/.pappardelle/.pappardelle.yml');
	expect(read(path.join(where.home, '.pappardelle.yml'))).toBe(home);
});

test('remove says so for a name that is no partner', async () => {
	const where = checkout({project: PROJECT});
	const result = await run(where, ['remove', 'bot']);
	expect(result.code).toBe(1);
});

test('add fills an agents: left with nothing under it, and refuses one that is no map', async () => {
	const where = checkout({project: PROJECT, local: 'agents:\n  # none yet\n'});
	const result = await run(where, [
		'add',
		'bot',
		'--layer=local',
		'--description=Bot',
	]);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.local.yml'))).toContain(
		'  bot:\n    description: Bot',
	);

	const list = checkout({project: PROJECT, local: 'agents: []\n'});
	const refused = await run(list, [
		'add',
		'bot',
		'--layer=local',
		'--description=Bot',
	]);
	expect(refused.code).toBe(1);
	expect(read(path.join(list.main, '.pappardelle.local.yml'))).toBe(
		'agents: []\n',
	);
});

test('remove says the partner stays when the home file still defines it', async () => {
	const where = checkout({
		home: 'agents:\n  bot:\n    description: Everywhere\n',
		project: PROJECT,
		local: 'agents:\n  bot:\n    emoji: x\n',
	});
	const result = await run(where, ['remove', 'bot']);
	expect(result.code).toBe(0);
	expect(result.out).toContain('still defines it');
});

test('after --, a dash word is a name, refused as one, not read as --help', async () => {
	const where = checkout({project: PROJECT});
	const added = await run(where, [
		'add',
		'--layer=local',
		'--description=Bot',
		'--',
		'-h',
	]);
	expect(added.code).toBe(1);
	expect(added.err).toContain("can't be a partner's name");
	const removed = await run(where, ['remove', '--', '--help']);
	expect(removed.code).toBe(1);
	expect(removed.err).toContain('is not a partner agent');
});

test('remove keeps the comments of a file left with other entries', async () => {
	const where = checkout({
		project: PROJECT,
		local:
			'# my partners\nagents:\n  # the reviewer\n  rev:\n    description: Reviews\n  bot:\n    description: Bot\n',
	});
	const result = await run(where, ['remove', 'bot']);
	expect(result.code).toBe(0);
	expect(read(path.join(where.main, '.pappardelle.local.yml'))).toBe(
		'# my partners\nagents:\n  # the reviewer\n  rev:\n    description: Reviews\n',
	);
});

test('dry-run runs the automation the config names, and refuses what it does not', async () => {
	const where = checkout({
		project: `${PROJECT}agents:
  bot:
    automations:
      - name: poll
        run: scripts/poll.py
        ignore: ['^bot: ']
      - name: digest
        run: scripts/digest.py
        every: 1h
  quiet: {}
`,
	});
	const ran: unknown[] = [];
	const dryRun = async (...args: Parameters<PartnerCommandDeps['dryRun']>) => {
		ran.push([args[0].name, args[1], args[2]]);
		return 1;
	};

	const result = await run(where, ['dry-run', 'bot', 'poll'], dryRun);
	expect(result.code).toBe(1);
	expect(ran).toEqual([
		['bot', {name: 'poll', run: 'scripts/poll.py', ignore: ['^bot: ']}, 30_000],
	]);

	const refused = async (...args: string[]) => {
		const {code, err} = await run(where, ['dry-run', ...args]);
		return {code, err};
	};

	expect(await refused('nobody', 'poll')).toEqual({
		code: 1,
		err: 'nobody is not a partner agent in agents:',
	});
	expect(await refused('bot', 'feed')).toEqual({
		code: 1,
		err: 'bot has no automation feed; it has poll, digest',
	});
	expect(await refused('quiet', 'poll')).toEqual({
		code: 1,
		err: 'quiet has no automations',
	});
	const usage = await Promise.all([
		refused('bot'),
		refused('bot', 'poll', '--for=soon'),
		refused('bot', 'digest', '--for=5m'),
	]);
	expect(usage.map(({code}) => code)).toEqual([2, 2, 2]);
});

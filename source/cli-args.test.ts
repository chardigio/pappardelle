import {test, expect} from 'bun:test';
import {
	CLI_HELP,
	CliUsageError,
	parseCli,
	parseSendArgs,
	subcommandGate,
	unexpectedSubcommandArgs,
} from './cli-args.ts';

test('--restart-tuis is unset unless passed, so update can ask on a TTY', () => {
	expect(parseCli(['update']).flags.restartTuis).toBe(undefined);
	expect(parseCli(['update', '--restart-tuis']).flags.restartTuis).toBe(true);
	expect(parseCli(['update', '--no-restart-tuis']).flags.restartTuis).toBe(
		false,
	);
});

test('--layout still defaults on', () => {
	expect(parseCli([]).flags.layout).toBe(true);
	expect(parseCli(['--no-layout']).flags.layout).toBe(false);
});

test("--help on close, restart or update prints that command's help and runs nothing", () => {
	for (const argv of [
		['close', '--help'],
		['close', 'STA-1', '--yes', '-h'],
		['restart', '--help'],
		['restart', '--hard', '--yes', '-h'],
		['update', '--help'],
	]) {
		const gate = subcommandGate(argv);
		expect(gate.action).toBe('help');
		if (gate.action === 'help') {
			expect(gate.text.includes(`$ pappardelle ${argv[0]}`)).toBe(true);
		}
	}
});

test('plugin install answers --help and rejects flags instead of installing', () => {
	const help = subcommandGate(['plugin', 'install', '--help']);
	expect(help.action).toBe('help');
	if (help.action === 'help') {
		expect(help.text.includes('$ pappardelle plugin install')).toBe(true);
	}

	expect(subcommandGate(['plugin', 'install', '--yes'])).toStrictEqual({
		action: 'reject',
		message:
			'Unknown flag --yes for pappardelle plugin install\nUsage: pappardelle plugin install\nRun pappardelle plugin install --help for details',
	});
});

test('close, restart and update reject flags that are not theirs', () => {
	const usages: Record<'close' | 'restart' | 'update', string> = {
		close: 'Usage: pappardelle close <issue-key> [--yes]',
		restart: 'Usage: pappardelle restart [--hard [--yes]]',
		update: 'Usage: pappardelle update [--restart-tuis | --no-restart-tuis]',
	};
	for (const [argv, flag] of [
		[['close', 'STA-1', '--bogus'], '--bogus'],
		[['close', 'STA-1', '--hard'], '--hard'],
		[['restart', '--bogus'], '--bogus'],
		[['restart', '--restart-tuis'], '--restart-tuis'],
		[['update', '--hard'], '--hard'],
		[['update', '--restart-tuis', '--no-layout'], '--no-layout'],
	] as const) {
		const gate = subcommandGate(argv);
		expect(gate.action).toBe('reject');
		if (gate.action === 'reject') {
			expect(gate.message.split('\n')).toStrictEqual([
				`Unknown flag ${flag} for pappardelle ${argv[0]}`,
				usages[argv[0]],
				`Run pappardelle ${argv[0]} --help for details`,
			]);
		}
	}
});

test('update rejects asking to both restart and leave TUIs', () => {
	const gate = subcommandGate([
		'update',
		'--restart-tuis',
		'--no-restart-tuis',
	]);
	expect(gate.action).toBe('reject');
});

test('unexpectedSubcommandArgs rejects extra positional words on restart and update', () => {
	expect(unexpectedSubcommandArgs(['restart', 'extra'])).toBe(
		'Unknown command pappardelle restart extra\nUsage: pappardelle restart [--hard [--yes]]',
	);
	expect(unexpectedSubcommandArgs(['update', 'extra'])).toBe(
		'Unknown command pappardelle update extra\nUsage: pappardelle update [--restart-tuis | --no-restart-tuis]',
	);
	expect(unexpectedSubcommandArgs(['restart'])).toBe(null);
	expect(unexpectedSubcommandArgs(['update'])).toBe(null);
	expect(unexpectedSubcommandArgs(['close', 'STA-1'])).toBe(null);
});

test('plugin commands other than install are rejected, not run as a prompt', () => {
	for (const argv of [
		['plugin'],
		['plugin', 'instal'],
		['plugin', 'uninstall'],
		['plugin', 'install', 'extra'],
	]) {
		expect(subcommandGate(argv)).toStrictEqual({
			action: 'reject',
			message: `Unknown command pappardelle ${argv.join(' ')}\nUsage: pappardelle plugin install`,
		});
	}

	expect(subcommandGate(['plugin', '--help']).action).toBe('help');
});

test('known flags and every other command pass through', () => {
	for (const argv of [
		['close', 'STA-1'],
		['close', 'STA-1', '--yes'],
		['close', 'STA-1', '--yes', '--teardown-only'],
		['restart'],
		['restart', '--hard', '--yes'],
		['update', '--restart-tuis'],
		['update', '--no-restart-tuis'],
		[],
		['--no-layout'],
		['fix the --verbose flag'],
		['send', 'STA-1', '--help'],
		['plugin', 'install'],
	]) {
		expect(subcommandGate(argv)).toStrictEqual({action: 'run'});
	}
});

test('send takes everything after the key as the text, flags included', () => {
	expect(parseSendArgs(['send', 'STE-1', 'hi', '-x', 'there'])).toStrictEqual({
		key: 'STE-1',
		text: 'hi -x there',
		keys: [],
		force: false,
	});
	expect(parseSendArgs(['send', 'STE-1', '--help'])).toStrictEqual({
		key: 'STE-1',
		text: '--help',
		keys: [],
		force: false,
	});
	expect(parseSendArgs(['send', 'STE-1', '-x'])).toStrictEqual({
		key: 'STE-1',
		text: '-x',
		keys: [],
		force: false,
	});
	expect(
		parseSendArgs(['--no-layout', 'send', 'STE-1', '--yes']),
	).toStrictEqual({
		key: 'STE-1',
		text: '--yes',
		keys: [],
		force: false,
	});
});

test('send takes --keys and --force only right after the key', () => {
	expect(
		parseSendArgs(['send', 'STE-1', '--keys', 'Escape', '--keys=S-Tab']),
	).toStrictEqual({
		key: 'STE-1',
		text: '',
		keys: ['Escape', 'S-Tab'],
		force: false,
	});
	expect(
		parseSendArgs(['send', 'STE-1', 'use', '--keys', 'Escape']),
	).toStrictEqual({
		key: 'STE-1',
		text: 'use --keys Escape',
		keys: [],
		force: false,
	});
});

test('send without text leaves it empty so stdin is read', () => {
	expect(parseSendArgs(['send', 'STE-1'])).toStrictEqual({
		key: 'STE-1',
		text: '',
		keys: [],
		force: false,
	});
});

test('send with a flag where the key goes has no key, so usage is printed', () => {
	expect(parseSendArgs(['send', '--help']).key).toBe(undefined);
	expect(parseSendArgs(['send']).key).toBe(undefined);
});

test('--resume accepts either position without consuming the input', () => {
	for (const argv of [
		['--resume', 'STE-20'],
		['STE-20', '--resume'],
	]) {
		const cli = parseCli(argv);
		expect(cli.flags.resume).toBe(true);
		expect(cli.input).toStrictEqual(['STE-20']);
	}

	expect(parseCli(['STE-20']).flags.resume).toBe(undefined);
	expect(parseCli(['STE-20', '--no-resume']).flags.resume).toBe(false);
	expect(parseCli(['--resume', 'fix auth bug']).input).toStrictEqual([
		'fix auth bug',
	]);
});

test('--profile preserves its name and positional input in either order', () => {
	for (const argv of [
		['--profile', 'mobile', 'STE-20'],
		['STE-20', '--profile', 'mobile'],
	]) {
		const cli = parseCli(argv);
		expect(cli.flags.profile).toBe('mobile');
		expect(cli.input).toStrictEqual(['STE-20']);
	}
	expect(parseCli(['--profile', '123', 'STE-20']).flags.profile).toBe('123');
	expect(parseCli(['STE-20']).flags.profile).toBe(undefined);
});

test('close --help documents --yes but not the internal --teardown-only', () => {
	const gate = subcommandGate(['close', '--help']);
	expect(gate.action).toBe('help');
	if (gate.action === 'help') {
		expect(gate.text.includes('--yes')).toBe(true);
		expect(gate.text.includes('--teardown-only')).toBe(false);
	}

	expect(CLI_HELP.includes('--teardown-only')).toBe(false);
	expect(
		parseCli(['close', 'STA-1', '--teardown-only']).flags.teardownOnly,
	).toBe(true);
});

test("send's text never reaches the top-level flag checks", () => {
	const cli = parseCli(['send', 'STA-1', 'run with', '--profile']);
	expect(cli.flags.profile).toBe(undefined);
	expect(cli.input).toStrictEqual(['send']);
});

test('mcp answers --help and rejects flags it does not know', () => {
	expect(subcommandGate(['mcp']).action).toBe('run');
	expect(subcommandGate(['mcp', '--help']).action).toBe('help');
	expect(subcommandGate(['mcp', '--nope']).action).toBe('reject');
	expect(subcommandGate(['mcp', 'install']).action).toBe('run');
	expect(subcommandGate(['mcp', 'nope']).action).toBe('reject');
});

test('a --force after the text is the flag, not part of the message', () => {
	expect(
		parseSendArgs(['send', 'STE-1', 'hello', 'there', '--force']),
	).toStrictEqual({
		key: 'STE-1',
		text: 'hello there',
		keys: [],
		force: true,
	});
});

test('a --force inside the message stays text', () => {
	expect(
		parseSendArgs(['send', 'STE-1', 'why', '--force', 'is', 'risky']),
	).toMatchObject({
		text: 'why --force is risky',
		force: false,
	});
});

test('a prompt keeps its flag-shaped words after its first word, and a quoted one that starts with -', () => {
	expect(
		parseCli(['--yes', 'fix', 'the', '-x', '--dash-y', 'thing']).input.join(
			' ',
		),
	).toBe('fix the -x --dash-y thing');
	const quoted = parseCli(['--yes', '-starts with dash']);
	expect(quoted.input).toStrictEqual(['-starts with dash']);
	expect(quoted.flags.yes).toBe(true);
	// Pappardelle's own flags still count after the input.
	expect(parseCli(['fix', 'it', '--yes']).flags.yes).toBe(true);
	expect(parseCli(['STE-20', '-h']).flags.help).toBe(true);
});

test('an unknown flag before the input and a flag given twice are usage errors', () => {
	expect(() => parseCli(['--cwd=/does/not/exist', 'fix it'])).toThrow(
		new CliUsageError('Unknown flag --cwd\nRun pappardelle --help for usage'),
	);
	expect(() => parseCli(['--turns', '1', '--turns', '2', 'x'])).toThrow(
		CliUsageError,
	);
});

test('a flag Pappardelle does not know is a usage error before the input, and text after it', () => {
	for (const argv of [
		['--verbose', 'fix', 'bug'],
		['-x', 'STA-1', 'more'],
		['-abc', 'STA-1', 'more'],
		['--verbose=1', 'fix'],
		['-x=v', 'fix'],
		['-n5', 'fix'],
		['--no-verbose', 'fix'],
		['-xh'],
	]) {
		expect(() => parseCli(argv)).toThrow(CliUsageError);
	}

	const cli = parseCli(['fix', '--verbose', 'flag', '-x', '--yes']);
	expect(cli.input).toStrictEqual(['fix', '--verbose', 'flag', '-x']);
	expect(cli.flags.yes).toBe(true);
});

test('a prompt keeps its dashes when quoted, after --, or as a negative number', () => {
	expect(parseCli(['--yes', 'fix the --verbose flag']).input).toStrictEqual([
		'fix the --verbose flag',
	]);
	expect(parseCli(['--yes', '--', '--yes', 'fix']).input).toStrictEqual([
		'--yes',
		'fix',
	]);
	expect(parseCli(['--yes', '-5', 'offset', '-.5', '---']).input).toStrictEqual(
		['-5', 'offset', '-.5', '---'],
	);
});

test('boolean flags take on/off spellings and leave other words to the prompt', () => {
	for (const [argv, yes, input] of [
		[['--yes', 'STA-1'], true, ['STA-1']],
		[['--yes', 'false', 'STA-1'], false, ['STA-1']],
		[['--yes', 'true', 'STA-1'], true, ['STA-1']],
		[['--yes=false', 'STA-1'], false, ['STA-1']],
		[['--yes=no', 'STA-1'], false, ['STA-1']],
		[['--no-yes', 'STA-1'], false, ['STA-1']],
	] as const) {
		const cli = parseCli(argv);
		expect(cli.flags.yes).toBe(yes);
		expect(cli.input).toStrictEqual([...input]);
	}
});

test('a value flag followed by another flag is empty, so its usage check fires', () => {
	const cli = parseCli(['--profile', '--yes', 'STA-1']);
	expect(cli.flags.profile).toBe('');
	expect(cli.flags.yes).toBe(true);
	expect(cli.input).toStrictEqual(['STA-1']);
	expect(parseCli(['--agent-profile=', 'STA-1']).flags.agentProfile).toBe('');
});

test('camelCase spellings are the same flags', () => {
	expect(parseCli(['--agentProfile', 'codex', 'STA-1']).flags).toMatchObject({
		agentProfile: 'codex',
	});
	expect(parseCli(['--teardownOnly']).flags.teardownOnly).toBe(true);
	expect(parseCli(['--restartTuis']).flags.restartTuis).toBe(true);
});

test('--turns is a number', () => {
	expect(parseCli(['read', 'STA-1', '--turns', '3']).flags.turns).toBe(3);
	expect(parseCli(['read', 'STA-1', '--turns=3']).flags.turns).toBe(3);
	expect(parseCli(['read', 'STA-1', '--turns']).flags.turns).toBe(undefined);
	expect(
		parseCli(['read', 'STA-1', '--turns', '5', '--turns', '1']).flags.turns,
	).toBe(6);
});

test('a value flag given twice is an error', () => {
	expect(() => parseCli(['--profile', 'a', '--profile', 'b', 'STA-1'])).toThrow(
		'The flag --profile can only be set once.',
	);
	expect(() => parseCli(['--agent-profile=a', '--agent-profile=b'])).toThrow(
		'The flag --agentProfile can only be set once.',
	);
	expect(parseCli(['--yes', '--yes', 'STA-1']).flags.yes).toBe(true);
});

test('--help, -h and --h ask for help anywhere, unless given a false value', () => {
	for (const argv of [
		['--help'],
		['-h'],
		['--h'],
		['STA-1', '-h'],
		['--help', 'list'],
		['--help', '--help='],
	]) {
		expect(parseCli(argv).flags.help).toBe(true);
	}

	for (const argv of [
		['--help', '0'],
		['--help='],
		['-h=0'],
		['--no-help'],
		['send', 'STA-1', '--help'],
	]) {
		expect(parseCli(argv).flags.help).toBe(false);
	}
});

test('--version asks for the version only on its own', () => {
	expect(parseCli(['--version']).flags.version).toBe(true);
	expect(parseCli(['--version', 'STA-1']).flags.version).toBe(false);
	expect(parseCli(['--version=true']).flags.version).toBe(false);
});

test('--help after send is text for the agent, wherever send starts', () => {
	expect(parseCli(['--yes', 'send', 'STA-1', '--help']).flags.help).toBe(false);
	expect(parseCli(['--no-layout', 'send', 'STA-1', '-h']).flags.help).toBe(
		false,
	);
});

test('a short group ending in = or a symbol still takes the next word', () => {
	expect(parseCli(['-h=']).flags.help).toBe(true);
	for (const argv of [
		['-x=', 'fix'],
		['-x+', 'fix'],
		['-ab=', 'fix'],
	]) {
		expect(parseCli(argv).input).toStrictEqual([]);
	}
});

test('an --flag=value loses one pair of quotes around the value', () => {
	expect(parseCli(['--profile="mobile"', 'STA-1']).flags.profile).toBe(
		'mobile',
	);
	expect(parseCli(["--profile='mobile'", 'STA-1']).flags.profile).toBe(
		'mobile',
	);
	expect(parseCli(['--profile', '"mobile"', 'STA-1']).flags.profile).toBe(
		'"mobile"',
	);
	expect(parseCli(['--help="0"']).flags.help).toBe(false);
	expect(parseCli(['--help="']).flags.help).toBe(true);
});

test('a help value of 0 turns help off, but 00 and 0e5 are not numbers', () => {
	expect(parseCli(['--help', '0x0']).flags.help).toBe(false);
	expect(parseCli(['--help', '00']).flags.help).toBe(true);
	expect(parseCli(['--help=0e5']).flags.help).toBe(true);
});

test('camelCase spellings take values the way their flag does', () => {
	expect(parseCli(['--agentProfile']).flags.agentProfile).toBe('');
	const cli = parseCli(['--restartTuis', 'fix']);
	expect(cli.flags.restartTuis).toBe(true);
	expect(cli.input).toStrictEqual(['fix']);
});

test('-- ends flags even right after a short flag', () => {
	const cli = parseCli(['-x', '--', '--yes', 'fix']);
	expect(cli.flags.yes).toBe(undefined);
	expect(cli.input).toStrictEqual(['--yes', 'fix']);
});

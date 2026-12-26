// The links a command makes, or may make, as it runs: the gate places a path
// on the disk as it is before the command, where they don't exist yet. Every
// link counts wherever in the command it is made, since a loop, a trap or a
// background job can run a later line first.

import path from 'node:path';
import {
	gitSubcommand,
	programName,
	resolveReal,
	type ApprovalPolicy,
} from './approve-rules.ts';
import type {ExpandedWord, Values} from './shell-walk.ts';

/** What a command puts at a path. */
type Made = {
	at: string;
	/** Another entry says the same of a path this one is in. */
	twin?: boolean;
} & (
	| {kind: 'link'; to: string | null}
	/** What is at a path, or only what is in it, with its links kept. */
	| {kind: 'copy'; from: string; contents?: boolean}
	/**
	 * Files in a directory whose names aren't known. The directories in `inUse`
	 * and the way to them stay directories.
	 */
	| {kind: 'unpacked'; inUse: Values}
);

/** A link that a path goes through. */
type Passed = {
	/** What put it there; none for a link that can be anywhere. */
	made?: Made;
	at: string;
	/** The path from there on; '' when the link is all of it. */
	rest: string;
	to: string | null;
};

/** How many ways a loop's cp $a $b can pair up before it is read in bulk. */
const MAX_PAIRS = 20;
/** Past either of these, the command can have made a link anywhere. */
const MAX_MADE = 500;
const MAX_SOURCES = 100;

const normal = (target: string) =>
	path.posix.normalize(target).replace(/(?<=.)\/+$/, '');
const isGlob = (target: string) => /[*?[]/.test(target);
/** dir/, . and .. name a directory, which a link is put into. */
const isDirectory = (target: string) => /(?:^|\/)\.{0,2}$/.test(target);
// macOS file systems ignore case.
const keyOf = (target: string) => target.toLowerCase().replace(/^\/$/, '');

/** A path and the directories on its way, from the top, which is ''. */
const wayTo = (target: string): string[] =>
	target === '/'
		? ['']
		: target
				.split('/')
				.map((_, index, parts) => parts.slice(0, index + 1).join('/'));

/** Every link a command may make, and which paths go through one. */
export class WrittenLinks {
	private readonly made = new Map<string, Made>();
	/** What was made, by the path it was put at. */
	private readonly places = new Map<string, Made[]>();
	/** Whether a link can be anywhere, and whether the command names one. */
	private anywhere = false;
	private namedAnywhere = false;
	/** Whether everything made is known, so that paths can be judged. */
	private complete = false;
	/** Directories that only a link put right at them can replace. */
	private readonly kept = new Set<string>();
	private readonly copied = new Map<string, Promise<boolean>>();

	/**
	 * `start` is where the command begins: the worktree when no record says, as
	 * an agent's prompt nearly always does.
	 */
	constructor(
		private readonly policy: ApprovalPolicy,
		readonly start: Values,
	) {}

	get none(): boolean {
		return this.made.size === 0 && !this.anywhere;
	}

	/** Records the links a program and its arguments may make. */
	async add(words: readonly ExpandedWord[], cwd: Values) {
		if (this.complete) return;
		const made = await linksMade(words, cwd, this.policy);
		const [first, ...args] = words;
		this.record(
			made,
			/^(?:cp|ln)$/.test(linkMaker(first!.spelled)) &&
				args.some(word => SYMBOLIC.test(word.spelled)),
		);
	}

	/** Records that anything in `directories` may be a link. */
	addIn(directories: Values) {
		if (!this.complete) this.record(unpackedIn(directories, null));
	}

	/** Records that code may have made a link at any path. */
	addAnywhere() {
		if (!this.complete) this.record(null, true);
	}

	/** Reads what was recorded, once the whole command has been. */
	async finish() {
		const {worktree, roots, shared} = this.policy;
		for (const directory of [worktree, ...roots, ...shared])
			for (const place of await this.spellings(directory ?? '/'))
				for (const at of wayTo(place)) this.kept.add(keyOf(at));
		for (const made of this.made.values())
			for (const at of await this.spellings(made.at))
				this.places.set(keyOf(at), [...this.madeAt(at), {...made, at}]);
		this.complete = true;
		// What is put through one of these links can be anywhere.
		for (const made of this.made.values()) {
			if (this.namedAnywhere) break;
			if (made.twin) continue;
			const passed = await this.passed(made.at, true);
			const through = passed.some(
				each =>
					JSON.stringify({...each.made, at: made.at}) !== JSON.stringify(made),
			);
			this.anywhere ||= through;
			this.namedAnywhere ||= through && made.kind !== 'unpacked';
		}
	}

	/** The links on the way to `target`, and with `followLast` at it. */
	async passed(target: string, followLast: boolean): Promise<Passed[]> {
		if (!this.complete) return [];
		const passed: Passed[] = [];
		for (const spelled of await this.spellings(target)) {
			const way = wayTo(spelled);
			for (const at of followLast ? way : way.slice(0, -1)) {
				const rest = spelled.slice(at.length + 1);
				for (const made of this.madeAt(at))
					if (made.kind === 'link') passed.push({made, at, rest, to: made.to});
				for (const {made, source} of this.sourcesOf(at)) {
					const isLink = this.copied.get(source) ?? this.mayBeLink(source);
					this.copied.set(source, isLink);
					if (await isLink) passed.push({made, at, rest, to: null});
				}

				if (this.namedAnywhere && !this.kept.has(keyOf(at)))
					passed.push({at, rest, to: null});
			}
		}

		// l/.. is where l leads, not where l is.
		const up = /^(.*)\/\.\.(?:\/(.*))?$/.exec(target);
		if (up) {
			const [, before = '', rest = ''] = up;
			for (const each of await this.passed(before, true))
				passed.push({...each, rest, to: null});
		}

		return passed;
	}

	/**
	 * The last part of `target` that may be a link the command made. `named`:
	 * only where the command says it puts files, not where it may put them
	 * anywhere.
	 */
	async reach(
		target: string,
		followLast: boolean,
		{named = false} = {},
	): Promise<string | null> {
		const passed = await this.passed(target, followLast);
		if (passed.length > 0 || !this.complete) return passed.at(-1)?.at ?? null;
		for (const spelled of await this.spellings(target)) {
			const way = wayTo(spelled);
			const at = (followLast ? way : way.slice(0, -1)).findLast(each =>
				this.mayBeUnpacked(each, named),
			);
			if (at) return at;
		}

		return null;
	}

	private record(made: readonly Made[] | null, named = false): void {
		for (const each of made ?? []) {
			// The shell writes at what a glob matches.
			const known: Made = isGlob(each.at)
				? {
						kind: 'unpacked',
						at: wayTo(each.at).findLast(at => !isGlob(at)) || '/',
						inUse: null,
					}
				: each;
			if (this.made.size >= MAX_MADE) return this.record(null, true);
			this.made.set(JSON.stringify(known), known);
			this.anywhere ||= !known.at.startsWith('/');
		}

		this.anywhere ||= made === null;
		this.namedAnywhere ||= made === null && named;
	}

	private madeAt(at: string): readonly Made[] {
		return this.places.get(keyOf(at)) ?? [];
	}

	private mayBeUnpacked(at: string, named = false): boolean {
		const key = keyOf(at);
		if (this.kept.has(key)) return false;
		return (
			(this.anywhere && !named) ||
			wayTo(at)
				.slice(0, -1)
				.flatMap(directory => this.madeAt(directory))
				.some(
					made =>
						made.kind === 'unpacked' &&
						!made.inUse?.some(from => wayTo(keyOf(normal(from))).includes(key)),
				)
		);
	}

	/** Where the command copied what is at `at` from. */
	private sourcesOf(at: string): Array<{made: Made; source: string}> {
		return wayTo(at).flatMap(directory =>
			this.madeAt(directory).flatMap(made =>
				made.kind === 'copy' &&
				!(made.contents && keyOf(directory) === keyOf(at))
					? [{made, source: made.from + at.slice(directory.length)}]
					: [],
			),
		);
	}

	/** Whether `target`, or what the command copied there, may be a link. */
	private async mayBeLink(target: string): Promise<boolean> {
		const seen = new Set<string>();
		let sources = [target];
		// What a copy made can be copied again, once by each of the others.
		for (let round = 0; round <= this.made.size; round++) {
			const before: string[] = [];
			for (const source of sources) {
				if (seen.has(source)) continue;
				seen.add(source);
				if (seen.size > MAX_SOURCES || !source.startsWith('/')) return true;
				const place = await resolveReal(source, this.policy, false);
				if (place !== (await resolveReal(source, this.policy))) return true;
				for (const at of wayTo(source))
					if (
						this.mayBeUnpacked(at) ||
						this.madeAt(at).some(({kind}) => kind === 'link')
					)
						return true;
				before.push(...this.sourcesOf(source).map(each => each.source));
			}

			sources = before;
		}

		return false;
	}

	/** A path as written, and past the links that are on the disk already. */
	private async spellings(target: string): Promise<ReadonlySet<string>> {
		const written = normal(target);
		if (!written.startsWith('/')) return new Set([written]);
		return new Set([written, await resolveReal(written, this.policy, false)]);
	}
}

/** The directory a command runs in, as a word that names it. */
export const HERE: ExpandedWord = {
	source: '.',
	spelled: '.',
	values: ['.'],
	fromCommand: false,
	several: false,
};

/** Every path a word can be from `cwd`, relative where that isn't known. */
const pathsOf = ({values}: ExpandedWord, cwd: Values): Values =>
	values
		?.filter(value => value !== '')
		.flatMap(value =>
			value.startsWith('/')
				? [value]
				: (cwd?.map(from => `${from}/${value}`) ?? [value]),
		) ?? null;

/** The words with {a,b} as the words the shell makes of it. */
const separate = (words: readonly ExpandedWord[]): ExpandedWord[] =>
	words.flatMap(word =>
		word.several && word.values
			? word.values.map(value => ({
					...word,
					spelled: value,
					values: [value],
					several: isGlob(value),
				}))
			: [word],
	);

/** Whether a word is, or can be, an option that `option` matches. */
const mayBe = (word: ExpandedWord, option: RegExp): boolean =>
	word.values?.some(value => option.test(value)) ??
	(option.test(word.spelled) || word.spelled.startsWith('$'));
const isOption = ({spelled, values}: ExpandedWord) =>
	(values ?? [spelled]).some(value => /^-./.test(value));

/** What follows each option: -C dir, -Cdir, -xC dir, --directory=dir. */
export const valuesAfter = (
	args: readonly ExpandedWord[],
	option: RegExp,
): ExpandedWord[] =>
	args.flatMap((word, index) => {
		const length = option.exec(word.spelled)?.[0].length;
		if (!length) return [];
		if (length === word.spelled.length) return args.slice(index + 1, index + 2);
		const values = word.values?.map(value => value.slice(length)) ?? null;
		return [{...word, spelled: word.spelled.slice(length), values}];
	});

const unpackedIn = (directories: Values, inUse: Values): Made[] | null =>
	directories?.map(at => ({kind: 'unpacked', at, inUse})) ?? null;

/** What all of `made` made, or null when one of them can be anywhere. */
const together = (
	...made: ReadonlyArray<readonly Made[] | null>
): Made[] | null =>
	made.includes(null) ? null : made.flatMap(each => each ?? []);

const SUFFIX = /^(?:-[A-Za-z]*S|--suffix)$/;

/** What ln, cp and mv put at their last operand, or in the directory it is. */
function placed(
	args: readonly ExpandedWord[],
	cwd: Values,
	{
		links,
		into,
	}: {
		/** Links to the operands as written, or from where it runs, or copies. */
		links: 'written' | 'resolved' | null;
		into?: ExpandedWord | undefined;
	},
): Made[] | null {
	const operands = args.filter(
		(word, index) =>
			!isOption(word) &&
			word !== into &&
			!SUFFIX.test(args[index - 1]?.spelled ?? ''),
	);
	const last = operands.at(-1);
	if (!last) return [];
	// ln $ARGS can put one anywhere; ln x puts it here.
	if (!into && last.several && !last.values) return null;
	const alone = into !== undefined || operands.length === 1;
	const sources = alone ? operands : operands.slice(0, -1);
	const to = pathsOf(into ?? (alone ? HERE : last), cwd);
	const pairs = sources.map(
		({values}) => (values?.length ?? 1) * (to?.length ?? 1),
	);
	if (to && Math.max(...pairs) > MAX_PAIRS)
		return to.flatMap((at): Made[] => [
			{kind: 'link', at, to: null},
			{kind: 'unpacked', at, inUse: null, twin: true},
		]);
	return to
		? to.flatMap(at =>
				sources.flatMap((source): Made[] => {
					// Only a directory takes several. $X may be none, or an option.
					const inside =
						into !== undefined ||
						sources.filter(word => !word.several).length > 1 ||
						isDirectory(at);
					// A link holds its target as written.
					const names =
						links === 'written' ? source.values : pathsOf(source, cwd);
					if (!names || /^[^/]+:/.test(source.spelled))
						return [
							...(inside ? [] : [{kind: 'link', at, to: null} as const]),
							{kind: 'unpacked', at, inUse: null, twin: !inside},
						];
					return names.flatMap((name): Made[] => {
						const from = links ? name : normal(name);
						if (!links && isGlob(from))
							return isGlob(path.posix.dirname(from))
								? [{kind: 'unpacked', at, inUse: null}]
								: [
										{
											kind: 'copy',
											at,
											from: path.posix.dirname(from),
											contents: true,
										},
									];
						const put = links
							? ({kind: 'link', to: from} as const)
							: ({kind: 'copy', from} as const);
						const within = `${at}/${path.posix.basename(from)}`;
						if (!inside)
							return [
								{...put, at},
								{...put, at: within, twin: true},
							];
						// cp -a a/. b/ and rsync -a a/ b/ put what is in a there.
						return !links && isDirectory(name)
							? [
									{...put, at: within},
									{kind: 'copy', at, from, contents: true},
								]
							: [{...put, at: within}];
					});
				}),
			)
		: null;
}

/** The directory a git command runs in, or puts its files in. */
export function gitDirectory(
	words: readonly ExpandedWord[],
	cwd: Values,
): Values {
	const rest = gitSubcommand(words.map(word => word.spelled));
	const options = words.slice(1, words.length - rest.length);
	let from = cwd;
	for (const directory of [
		...valuesAfter(options, /^-C/),
		...valuesAfter(options, /^--work-tree(?:=|$)/),
	])
		from = pathsOf(directory, from);
	return from;
}

/** The files of the repository a directory is in. */
async function repository(
	cwd: Values,
	{worktree, realpath}: ApprovalPolicy,
): Promise<Made[] | null> {
	const tops: string[] = [];
	for (const from of cwd ?? []) {
		const start = normal(from);
		let top = '/';
		for (const at of wayTo(start)) {
			const found = await realpath(`${at}/.git`).catch(() => null);
			if (found) top = at;
		}

		tops.push(worktree && wayTo(start).includes(worktree) ? worktree : top);
	}

	return unpackedIn(cwd && tops, cwd);
}

// The git commands that can change which files are in the worktree, unless
// they are only asked to list, stage or start a branch.
const GIT_WRITES =
	/^(?:am|apply|bisect|checkout|cherry-pick|merge|pull|read-tree|rebase|reset|restore|revert|sparse-checkout|stash|submodule|subtree|switch)$/;
const GIT_LEAVES_FILES =
	/^(?:reset(?!.* --(?:hard|merge|keep)\b)|stash (?:list|show|drop|clear|create|store)\b|submodule (?:status|summary|foreach)\b|bisect log\b|apply (?!.*--apply).*--(?:check|stat|numstat|cached)\b|restore (?!.*(?:--worktree| -\w*W)).*--staged\b|(?:checkout|switch) (?:-q |--quiet )?(?:-[bBcC]|--create) \S+$)/;

/** Whether tar's arguments, in any of its styles, extract. */
export const extracts = (args: readonly ExpandedWord[]): boolean =>
	args.some(({spelled}, index) =>
		(index === 0
			? /^(?:-?[A-Za-z]*x[A-Za-z]*|--(?:ext\w*|get?))$/
			: /^(?:-[A-Za-z]*x[A-Za-z]*|--(?:ext\w*|get?))$/
		).test(spelled),
	);

/** gh pr checkout, gh -R o/r repo clone, gh issue develop 5 --checkout. */
const GH_CHECKOUT =
	/^(?:-\S+ (?:(?:\S+\/|\$)\S+ )?)*(?:\w+ (?:-\S+ (?:(?:\S+\/|\$)\S+ )?)*)?(?:checkout|clone|co|fork)\b|^(?:issue develop|repo create)\b.* --(?:checkout|clone)\b/;
/** The programs that unpack files, and the arguments they do it with. */
const UNPACKS: ReadonlyMap<string, RegExp> = new Map([
	['7z', /(?:^| )[ex] /],
	['7za', /(?:^| )[ex] /],
	['7zr', /(?:^| )[ex] /],
	['7zz', /(?:^| )[ex] /],
	['bsdtar', /./],
	['cpio', /./],
	['docker', /\bcp /],
	['gh', GH_CHECKOUT],
	['glab', GH_CHECKOUT],
	['patch', /^(?!.*--dry-run)/],
	['pax', /./],
	['podman', /\bcp /],
	['rename', /./],
	['tar', /./],
	['unar', /./],
	['unrar', /(?:^| )[ex] /],
	['unzip', /^(?!-[A-Za-z]*[lptvzZ])/],
]);
const INTO = /^(?:-[A-Za-z]*C|--directory)/;
const PLACES = new Set(['cp', 'ditto', 'link', 'ln', 'mv', 'rsync']);
// GNU's long options can be shortened: --sy, --ar.
const SYMBOLIC = /^(?:-[A-Za-z]*s|--sy)/;
/** Without one of these, cp and rsync put no link anywhere. */
const KEEPS_LINKS = /^(?:-[A-Za-z]*[adlPrR]|--(?:ar|l|no-d|p|r))/;

/** The links a program may make, or null when they can be anywhere. */
async function linksMade(
	[first, ...given]: readonly ExpandedWord[],
	cwd: Values,
	policy: ApprovalPolicy,
): Promise<Made[] | null> {
	const name = linkMaker(first!.spelled);
	const args = separate(given);
	const words = args.map(word => word.spelled);
	/** Files put in any directory `operands` names, or else where it runs. */
	const unpacked = (from: Values, operands: readonly ExpandedWord[]) =>
		together(
			operands.some(word => mayBe(word, INTO))
				? []
				: unpackedIn(from ?? ['.'], cwd),
			...operands.map(word => {
				const [option = ''] = /^(?:-\w|--[\w-]+=)/.exec(word.spelled) ?? [];
				const values =
					word.values?.map(value => value.slice(option.length)) ?? null;
				return unpackedIn(pathsOf({...word, values}, from), cwd);
			}),
		);
	const has = (option: RegExp) => args.some(word => mayBe(word, option));
	// They can keep the whole path of what they copy, or only what is in it.
	if (name === 'rsync' || (name === 'cp' && has(/^--pa/)))
		return has(KEEPS_LINKS)
			? together(
					// The last operand may be an option's value, so any but the first.
					...args
						.filter(word => !isOption(word))
						.slice(1)
						.map(word => unpackedIn(pathsOf(word, cwd), cwd)),
				)
			: [];
	if (PLACES.has(name)) {
		const [into] = valuesAfter(args, /^(?:-[A-Za-su-z]*t|--t[\w-]*(?:=|$))/);
		const symbolic = has(SYMBOLIC);
		// A hard link is the same file, and a link when that is one.
		const hard =
			name === 'link' ||
			(name === 'ln' && !words.some(word => SYMBOLIC.test(word))) ||
			(name === 'cp' && has(/^(?:-[A-Za-z]*l|--l)/));
		return together(
			symbolic
				? placed(args, cwd, {
						links: has(/^(?:-[A-Za-z]*r|--r)/) ? 'resolved' : 'written',
						into,
					})
				: [],
			hard ? placed(args, cwd, {links: 'resolved', into}) : [],
			hard || name === 'mv' || name === 'ditto' || has(KEEPS_LINKS)
				? placed(args, cwd, {links: null, into})
				: [],
		);
	}

	if (name === 'git') {
		const rest = gitSubcommand([name, ...words]);
		const from = gitDirectory([first!, ...args], cwd);
		const operands = args.slice(args.length - rest.length + 1);
		if (rest[0] === 'mv') return placed(operands, from, {links: null});
		if (rest[0] === 'clone' || rest[0] === 'worktree')
			return together(
				...operands.map(word => {
					// git clone x/r.git makes r.
					const names = word.values?.flatMap(value => [
						value,
						/([^/:]*?)(?:\/?\.git)?\/*$/.exec(value)![1]!,
					]);
					return unpackedIn(
						pathsOf({...word, values: names ?? null}, from),
						cwd,
					);
				}),
			);
		if (rest[0] === 'checkout-index') return unpacked(from, operands);
		if (
			!GIT_WRITES.test(rest[0] ?? '') ||
			GIT_LEAVES_FILES.test(rest.join(' '))
		)
			return [];
		// The files it is given: git checkout x -- a b, git restore a b.
		const dashes = rest.indexOf('--');
		const files =
			rest[0] === 'restore' || dashes !== -1
				? operands.slice(Math.max(dashes, 0))
				: [];
		return /^(?:checkout|restore)$/.test(rest[0]!) &&
			files.some(word => !isOption(word)) &&
			!rest.some(word => word.startsWith(':'))
			? together(
					...files.map(word => {
						const paths = pathsOf(word, from);
						return together(
							unpackedIn(paths, from)?.map(made => ({...made, twin: true})) ??
								null,
							paths
								?.filter(at => !isDirectory(at))
								.map(at => ({kind: 'link', at, to: null})) ?? null,
						);
					}),
				)
			: repository(from, policy);
	}

	if (!UNPACKS.get(name)?.test(words.join(' '))) return [];
	if (
		name.endsWith('tar') &&
		!extracts(args) &&
		!args.some(word => mayBe(word, /^-\w*x/))
	)
		return [];
	return /^(?:gh|glab)$/.test(name)
		? together(unpacked(cwd, args), await repository(cwd, policy))
		: unpacked(cwd, args);
}

/** A program's name, where gln, gcp, gmv and gtar are GNU's on macOS. */
const linkMaker = (program: string) =>
	programName(program).replace(/^g(?=(?:cp|ln|mv|tar)$)/, '');

/** Whether a program can put a link on the disk. */
export function makesLinks(program: string): boolean {
	const name = linkMaker(program);
	return name === 'git' || PLACES.has(name) || UNPACKS.has(name);
}

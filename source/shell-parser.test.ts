import {test, expect} from 'bun:test';
import {parseShell, UnreadableShell} from './shell-parser.ts';

test('a syntax only one shell has, or that never ends, is refused', () => {
	for (const command of [
		"echo 'a",
		'echo "a',
		'echo `a',
		'echo $(a',
		'echo ${a',
		'(ls',
		'{ ls;',
		'ls }; }',
		'if a; then b',
		'if a; then fi',
		'for x in a; b; done',
		'case x in a) b',
		'cat <<EOF\na',
		'cat <<EOF\na\n  EOF\nb',
		'cat <<$X\na\n$X',
		'a &&',
		'a | | b',
		'a ;; b',
		'a \\',
		'coproc a',
		'repeat 3 a',
		'foreach x (a b) c; end',
		'for x (a b) c',
		'() { a; }',
		'rm *(.)',
		'rm !(a)',
		'a >! b',
		'echo ${ a; }',
		'echo ${x@P}',
		'echo ${(e)x}',
		'echo ${!x:=a}',
		'echo $[1+1]',
		'echo $((a) | (b))',
		'echo "${x%\'}"',
		'echo $(cat <<EOF)\na\nEOF',
		'( '.repeat(100) + 'a' + ')'.repeat(100),
	]) {
		expect(() => parseShell(command), command).toThrow(UnreadableShell);
	}
});

const words = (command: string) => {
	const [statement] = parseShell(command);
	return statement?.node.kind === 'simple'
		? statement.node.words.map(({parts}) =>
				parts
					.map(part => (part.kind === 'text' ? part.text : `<${part.kind}>`))
					.join(''),
			)
		: null;
};

test('quotes, escapes and expansions make up one word as the shell reads it', () => {
	expect(words(`r''m \\rm "a b"c 'd\\e' "f\\"g\\h" i\\ j`)).toStrictEqual([
		'rm',
		'rm',
		'a bc',
		'd\\e',
		'f"g\\h',
		'i j',
	]);
	expect(
		words('a$B/c "$(d)"e `f` ${g%/}h $((1+2)) <(i) "$" $\'\\x41\''),
	).toStrictEqual([
		'a<parameter>/c',
		'<substitution>e',
		'<substitution>',
		'<opaque>h',
		'<opaque>',
		'<process>',
		'$',
		'<opaque>',
	]);
	expect(words('a \\\n b # c; d')).toStrictEqual(['a', 'b']);
	// zsh takes these as part of the expansion.
	expect(words('$D[1] $D:h')).toStrictEqual(['<opaque>[1]', '<opaque>:h']);
});

test('a heredoc body is text, and its expansions are read unless it is quoted', () => {
	const redirect = (command: string) => {
		const [statement] = parseShell(command);
		return statement?.node.kind === 'simple'
			? statement.node.redirects[0]
			: null;
	};

	expect(redirect("cat <<EOF\nit's $(a) $B\nEOF\nls")?.body).toMatchObject([
		{kind: 'text', text: "it's "},
		{kind: 'substitution'},
		{kind: 'text', text: ' '},
		{kind: 'parameter', name: 'B'},
		{kind: 'text', text: '\n'},
	]);
	expect(redirect("cat <<'EOF'\n$(a)\nEOF")?.body).toStrictEqual([]);
	expect(parseShell("cat <<-EOF\n\tit's\n\tEOF\nls")).toHaveLength(2);
});

// Writes AUTO_APPROVED_TOOLS into the plugin's hooks.json as the matcher of
// Claude Code's approval hook. Run it after changing that list:
//   bun scripts/write-approval-matcher.ts
import path from 'node:path';
import {AUTO_APPROVED_TOOLS} from '../source/mcp-tools.ts';

type HooksFile = {
	hooks: {
		PreToolUse: Array<{matcher: string; hooks: Array<{command: string}>}>;
	};
};

const file = path.resolve(
	import.meta.dir,
	'../plugins/pappardelle/hooks/hooks.json',
);
const config = (await Bun.file(file).json()) as HooksFile;
const approval = config.hooks.PreToolUse.find(({hooks}) =>
	hooks.some(({command}) => command.includes('approve-pappardelle-tool')),
);
if (!approval) throw new Error(`No approval hook in ${file}`);

// Anchored, since Claude Code looks for the pattern anywhere in a tool's name.
approval.matcher = `^mcp__plugin_pappardelle_pappardelle__(${AUTO_APPROVED_TOOLS.join('|')})$`;
await Bun.write(file, JSON.stringify(config, null, '\t') + '\n');

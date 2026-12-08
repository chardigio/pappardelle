// Real-Rex verification that companion blocks and splits run their command
// directly on Rex's native PTY (no graphics-proxy or pane-frame wrapper),
// report real terminal dimensions, carry no tmux-only graphics proxy env
// overrides, and answer Kitty graphics protocol queries natively.

import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, test} from 'bun:test';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {setTestEnv} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {until} from '../../test/helpers/wait.ts';
import {companionLaunch} from '../agent-launch.ts';
import {readBackendEnv} from '../backends.ts';
import {
	GRAPHICS_FILES,
	SKIP_GRAPHICS_CHECK,
} from '../companion-graphics-env.ts';
import {
	readBlockProcess,
	readBlockScreen,
	readBlockSize,
	type RexProcessInfo,
} from './blocks.ts';
import {rexRuntime} from './runtime.ts';
import {listRepoBlocks} from './sessions.ts';

function processNames(info: {
	child?: RexProcessInfo | null;
	foreground?: RexProcessInfo | null;
	ancestors?: RexProcessInfo[] | null;
}): string[] {
	const names: string[] = [];
	for (const entry of [
		info.child,
		info.foreground,
		...(info.ancestors ?? []),
	]) {
		if (!entry) continue;
		for (const value of [
			entry.name,
			entry.argv0,
			entry.path,
			entry.invoked_path,
		]) {
			if (value) names.push(value);
		}
	}

	return names;
}

describe.if(Boolean(process.env[TEST_REAL_REX]))(
	'rex native companion graphics and PTY',
	() => {
		test('companion and split blocks run directly without graphics-proxy or pane-frame, report real PTY dimensions, omit tmux graphics env, and answer Kitty graphics queries natively', async () => {
			setTestEnv('SHELL', '/bin/sh');
			const iso = await startIsolatedRex();
			const cwd = tempDir('rex-gfx-');
			const {rex: place} = await readBackendEnv({REX_SERVER: iso.server});
			const launch = {
				backend: 'rex' as const,
				mainRepoRoot: () => cwd,
			};
			const runtime = rexRuntime({
				client: iso.client,
				place,
				launch,
			});
			const space = {repo: 'gfx-repo', key: 'GFX-1'};

			const envFile = path.join(cwd, 'companion-env.txt');
			const sizeFile = path.join(cwd, 'companion-size.txt');
			const kittyReplyFile = path.join(cwd, 'kitty-reply.txt');
			const probeScript = path.join(cwd, 'probe.py');

			// Probe script runs inside the companion PTY:
			// 1. Reads TIOCGWINSZ directly from the PTY fd.
			// 2. Records companion env vars (verifying no tmux graphics overrides).
			// 3. Emits a Kitty graphics query APC sequence surrounded by markers
			//    and reads Rex's native terminal reply from /dev/tty.
			fs.writeFileSync(
				probeScript,
				[
					'import fcntl, os, select, struct, sys, termios, time',
					`size_path = ${JSON.stringify(sizeFile)}`,
					`env_path = ${JSON.stringify(envFile)}`,
					`reply_path = ${JSON.stringify(kittyReplyFile)}`,
					'fd = sys.stdout.fileno()',
					'rows, cols, xpx, ypx = struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\\x00" * 8))',
					'with open(size_path, "w") as f:',
					'    f.write(f"{rows} {cols} {xpx} {ypx}\\n")',
					'with open(env_path, "w") as f:',
					`    f.write(f"${SKIP_GRAPHICS_CHECK}={os.environ.get(${JSON.stringify(SKIP_GRAPHICS_CHECK)}, '<UNSET>')}\\n")`,
					`    f.write(f"${GRAPHICS_FILES}={os.environ.get(${JSON.stringify(GRAPHICS_FILES)}, '<UNSET>')}\\n")`,
					"    f.write(f\"PAPPARDELLE_SPACE={os.environ.get('PAPPARDELLE_SPACE', '<UNSET>')}\\n\")",
					'tty_fd = os.open("/dev/tty", os.O_RDWR | os.O_NONBLOCK)',
					'old = termios.tcgetattr(tty_fd)',
					'try:',
					'    raw = termios.tcgetattr(tty_fd)',
					'    raw[3] &= ~(termios.ICANON | termios.ECHO)',
					'    termios.tcsetattr(tty_fd, termios.TCSANOW, raw)',
					'    os.write(tty_fd, b"BEFORE_KITTY\\r\\n")',
					'    os.write(tty_fd, b"\\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\\x1b\\\\")',
					'    os.write(tty_fd, b"AFTER_KITTY\\r\\n")',
					'    buf = bytearray()',
					'    deadline = time.monotonic() + 2.0',
					'    while time.monotonic() < deadline:',
					'        remaining = max(0.0, deadline - time.monotonic())',
					'        r, _, _ = select.select([tty_fd], [], [], remaining)',
					'        if not r:',
					'            break',
					'        try:',
					'            data = os.read(tty_fd, 4096)',
					'            if not data:',
					'                break',
					'            buf.extend(data)',
					'            if b"\\x1b\\\\" in buf:',
					'                break',
					'        except BlockingIOError:',
					'            break',
					'    with open(reply_path, "wb") as f:',
					'        f.write(bytes(buf))',
					'finally:',
					'    termios.tcsetattr(tty_fd, termios.TCSANOW, old)',
					'    os.close(tty_fd)',
					'time.sleep(60)',
				].join('\n'),
			);

			const ensured = await runtime.ensureCompanion(space, {
				kind: 'start',
				prepare: async () => ({
					kind: 'prepared',
					launch: companionLaunch(
						space,
						cwd,
						`python3 ${JSON.stringify(probeScript)}`,
						launch,
					),
				}),
			});
			expect(ensured.kind).toBe('started');

			const splitCreated = await runtime.companionPanes.run(space, 'worker', {
				command: 'sleep 60',
				split: 'right',
				origin: 'request',
			});
			expect(splitCreated).toEqual({kind: 'created'});

			await until(
				() =>
					fs.existsSync(sizeFile) &&
					fs.existsSync(envFile) &&
					fs.existsSync(kittyReplyFile),
				{what: 'companion probe outputs', timeoutMs: 10_000},
			);

			const listed = await listRepoBlocks(space.repo, place, iso.client);
			expect(listed.ok).toBe(true);
			if (!listed.ok || listed.value.kind !== 'blocks') {
				throw new Error('expected repo blocks');
			}

			const {sessionId, entries} = listed.value;
			const companionEntry = entries.find(
				e => e.parsed.kind === 'companion' && e.parsed.key === space.key,
			);
			const splitEntry = entries.find(
				e =>
					e.parsed.kind === 'split' &&
					e.parsed.key === space.key &&
					e.parsed.name === 'worker',
			);
			expect(companionEntry).toBeDefined();
			expect(splitEntry).toBeDefined();

			// 1. Direct child process verification via com.superlogical.terminal.process.
			await until(
				async () => {
					const splitProc = await readBlockProcess(
						sessionId,
						splitEntry!.block.block_id,
						iso.client,
					);
					return (
						splitProc.ok &&
						splitProc.value.last_exit === null &&
						splitProc.value.foreground?.name === 'sleep'
					);
				},
				{what: 'split block foreground process to start', timeoutMs: 10_000},
			);

			const [compProc, splitProc] = await Promise.all([
				readBlockProcess(sessionId, companionEntry!.block.block_id, iso.client),
				readBlockProcess(sessionId, splitEntry!.block.block_id, iso.client),
			]);
			expect(compProc.ok).toBe(true);
			expect(splitProc.ok).toBe(true);
			if (!compProc.ok || !splitProc.ok) return;

			expect(compProc.value.last_exit).toBeNull();
			expect(splitProc.value.last_exit).toBeNull();
			expect(compProc.value.child).toBeDefined();
			expect(splitProc.value.child).toBeDefined();
			// On macOS /bin/sh reports its binary name as "bash" (or "sh" on Linux).
			expect(['sh', 'bash', 'dash']).toContain(
				compProc.value.child?.name ?? '',
			);
			expect(['sh', 'bash', 'dash']).toContain(
				splitProc.value.child?.name ?? '',
			);
			expect(compProc.value.foreground?.name).toMatch(/^python/i);
			expect(splitProc.value.foreground?.name).toBe('sleep');

			for (const proc of [compProc.value, splitProc.value]) {
				const names = processNames(proc).join(' ');
				expect(names).not.toContain('graphics-proxy');
				expect(names).not.toContain('pane-frame');
			}

			// 2. Real terminal dimensions via com.superlogical.terminal.size and
			//    TIOCGWINSZ inside the running companion block.
			const [compSize, splitSize] = await Promise.all([
				readBlockSize(sessionId, companionEntry!.block.block_id, iso.client),
				readBlockSize(sessionId, splitEntry!.block.block_id, iso.client),
			]);
			expect(compSize.ok).toBe(true);
			expect(splitSize.ok).toBe(true);
			if (!compSize.ok || !splitSize.ok) return;
			expect(compSize.value.columns).toBeGreaterThan(0);
			expect(compSize.value.rows).toBeGreaterThan(0);
			expect(splitSize.value.columns).toBeGreaterThan(0);
			expect(splitSize.value.rows).toBeGreaterThan(0);

			const [ptyRows, ptyCols, ptyXPixel, ptyYPixel] = fs
				.readFileSync(sizeFile, 'utf8')
				.trim()
				.split(/\s+/)
				.map(Number);
			expect(ptyRows).toBe(compSize.value.rows);
			expect(ptyCols).toBe(compSize.value.columns);
			expect(Number.isInteger(ptyXPixel) && (ptyXPixel ?? -1) >= 0).toBe(true);
			expect(Number.isInteger(ptyYPixel) && (ptyYPixel ?? -1) >= 0).toBe(true);

			// 3. Companion env has no tmux-only graphics proxy overrides.
			const envText = fs.readFileSync(envFile, 'utf8');
			expect(envText).toContain(`${SKIP_GRAPHICS_CHECK}=<UNSET>`);
			expect(envText).toContain(`${GRAPHICS_FILES}=<UNSET>`);
			expect(envText).toContain(`PAPPARDELLE_SPACE=${space.key}`);

			// 4. Rex natively answers the Kitty graphics query and keeps the
			//    captured text screen clean of APC payload bytes.
			const replyRaw = fs.readFileSync(kittyReplyFile, 'utf8');
			expect(replyRaw).toBe('\u001B_Gi=31;OK\u001B\\');

			const screen = await readBlockScreen(
				sessionId,
				companionEntry!.block.block_id,
				{format: 'text', lines: 50},
				iso.client,
			);
			expect(screen.ok).toBe(true);
			if (!screen.ok) return;
			expect(screen.value).toContain('BEFORE_KITTY');
			expect(screen.value).toContain('AFTER_KITTY');
			expect(screen.value).not.toContain('Gi=31');
			expect(screen.value).not.toContain('AAAA');
		}, 30_000);
	},
);

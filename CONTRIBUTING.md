# Contributing to Pappardelle

Contributions are welcome! Whether it's bug fixes, new features, documentation improvements, or suggestions — we'd love your help.

## How to contribute

1. **Fork** this repository
2. **Create a branch** for your change
3. **Make your changes** and add tests if applicable
4. **Open a pull request** against `main`

## What happens when your PR is merged

When your PR is merged into `main`, a sync-back workflow automatically applies your changes to the upstream monorepo where Pappardelle is developed. Your **git author attribution is preserved** — your name and email will appear on the commit in the monorepo, not ours.

## Development setup

```bash
# Clone the repo
git clone https://github.com/chardigio/pappardelle.git
cd pappardelle

# The build needs the Bun canary install.sh pins and a C compiler (cc).
# This downloads that Bun to ~/.pappardelle/bun without installing Pappardelle
PAPPARDELLE_INSTALL_SOURCE_ONLY=1 bash -c 'source ./install.sh && install_private_bun'
export PATH="$HOME/.pappardelle/bun/current:$PATH"

# Install dependencies
bun install --frozen-lockfile

# Build the native executable, then check types
bun run build
bun run typecheck

# Run tests (includes compiled-runtime tests)
bun run test
```

`install.sh` runs `bun run typecheck` before `bun run build`, since the build only type checks the code it compiles, which leaves out code nothing calls; run from a clone, it installs a copy of the build to `~/.pappardelle/local/`.

`bun run typecheck` checks the source the build ships. `bun run typecheck:test` checks it together with the tests, `test/helpers`, `scripts` and `integration-tests` (`tsconfig.test.json`), since bun strips types without checking them; `bun run test` runs it.

`bun run build` compiles Pappardelle, production React and OpenTUI to machine code
ahead of time in `dist/pappardelle`, and `source/pty-shim.c` to `dist/pty-shim.so`
beside it. Only the pinned Bun canary builds it. `bun run dev` keeps the source
development workflow.

## Running tests

```bash
# Unit tests (bun test, through scripts/unit-tests.ts)
bun run test:unit

# One file, or several
bun run test:unit source/config.test.ts

# Python hook tests
pip install pytest
test/helpers/tmux-guard-run.sh pytest plugins/pappardelle/hooks/ -v
```

Hook status and program status go through the status daemon, which keeps them in memory; the rest of the state is in SQLite. Each test process gets a database and a status socket of its own, never yours. The hook tests need `bun` on `PATH`: the CLI creates the database they write to.

`scripts/unit-tests.ts` runs `bun test --parallel`: test files spread across worker processes, each file in a fresh global with its own copy of every module, and the tests within a file one after another. Run the unit tests through it, not with a bare `bun test`: `test/helpers/test-guard.ts`, preloaded into every test file by `bunfig.toml`, stops any file that runs outside the environment it sets up.

A run gets a **run tmpdir** of its own (`/tmp/ptr-*`) as `TMPDIR` for every test, removed when the run ends. Its **leak check** fails a run that otherwise passed when anything is still in the run tmpdir, a tmux server still listens on a socket under it, or a process still names it, and lists what it found. Make temp dirs in tests with `tempDir(prefix)` from `test/helpers/temp-dir.ts`, which removes the dir when the test ends, and undo anything else with `teardown()` from `test/helpers/teardown.ts`, which runs last-registered first when the test ends, pass or fail.

The run also gets a **throwaway HOME** (`/tmp/ph-*`), so nothing a test starts writes to your `~/.pappardelle` or `~/.claude.json`. Bun reads `HOME` once at startup, so `scripts/unit-tests.ts` sets it before the workers start, along with `ZDOTDIR`, and drops the XDG config directories that would bring your zsh and tmux config back. `scripts/test-start-agent-session.sh` runs under a throwaway HOME of its own, with a `claude` shim in place of the real one. `scripts/test-schedule-systemd.sh` also runs under a throwaway HOME, which it hands to the timers it starts.

Every run also gets the test tmux guard: the unit tests and the shell tests that start tmux run with a private `TMUX_TMPDIR`, no `TMUX`, and a `tmux` on PATH that refuses any socket in your live tmux directory, where the inner server holding every agent session lives. A refused call fails the run and is listed at the end, even when the test swallowed the error. Fix such a test by giving it the run's `TMUX_TMPDIR` or a `-S` socket of its own.

The suites outside the unit tests that start tmux get the same guard from `test/helpers/tmux-guard-run.sh`. `bun run test:integration` runs each integration check CI runs through it, under a throwaway HOME. `scripts/test-start-agent-session.sh` and `scripts/test-workspace-launchers.sh` put themselves under it. Run the Python hook tests through it yourself:

```bash
test/helpers/tmux-guard-run.sh pytest plugins/pappardelle/hooks/ -v
```

It fails on a refusal, and fails a suite that passed but left a tmux server running in its `TMUX_TMPDIR`. A refusal counts wherever the guard logged it: in the run's own log, or in the shared log under `/tmp/pappardelle-test-tmux-<uid>` that a process which lost the run's environment, such as a systemd timer's, writes to. The integration checks and the hook tests that start tmux refuse to run without the guard.

## Code style

- TypeScript source lives in `source/`
- Python hooks live in `plugins/pappardelle/hooks/`
- Prettier handles formatting (see `.prettierignore`)
- Keep changes focused — one logical change per PR

## Terminal backends

A terminal backend runs each space's agent, companion and splits, and shows them next to the rail. Four ship: `tmux` (the default) and `rex` are supported; `herdr` and `herdr-app` are experimental.

- `source/backend.ts` holds the names (`BACKEND_NAMES`) and picks one from the config and `PAPPARDELLE_BACKEND`
- `source/backend-port.ts` holds the types everything above the backends uses. Code above the port never names a session, pane id, terminal address or host env var, and every outcome is a closed union where `unavailable` means the backend could not be asked, never that the thing is absent
- `source/backends.ts` is the only place a name becomes adapters (`createBackend`, `railToolsFor`), and `processBackendDeps` the only place the host env is read for them (`readBackendEnv`)

A `TerminalBackend` has three parts:

- `runtime` (`TerminalRuntime`): starts, lists, reads, types into and kills a space's programs, with `companionPanes` for the companion and its splits. It needs no screen: CLI verbs, `idow`, timers and supervision use only the runtime
- `layout` (`LayoutHost`): enters the rail's screen; its `setup` returns the `LayoutSession` the TUI shows spaces through. Only the TUI uses it
- `railTools` (`RailTools`, or null): restarting the rail and listing or watching its panes from outside the TUI. tmux and rex

The adapters: tmux in `tmux-runtime.ts`, `tmux-companion-panes.ts`, `tmux-host.ts` and `tmux-rail-tools.ts`; herdr-core, shared by both herdr backends, in `herdr/runtime.ts` and `herdr/companion-panes.ts`; the hosts in `herdr/herdr-host.ts` and `herdr/app-host.ts`; Rex in `rex/runtime.ts`, `rex/companion-panes.ts`, `rex/host.ts` and `rex/rail-tools.ts`. Rules that hold for every backend live above the port: the send rule (`agent-send.ts`), the layout plan (`planLayout` in `layout-plan.ts`) and companion split seeding (`companion.ts`).

To add a backend:

1. Add its name to `BACKEND_NAMES`. Typecheck then fails at each switch over names, `createBackend` and `railToolsFor` among them
2. Read its settings in `readBackendEnv` and hand its client to the adapters through `BackendDeps`
3. Write its `TerminalRuntime`. Declare `textEntry`: `paste` if it can type without Enter, which gets the send flow that watches the text land, else `submit-only`. Map every `AgentKey` it can type and answer `canPress` false for the rest. Say whether `capture` kept styles, since only a styled capture gets the draft check. Start each `PreparedLaunch` with the argv `launchArgv` makes of it. Answer `storedSplits` with `unsupported` unless it implements [program resume](README.md#program-resume), as tmux and Rex do. Answer `unavailable` when its server can't be reached
4. Write its `LayoutHost`: render the `PlannedLayout` from `planLayout` in its own units (tmux cells, herdr split ratios, Herdr window weights), and place splits from the `CompanionListing` that `syncSplits` is given
5. Run the contract suites against it with a fake of its server: `runtimeContract` (`test/helpers/runtime-contract.ts`), `companionPanesContract` and `hostContract`. The herdr-core and Rex suites also run against an isolated server when the run finds a real `hc` (`PAPPARDELLE_TEST_REAL_HC`) or `rex` (`PAPPARDELLE_TEST_REAL_REX`). Unit test runs drop every `HC_*`, `HERDR_*` and `REX_*` variable and put guards for `hc`, `herdr`, `herdr-app` and `rex` first on PATH, so no test reaches your own core, window or Rex server. A `codex` that fails every call goes first too, so a Codex launch starts no app-server daemon; a test that wants one puts a stub of its own ahead of it
6. Leave the shell alone: `idow`, `start-agent-session.sh` and the session hook know tmux and "anything else", which goes through `pappardelle --internal-runtime`

## Adding a built-in agent

`scripts/builtin-agents.json` holds the defaults each known agent CLI gets (model, effort and prompt flag templates, resume args, skill prefix, and `rules_args`, the flag that hands it the companion rules at launch), keyed by the command's basename. An entry holds only what its CLI has, so pi's has just `rules_args`. The claude entry follows Claude gating (`is_claude`). Both the TUI (`source/builtin-agents.ts`) and `idow` (`scripts/resolve-agent-config.sh`) read it, so supporting a new CLI is one entry there. If the CLI has hooks, `plugins/pappardelle/hooks/record-agent-session.py` can record its session id for `{session_id}`; register it from `source/plugin-install.ts`, in the plugin the way `.antigravity-plugin/` does for agy, or in the CLI's own hooks file the way Codex gets it when the CLI trusts plugin hooks by the whole plugin's contents.

For `space_state` and `space_answer` to read a CLI's pending prompt from its own record rather than the screen, write an `AgentPrompts` adapter (`source/agent-prompts.ts`), add its case to `promptsFor` (`source/prompts-for.ts`) and run `promptsContract` (`test/helpers/prompts-contract.ts`) against it. An adapter whose agent takes answers by API returns a `reply`; one read from hooks or a transcript returns `reply: null` and the answer is pressed as keys.

## Questions?

Open an issue if you have questions or want to discuss a change before implementing it.

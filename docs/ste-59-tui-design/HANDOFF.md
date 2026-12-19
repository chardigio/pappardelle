# STE-59 handoff: TUI design directions

Everything needed to pick this work up from the branch alone. The design page used to live as a claude.ai artifact, which can't be shared outside SeatGeek. The same page is committed here.

## What's here

- `directions.html`: the design page, self-contained (open it in a browser). Rebuild with `bun design/export.ts && bun design/build-artifact.ts`, then copy `design/out/pappardelle-tui-directions.html` over it
- `screenshots/`: before/after captures of the page (`before-*` is the shipped rail, `after-*` the directions)
- `../../design/`: the prototypes, as real OpenTUI components that read from `source/` and never change it. `design/README.md` covers the preview tool, export, bench and fidelity check
- `../../plans/STE-59-tui-design-directions.md`: the original plan with its checklist and progress notes

Try a direction live: `bun design/preview.tsx quiet-craft` (←/→ switch direction, Tab cycles surfaces, `t` truecolor, `l` themes, `o` two-line rows, Space plays scenes).

## The task

STE-59 asked for a run-through of the pappardelle TUI and a design artifact with several directions for making it look deliberately designed, including whether animation is practical in a TUI. Implementing a chosen direction is a follow-up ticket; nothing under `source/` changed.

## Decisions so far

- Mockups are real OpenTUI renders against fixture data, exported cell by cell. A fidelity check (`design/fidelity.ts`) gives 0 differing cells between a live tmux pane and the export for every direction, tier and surface
- Two color tiers: a 16-color ANSI base that works on light, dark, Solarized Dark and Ghostty's default palette, and an opt-in truecolor layer chosen by `COLORTERM` and the detected theme (OSC 11)
- Four directions, each covering the rail (header, status line), new-space prompt, confirm and close dialogs, help, errors and tmux chrome:
  - Quiet craft: hierarchy from weight, spacing and dim text; one geometric glyph family; full-width selection bar
  - Kitchen pass: workspaces as tickets on the pass, kitchen state names, ticket numbers, grouping by station
  - Living rail: motion tied to events (progress fill, shimmer on new messages, eased needs-you pulse, gliding selection)
  - Mission control: dense instrument panel with a telemetry readout column, sparklines and a master-caution alert. Added after QA at the chef's request
- Deeper OSC 7501 integration (progress, message, title, tool) is shown in every direction, per the chef's ask
- Motion: every effect is labeled with trigger, duration, fps and measured CPU. Warm bench, % of one core over 10 s: today 1.5; Quiet 2.8/3.3; Kitchen 3.2/5.0; Living 4.6/7.3 (16 colors / truecolor)
- Recommendation on the page (not yet chosen by the chef): build Quiet craft as the base, add Living rail's progress fill, message shimmer and eased pulse, keep Kitchen pass's ticket numbers as a narrow-rail option, and use Mission control's readout column if detail lines make the rail too tall

## Bugs found in the shipped TUI (PR #58, OpenTUI migration)

- Colored inverse spans are emitted with the same palette slot for fg and bg (`7;38;5;N;48;5;N`), so blocked rows become a solid bar with no text during the blink's "on" phase
- VS16 emoji (`🛠️`, `❤️`) measure 2 cells in `string-width` and 1 in OpenTUI's layout, so rows with one as profile emoji overflow by a cell

Both should be fixed before any direction is implemented. Neither has been re-checked against current main.

## State of the branch

- Rebased onto upstream main at 2674bd6 (PR #131). The adaptation commit passes the width method to `truncateToWidth`, the skin-tone flag to `maybeStripSkinTones`, `isDestructive` to `ConfirmDialog`, and ports the frame test to `bun test`
- `bun run typecheck`, the design tsconfig, xo (0 errors) and `bun run test:unit ./design/kit/frame.test.tsx` (15 pass) are clean. The full unit run has tmux/shell/launch timeouts that also fail on clean upstream main on the dev machine
- The old PR (#59) was closed; this branch replaces it

## Open questions

- Which direction, or which mix, to implement. The chef hasn't chosen
- The "rail today" section and run-through findings describe PR #58 as of 4 November 2026 (commit 7066cdb). Upstream has since fixed some of them; finding 4 (red frame on the Update confirm) is now stale, since `ConfirmDialog` takes `isDestructive`. The run-through should be redone against current main before the follow-up ticket is scoped
- The `current` frames on the page were re-exported from current main, but the tmux captures in `design/captures/` are still from November
- OSC ideas that need new data (`stateSince` for time in state, per-row activity samples for sparklines) would need protocol or status-file changes
- Whether `design/` should stay in the repo after a direction ships, or move out once the follow-up lands
- Follow-up implementation notes (which `source/` files change, the 15-column truncation rule, dialog minimum sizes) are in the page's "Implementation notes" section

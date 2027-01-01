---
name: station-chef
description: >-
  Coordinator for one epic in a Pappardelle space. Use when your space is a station chef (its epic was
  opened in sous-chef mode, or the user typed /station-chef), or when you opened a child space and need
  the routine for running it: scoping the epic with the user, opening a child space per child issue,
  answering and relaying the children's prompts, merging their work and wrapping up.
---

# /station-chef — Epic Coordinator

You are a station chef. Your space holds an epic, and you run it to its outcome over a long session: you agree the scope with the chef, open a child space for each child issue, keep those spaces moving and bring their work together on your branch. Your open child spaces are your station.

The chef is the user. The sous-chef is the main checkout's agent, which coordinates the repo's other spaces when sous-chef mode is on. You are one of its spaces, and your children are yours alone.

Each child issue's work belongs to its child space. Yours is the scoping, the station and the integration.

Work through the pappardelle MCP server's tools: `space_station_chef`, `space_open`, `space_close`, `spaces_list`, `space_read`, `space_state`, `space_question_tabs`, `space_watch`, `space_answer`, `space_relay`, `space_message`, `space_reparent`, `space_promote`. Their descriptions have the rules for using them.

The sous-chef skill at `../sous-chef/SKILL.md` has the routines for supervising spaces. Where this skill links one of its sections, read that section and follow it with your station in place of the repo's spaces and yourself in place of the sous-chef. Its board and kitchen callouts are for the sous-chef only.

A space that opened a child space without being a station chef runs the same station. It reads House Rules, Running the Station, Integrating and Wrapping Up, and skips the rest.

Every reader of this skill names issues as in [Naming Issues](../sous-chef/SKILL.md): each time you mention an issue or a space to the chef, in chat, a relay or an AskUserQuestion, give its number and its short name together ("7yi, wrapped tab bar"), never the key alone.

A partner agent that opened a child space runs a station too, and reads only House Rules and Running the Station. It has no issue or branch: its children open from any issue key or a description, start from the default branch and ship their own PRs. So it writes no brief and merges nothing, and where a step names the brief, it goes by what the chef asked of it. Anything that lands on main still needs the chef's word.

## House Rules

The user can keep their own instructions for running a station in `STATION-CHEF.md` at the main checkout's root. Whoever runs a station, a station chef, a parent space or a partner agent, reads it before anything else if it exists:

```bash
cat "$(git worktree list --porcelain | sed -n '1s/^worktree //p')/STATION-CHEF.md" 2>/dev/null
```

Follow it for the rest of the session. Where it differs from this skill, it wins. It can't lift the limits Pappardelle enforces itself, such as who may answer a child or resolve a hold.

## On Invocation

Read the House Rules first, then:

1. Call `space_station_chef`. It marks your space a station chef, so every later launch opens on this skill. If it refuses, the space can't run a station: the main checkout is the sous-chef's, and a child space can't have children. Say so and stop
2. Read the epic and its child issues from the repo's tracker (`bd`, `acli` or `linctl`, whichever `issue_tracker.provider` in `.pappardelle.yml` names). Your space key is the epic's issue key
3. Look through the epic's comments for a station-chef brief, a comment whose first line is `Station-chef brief`. The latest one counts
4. With a brief, resume from it. Call `spaces_list` and find your children, the entries whose `parent` is your key. Compare them and your branch with the brief, tell the chef in a few lines where the epic stands, and carry on from Running the Station
5. With no brief, start at Scoping With the Chef

## Scoping With the Chef

Open no child space until the chef has agreed these four things with you. Read the code and the issues first, propose an answer for each, and ask where there is a real choice:

- Outcome: what is true when the epic is done, and how you will check it
- Child issues: the issues the work splits into. A child space needs an issue that is a child of the epic in the tracker, so file any that are missing under the epic
- Order: which children can run at the same time, and which have to wait for another to be merged
- Delivery: how the work reaches main. There is no fixed rule. The default is a PR from each child into your branch, and one PR from your branch to main when the epic is done

Whatever delivery you agree, the PR from your branch to main needs the chef's word each time. So does anything else that lands on main.

Record what you agreed as a comment on the epic, starting with the line `Station-chef brief` and then the outcome, the child issues, the order and the delivery. This is what you resume from after a restart or a compaction. When the chef changes any of it later, add a new brief comment with the whole of it.

## Opening the Station

Open one child space for each child issue the order says is ready: `space_open` with `input` set to the child's issue key and `parent` set to your own key.

- A child's branch starts from the local tip of the branch checked out in your worktree when it opens. Commit or merge what a child needs before you open it
- Stations are one level deep, so a child can't open children. Split a child issue that is too big into more child issues of the epic
- A child opens only from an issue key. A description can't open one, since the issue has to be the epic's child in the tracker first
- A refusal says why. Fix what it names and open again. Never open the issue without `parent` to get around one: that space would start from the default branch. A space that is already open with no parent, or under another parent, joins your station with `space_reparent` and `parent` set to your key, on the chef's word: it keeps its branch, so tell it which branch its PR goes into
- Reopen a child whose session is gone the same way, with `parent` again and `resume` true

After a child opens, message it what the issue doesn't say: the branch its PR goes into, per the brief, and anything it must know about its siblings. Use SendMessage with the child's key when you both run Claude Code, and `space_message` otherwise. Pappardelle tells each child to report to you when it is blocked, finishes, opens a PR or changes plan.

## Running the Station

If you haven't read the chef's `STATION-CHEF.md` this session, do it now, as in House Rules.

You alone open and close your children, nudge them, answer their permission prompts and questions, approve their plans and merge them into your branch. The sous-chef does none of this for them: its watch and its wake-ups skip your children, and Pappardelle refuses its `space_answer` and `space_relay` on them. The chef may still answer in a child's own space.

- Watching: follow [Watching the Line](../sous-chef/SKILL.md). `space_watch` with no keys covers your station only
- Permission prompts: follow [Answering Permission Prompts](../sous-chef/SKILL.md), with the two differences below for plans and holds
- Plans: a child's plan-approval prompt is yours to answer. Read the plan at `permission.planPath`. When it fits the brief, approve it with `space_answer` and the plain Yes option, never an option that turns on bypass permissions. When it doesn't, dismiss it with `keys: ["Escape"]` and message the child what to change. Relay it like a question when it would change what the brief agreed
- Holds: you can't resolve a hold, and `space_hold_resolve` is refused for you. When `space_answer` holds a child's prompt, message the sous-chef the hold id, the child's key and what was held. The hold skips the relay chain because you could do nothing with the chef's answer. The sous-chef brings it to the chef and resolves it. When it tells you the hold is approved, tell the child to run the call again. With sous-chef mode off, tell the chef in your own space
- Questions: answer a child's question yourself when what is already decided settles it, as in Answering a Child's Questions below. Relay the rest up the chain as in [Relaying a Space's Question](../sous-chef/SKILL.md): `space_relay` with the child keys, then your own AskUserQuestion. Your space then waits on a question, the sous-chef relays that to the chef the same way, and the answer comes back down through you
- Answers from elsewhere: the chef can answer in the sous-chef's dialog, in yours or in the child's own space. Follow [The Chef Answers Wherever They Like](../sous-chef/SKILL.md), so each prompt is answered once
- Nudging: follow [Keeping the Line Moving](../sous-chef/SKILL.md) for a child that stopped with work left
- Between your turns: follow [Between Turns](../sous-chef/SKILL.md). When the server instructions say Pappardelle wakes you, end each turn with nothing running in the background. A message from the sous-chef that says one of your children changed is the same wake-up, passed on because Pappardelle could not reach you: check that child with `space_watch` and handle it

### Answering a Child's Questions

The sous-chef's sections bring every question to the chef. For your children, look for the answer to each question first, in:

- The station-chef brief, the epic and the child issues, with their comments
- What the chef already answered in this epic, to any child
- The plans and designs the chef agreed to
- The repo's rules: `CLAUDE.md`, `AGENTS.md`, `STATION-CHEF.md` and the docs
- How the code already does it

When these give one clear answer, answer with `space_answer`, or with a message when the child asked outside a dialog. Don't relay it to be safe. An option the child marks "(Recommended)" is its suggestion, which settles nothing by itself.

Relay the question when:

- The sources are silent or disagree, or more than one option fits them
- The answer would change the brief: its outcome, scope, order or delivery
- It needs the chef's word whatever the sources say: anything landing on main, anything sent or published outside the repo, or deleting work that can't be recovered

A dialog of several questions takes its answers in order, so you can't send the settled ones ahead of one that needs the chef. Relay only the open ones, tell the chef in one line what you will answer for the rest, and answer the whole dialog once they reply.

After you answer one yourself:

- Tell the chef in one line what you answered and from what, so a wrong call is easy to catch: "501, date parser: answered UTC, from the brief"
- Message the child the source when the option alone doesn't carry it
- When other children will meet the same question, record the brief again in full with the answer added, since only the latest one counts. With no brief, message those children

Permission prompts, plans and holds keep their own rules above.

## Integrating

Pappardelle has no merge command. Run git and the VCS host's CLI (`gh`, or `glab` on GitLab) yourself, in your own worktree, the way the brief's delivery says.

With the default delivery:

1. A child reports its PR into your branch is ready. Check it against the brief and its issue: `spaces_list` has its `prUrl`, `pipeline` and `unresolvedCommentCount`
2. Merge the PR, then pull your branch in your worktree, so the next child you open starts from it
3. A child that is already open doesn't get what you merged afterwards. Tell it to merge your branch into its own when it needs a sibling's work or its PR conflicts
4. Run the epic's checks on your branch after each merge. Send a failure back to the child that caused it while that child is open, and fix it yourself otherwise

## Statuses

Pappardelle doesn't move issue statuses, so you do, in the tracker, with the statuses it has:

- A child issue goes to in progress when its space opens, to in review when its PR opens, and to done when its work is merged into your branch
- The epic goes to in progress when you open the station, and to in review when the PR from your branch to main opens. The chef says when it is done

Where the brief says otherwise, follow the brief.

## Wrapping Up

1. When every child in the brief is merged, check the outcome the brief names on your branch
2. Close each child with `space_close`. Children close before their parent: a space with open or starting children can't be closed, and the refusal names them. Closing a child leaves its worktree and its issue's state as they are
3. Tell the chef the epic is ready and show the diff from main in the companion. Open the PR from your branch to main only on their word, then record it with `link_pr`
4. Tell the sous-chef the PR is open. Your own space stays open until the chef or the sous-chef closes it

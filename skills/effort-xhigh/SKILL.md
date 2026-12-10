---
name: effort-xhigh
description: Switch the reasoning effort of the rest of the current turn to xhigh. Invoke it when a feedback-gate hook message (for example the stop_review of gate.yaml at Stop / SubagentStop) tells you to, or when the user asks to run a task at xhigh effort. It only changes the effort; it gives no task of its own.
argument-hint: "[what to do at this effort]"
effort: xhigh
---

# effort-xhigh: run the rest of this turn at xhigh effort

The effort of the rest of this turn is now `xhigh` (through the `effort` key of this
skill's frontmatter; where the model does not support `xhigh`, Claude Code uses the highest
supported level at or below it, and `CLAUDE_CODE_EFFORT_LEVEL` takes precedence if set).

Continue with what you were told to do at this effort:

- If a `[stop-review]` hook message sent you here, carry out its numbered steps now:
  check the changed files against the request and any project-specific checks it lists,
  and fix what does not meet them.
- Otherwise do this: $ARGUMENTS

Do not invoke this skill again in the same turn.

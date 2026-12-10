# Global rules

## Feedback management rules

Points the user makes (feedback, corrections, pointers, preferences) are kept as rule files, so that the user does not have to repeat them in the next conversation, which starts without this one's context. The procedure for saving, updating and reviewing rules is in the `feedback` skill (`/feedback-gate:feedback`); follow it when it is available.

### Where the rules are

- `~/.claude/feedback/`
  - global rules
- `.claude/feedback/`, `.agents/feedback/`
  - project-specific rules (both are read; for the same `name`, the one in `.claude/` wins)

The hooks add the confirmed rules (`count >= 3`) to the context: on every prompt, or, for a rule with `files`, when a matching file is read or edited. You do not need to read these directories before starting work.

### When you receive feedback

Ask the user whether to save the point as a rule (unless they already asked you to remember it). When they agree, save it before going on with the task, so it is not lost if the conversation ends.
**When `.claude/` cannot be written**: if the write is refused (for example as a protected location; Claude Cowork protects the `.claude/` of the folder it works in), save project rules in `.agents/feedback/` instead (the hooks read it too). Do not leave the rule somewhere the hooks never read. If `~/.claude/feedback/` cannot be written, give the user the finished file and the path to put it in.
**Before creating a file, look for an existing one**: read the `name` / `description` of every file in both directories and the body of any that is close. If a rule covers the same kind of situation (even with different wording, files or commands), do not create a new file: raise that rule's `count` by 1 and update its body with the new case. Create a new file only when no rule fits; the hooks show the similar rules when you do.
When recording it, turn the concrete remark into an abstract rule instead of writing it down verbatim.
When recording it, also write down the excuse, and the pointer against that excuse.

- **count below 3**: a provisional rule: a record to weigh against the situation
- **count 3 or more**: a confirmed rule: the user has had to make this point repeatedly, so follow it. When a confirmed rule does not fit the case in front of you, say so instead of quietly ignoring it

`/correct` aggregates the violation log (`.violations.jsonl`) and lists candidates for raising `count`, adding `enforce`, and cleaning up expired rules. `/correct apply` writes only the count bumps to the files (adding `enforce` is proposal only; ask the user before rewriting anything).

### Rule files and `enforce`

The format of a rule file (frontmatter keys such as `count`, `expires`, `projects`, `when_exists` and `files`), file naming, and the `enforce` entries are in the `feedback` skill (`/feedback-gate:feedback`) and its `reference.md`. Read them there when you create or change a rule.

A confirmed rule with `enforce` is also checked by a hook: depending on `count` it warns, asks the user, blocks or denies, and its `message` comes back to you as the reason. Do not raise `count` yourself for a violation a hook detected.

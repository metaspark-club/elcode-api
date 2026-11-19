# Claude Code instructions

`AGENTS.md` holds this repository's rules and points to the shared rules in the planning repository (`../AGENTS.md`). Codex reads it directly; Claude Code loads it here. Do not add rules to this file.

@AGENTS.md
@../AGENTS.md

- Keep task state in the planning repository's `.agents/progress.md`, not in Claude Code's own task tools or memory.
- For a final review use `/code-review`, and `/simplify` for cleanups.

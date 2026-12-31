# Changelog

Notes for earlier versions are on the
[releases page](https://github.com/thervee/memoria-agent/releases).

## v0.1.3 (2026-12-31)

- The Claude Code session-start hook now calls Memoria's `start_context` once instead of searching with `find_memory` (or `list_memories` outside a project). The digest puts active signed policies first and marks them "active policy". It still costs 1 action.
- The digest tells the agent that `start_context` was already called, so it isn't called and paid for twice, and to use `find_memory` later only when it needs something specific. This is also said when there are no memories yet.
- README: the new start of a session, and what happens without a project (`start_context` includes every project, `save_memory` saves to `default`).
- Needs Memoria v0.6.1 or newer (www.memoriaagent.site already runs it).

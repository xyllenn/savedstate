# Changelog

## v1.0.0 - 2027-01-01

Initial public release under `xyllenn/savedstate`.

### Features

- Zero-commit time machine with per-turn shadow snapshots and safe rewind.
- Lossless rollover capsule with pinned rules, banned dead ends, git diff, project skeleton, and next task.
- Security shield for hardcoded secrets, frontend leaks, SQL injection, XSS, destructive commands, slopsquat installs, frozen paths, and risky diffs.
- Feature contracts for locked export, text, command, and HTTP checks.
- Tamper-locked verification with hashed test files and Bash redirect blocks.
- Local cockpit UI with timeline, contracts, shield scan, handoff capsule, and CSRF-protected rewind.
- SQLite WAL storage with FTS5 recall and secret scrubbing before archiving.
- MCP server with seven tools and dual-era protocol support.
- Zero runtime dependencies on Node.js 22.5 or newer.

### Verification

- 32/32 tests passing on Node.js 22 and 24.
- 77.07% fewer bytes with surgical MCP reads vs full-file reads.
- 100% rule and dead-end retention, 100% secret scrubbing, and 100% guardrail catch rate (12/12).
- 0 extra git commits and 3/3 pre-rewind safety backups.

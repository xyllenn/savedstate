# SavedState

<div align="center">
  <img src="assets/banner.png" alt="SavedState banner" width="100%" style="border:0;" />
</div>

<div align="center">

[![GitHub Release](https://img.shields.io/github/v/release/xyllenn/savedstate?style=flat-square&labelColor=09090b&color=27272a)](https://github.com/xyllenn/savedstate/releases)
[![npm Version](https://img.shields.io/npm/v/savedstate?style=flat-square&labelColor=09090b&color=27272a)](https://www.npmjs.com/package/savedstate)
[![npm Downloads](https://img.shields.io/npm/dm/savedstate?style=flat-square&labelColor=09090b&color=27272a)](https://www.npmjs.com/package/savedstate)
[![CI](https://img.shields.io/github/actions/workflow/status/xyllenn/savedstate/ci.yml?label=CI&style=flat-square&labelColor=09090b&color=27272a)](https://github.com/xyllenn/savedstate/actions/workflows/ci.yml)
[![Node >=22.5](https://img.shields.io/badge/node-%3E%3D22.5-27272a?style=flat-square&labelColor=09090b&color=27272a)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-27272a?style=flat-square&labelColor=09090b&color=27272a)](https://www.npmjs.com/package/savedstate)
[![MIT License](https://img.shields.io/badge/license-MIT-27272a?style=flat-square&labelColor=09090b&color=27272a)](LICENSE)

</div>

<p align="center">
  <a href="#features">Features</a> |
  <a href="#quick-start">Quick Start</a> |
  <a href="#benchmarks">Benchmarks</a> |
  <a href="#cockpit-ui">Cockpit UI</a> |
  <a href="#commands">Commands</a>
</p>

## What is SavedState?

SavedState is a zero-dependency tool for AI coding agents that removes the need to rely on lossy autocompact. Instead of letting an agent fill up its context window and forget your rules or repeat old mistakes, SavedState tracks token usage, starts a fresh session before quality drops, and carries over your exact rules and past fixes from a local SQLite database. It also cuts token use by 77% by loading only the specific functions the agent needs, blocks risky code or edits to locked tests, and takes hidden Git snapshots so you can rewind any bad turn without adding messy commits.

## Features

- Surgical reads: a skeleton map plus single-symbol slices cut read bytes by 77.07% in the local benchmark.
- Lossless rollover capsule: pinned human rules, banned dead ends, git diff, project skeleton, and next task.
- Zero-commit time machine: shadow snapshots per prompt and safe rewind with an automatic pre-rewind backup.
- Security shield: catches hardcoded keys, frontend secret leaks, SQL injection, XSS, destructive commands, typosquat installs, and risky diffs.
- Feature contracts: locked export, text, command, and HTTP checks catch regressions after a turn.
- Tamper-locked verification: hash-locks tests and configs, and blocks edits and shell redirects to locked paths.
- Local cockpit: dark-mode dashboard with timeline, contracts, shield scan, handoff capsule, and CSRF-protected rewind.
- Privacy firewall: scrubs secrets before archiving and blocks reads of sensitive env and key files.
- Offline recall: SQLite WAL plus FTS5 full-text search over archived turns.
- Zero runtime dependencies: uses built-in `node:sqlite`; `node-pty` is optional.

## Comparison

| Capability | Native Autocompact | SavedState |
| --- | --- | --- |
| Context handoff | Lossy summary | Lossless capsule with pinned rules, dead ends, skeleton, git diff, and next task |
| Rewind | Not available | Per-turn shadow snapshots and file rewind with safety backup |
| Security | Not available | In-process code, bash, slopsquat, and blast-radius shield |
| Feature contracts | Not available | Locked export, text, command, and HTTP checks |
| Verification integrity | Agent can edit tests | Hash-locked tests and bash redirect blocks |
| History hygiene | Not applicable | 0 extra git commits |
| Rollover control | Built-in threshold | 75% soft rollover, 88% hard ceiling, circuit breaker |
| Footprint | Built into agent | 0 runtime dependencies, native SQLite |

## Quick Start

```bash
npm install -g savedstate
savedstate init
savedstate run <agent>
savedstate ui
```

Requirements: Node.js >= 22.5.0. Optional: `npm install node-pty` for full TUI support. On macOS and Linux, the bundled Python 3 PTY bridge works without `node-pty`.

`savedstate init` configures project `.mcp.json`, optionally patches `.agents/mcp.json` with `--agents`, and asks before patching global configs for Claude Code, Cursor, Gemini CLI, and OpenAI Codex. Use `--local-only` to skip global configs and `--yes` to approve non-interactively.

## Benchmarks

Measured locally on Node 24.16.0 (Windows) using the `bench/` suite.

| Category | Metric | Measured Result |
| --- | --- | --- |
| Token Savings | Surgical MCP (`skeleton` map + `faultSymbol`) vs full-file reads (5 symbols) | 77.07% fewer bytes / 77.06% fewer est. tokens (13,366 -> 3,066) |
| Memory Integrity | Pinned rules retained verbatim in `active-capsule.md` | 100% (10/10) |
| Memory Integrity | Banned dead-end errors retained in `active-capsule.md` | 100% (5/5) |
| Secret Scrubbing | Fake API keys, JWTs, and DB passwords redacted from archive and capsule | 100% (3/3) |
| Offline Recall | SQLite FTS5 `recall` latency (50 archived pages) | 0.064 ms median |
| Security Shield | In-process code, bash, slopsquat, and blast-radius scans | 100% caught (12/12, 0.251 ms avg) |
| Pre-Tool and Contracts | PreToolUse hooks, locked tests, and feature contracts | 100% caught (12/12, 17.75 ms avg; contract check 2.57 ms) |
| Time-Machine | Shadow `snapshotTurn()` latency (10 runs) | 168-185 ms median |
| Time-Machine | Full `rewindToTurn()` latency (3 runs) | 416-427 ms median |
| Git Hygiene | Extra commits added to `git log` | 0 |
| Rewind Safety | Automatic pre-rewind safety backups | 3/3 created |
| Footprint | Runtime dependencies and tests | 0 runtime dependencies, 32/32 tests passing |

## Cockpit UI

```bash
savedstate ui --port 4747
```

Open `http://127.0.0.1:4747`. The local dark-mode cockpit shows live timeline turns, feature contracts, shield scan results, and the cross-agent handoff capsule. Mutating endpoints use a per-session CSRF token. Rewind preview is read-only; applying a rewind saves a pre-rewind safety snapshot first.

## Commands

<details>
<summary>Command Reference</summary>

- `savedstate init [--yes] [--local-only] [--agents]`: Configure project MCP files and optional global agent configs. `--agents` patches `.agents/mcp.json`.
- `savedstate uninstall [--yes]`: Remove SavedState hooks and MCP entries from configured clients.
- `savedstate run [--limit=160000] [--inject=auto|file|stdin] <agent> [args...]`: Wrap any coding agent in an interactive PTY with live token tracking, 75% soft rollover, 88% hard ceiling, and automatic safe rollback on repeated error loops.
- `savedstate ui [--port 4747]`: Start the local cockpit on `http://127.0.0.1:<port>`.
- `savedstate timeline [limit]`: List recent per-turn shadow snapshots with turn ID, prompt, and summary.
- `savedstate rewind <turnId|-1> [--dry-run]`: Preview or restore the working tree to a turn snapshot. A safety snapshot is saved first.
- `savedstate shield`: Scan `src/` for hardcoded secrets, SQL injection, frozen path edits, and other critical risks. Exits 1 when blocked.
- `savedstate contracts [auto|run|list]`: Discover starter feature contracts, run saved contracts, or list saved contracts.
- `savedstate freeze <path...>` / `unfreeze <path...>`: Add or remove paths in `frozenPaths` so the Safety Shield blocks edits there.
- `savedstate pin <slot> <value> [watchFile|--unwatch]`: Set a human-owned rule slot. Overwriting a slot stamps the previous value as rejected and refreshes the watched file hash.
- `savedstate unpin <slot>` / `sync [slot]`: Remove a rule slot or re-sync watched file hashes after manual edits.
- `savedstate lock-check "<command>" [lockedPathOrGlob...] [--exact]`: Lock an external verification command and hash-lock test files, directories, or globs. New files in locked directories or globs fail verification.
- `savedstate verify`: Run the locked verification command. Passing clears dead ends and refreshes the safe rollback baseline.
- `savedstate capsule [nextTask...]`: Write a fresh lossless handoff capsule to `.savedstate/active-capsule.md`.
- `savedstate config [key] [value]`: View or update `.savedstate/config.json` settings.
- `savedstate doctor` / `status` / `history` / `vacuum`: Inspect health read-only, show active session telemetry, list session history, or reclaim SQLite disk space.
- `savedstate rollback` / `clear-dead-ends`: Restore the pre-session baseline or clear banned errors.
- `savedstate mcp`: Start the MCP server on stdio.
- `savedstate version`: Print the installed version.

</details>

<details>
<summary>MCP Tools</summary>

| Tool | Description |
| --- | --- |
| `savedstate_map` | Cache-aligned frozen rule prefix, project skeleton, dynamic drift, and dead ends. |
| `savedstate_fault` | Read one symbol slice plus blast-radius callers. |
| `savedstate_recall` | SQLite FTS5 search or exact page lookup, fenced as read-only data. |
| `savedstate_verify` | Run the tamper-checked locked verification command. |
| `savedstate_capsule` | Generate a lossless handoff capsule on demand. |
| `savedstate_contracts` | Run saved feature contracts and return a pass/fail summary. |
| `savedstate_rewind` | List recent turns or preview a rewind safely (`dryRun: true`). MCP never mutates files. |

</details>

<details>
<summary>Configuration</summary>

Stored in `.savedstate/config.json`.

| Key | Default | Description |
| --- | --- | --- |
| `tokenLimit` | `160000` | Token ceiling used for rollover thresholds. |
| `rolloverRatio` | `0.75` | Soft rollover threshold as a share of `tokenLimit`. |
| `hardRolloverRatio` | `0.88` | Hard ceiling that interrupts immediately. |
| `errorCooldownMs` | `15000` | Minimum delay before the same error is counted again. |
| `deadEndThreshold` | `2` | Repeat count that bans an error signature. |
| `deadEndTtlHours` | `24` | Hours before a banned dead end expires. |
| `maxArchiveRows` | `50000` | Page archive cap before pruning. |
| `maxSkeletonFiles` | `150` | Maximum files in the capsule skeleton. |
| `maxRolloversPerMinute` | `3` | Trigger limit before the circuit breaker pauses rollover. |
| `guardEnvFiles` | `true` | Block reads of `.env` and private key files. |
| `autoRollback` | `true` | Restore a safe baseline on repeated error loops. |
| `shieldEnabled` | `true` | Enable Safety Shield checks in `PreToolUse`. |
| `frozenPaths` | `[]` | Paths the Safety Shield blocks from edits. |
| `ignorePatterns` | Sponsored/ad regex list | TUI noise patterns stripped before archiving, error matching, and token counting. |

Environment overrides: `SAVEDSTATE_TOKEN_LIMIT` and `SAVEDSTATE_ROLLOVER_RATIO`.

</details>

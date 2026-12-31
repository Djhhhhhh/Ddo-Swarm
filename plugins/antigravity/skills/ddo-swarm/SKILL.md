---
name: ddo-swarm
description: >-
  Launch and review Ddo-Swarm autonomous runs from Antigravity: configure and
  trigger `ddo-swarm flow` for a project, open the interactive single-page
  Ddo-Swarm workbench UI (live auto-sync, branching Pipeline DAG, single-run
  4-dimension evaluation lattice, per-step 3-actor audit, and role-filtered
  event stream), and diagnose failed or quarantined spans. Use whenever the
  user wants to run, inspect, or audit a Ddo-Swarm autonomous loop.
---

# Ddo-Swarm Trigger & Workbench Skill

`Ddo-Swarm` is an autonomous execution and verification engine (CLI + lossless
Git snapshots + anti-cheating external eval gate + SQLite WAL ledger). This
plugin pairs chat-driven launching with the native **Ddo-Swarm Workbench** UI.

## 1. Triggering a New Swarm Run from Chat

When the user asks to run or optimize a task with `Ddo-Swarm` (or clicks
**`+ 发起运行`** in the workbench top bar):

1. Confirm 3 inputs with the user if not already given:
   - **Goal (`flow.prompt`)**: what the autonomous loop should build or optimize;
   - **Objective verifier (`eval.command` + optional `protectedPaths` & `metric`)**: the test or benchmark command that decides Keep vs Reset;
   - **Budget (`strategy.mode`: `ratchet` or `window`, `maxSteps`, `profileName`)**.
2. Write a temporary flow spec JSON (e.g., `/tmp/ddo-swarm-task.flow.json`) and
   launch `ddo-swarm flow --spec <path> --report --json` (using `ddo-swarm` if
   globally linked, or `node <Ddo-Swarm-repo>/bin/ddo-swarm.js flow ...`).
3. Immediately call `open_dashboard` so the native workbench opens in the side
   pane and silently live-syncs every 1 second while the run is active (and
   watches every 3 seconds when idle).

## 2. Reviewing & Auditing Existing Runs

- Call `open_dashboard` (`{}` or `{ "runId": "<id>" }`) to open the single-page
  native workbench (top custom run switcher, branching Pipeline DAG, single-run
  4-dimension evaluation lattice, per-step 3-actor audit, launch config &
  sub-agent lineage, and role-badged event stream).
- Call `get_overview` or `get_run_detail` when answering questions about how a
  run was created, why a step was reset/quarantined, or overall evaluation
  health.
- Never invent run history or metrics. If `hasLedger` is `false`, guide the
  user to launch a real `ddo-swarm flow` or run the demo seeder script.

Connects Cognition's Devin CLI to Paseo over the Agent Client Protocol (ACP) with Devin-aligned model selection.

## What it does

- Registers a `Devin` (`devin-acp`) provider backed by `devin acp`.
- Organizes models by family (`Adaptive`, `Fusion`, `Recommended`, and all remaining model families) instead of a flat list of 121 combined strings.
- Populates accurate per-model thinking effort tiers and speed options (`Standard`, `Fast`, `Ultrafast`) from `devin models list --format json` without probing every model sequentially over ACP.
- Collapses Fusion pairings into a single `Fusion` model entry with dedicated `Lead`, `Effort`, `Sidekick`, and `Fast Mode` controls, plus a composer model picker modal displaying context windows and token pricing.

## Setup

- Install Devin CLI (`devin`) on the Paseo daemon host and sign in with `devin auth login`.
- Requires Paseo 0.18.1 or later on macOS, Linux, or Windows where `devin acp` is supported.
- Does not modify or remove any existing custom `devin` provider entry in Paseo configuration.

## Data and permissions

- Runs the local `devin` binary on the daemon host to inspect version, authentication status, model inventory, and ACP sessions.
- Prompts, workspace files, and tool results are sent to Devin through your authenticated Devin CLI session under your Devin account's data policy.
- Does not store credentials or send telemetry outside the local `devin` CLI.

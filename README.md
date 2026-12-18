# paseo-plugin-devin

Paseo provider plugin for Cognition's Devin CLI (`devin acp`) with Devin-aligned model selection, per-model thinking effort levels, Speed (`Standard` / `Fast` / `Ultrafast`), and structured Fusion (`Lead` + `Effort` + `Sidekick` + `Fast Mode`) switching.

![Devin Model Picker in Paseo](assets/screenshot.png)

## Prerequisites

- Install Cognition's Devin CLI (`devin`) on the Paseo daemon host and sign in with `devin auth login`.
- Paseo `>=0.18.0`.

## Install

Install from GitHub with Paseo:

```bash
paseo plugin add https://github.com/edynasty/paseo-plugin-devin
```

Or install from a local checkout:

```bash
paseo plugin install /path/to/paseo-plugin-devin
paseo plugin ls
```

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin reload devin-provider
```

## Architecture

- `server/models.ts`: Enriches live `devin acp` model options with `devin models list --format json` so every model gets accurate per-model thinking options, speed options, context windows, cost tiers, and cost summaries without probing every model sequentially over ACP.
- `server/cost.ts`: Parses Devin CLI per-1M USD token pricing, reads deduplicated per-message token usage from `~/.local/share/devin/cli/sessions.db` in read-only mode, computes session and per-turn USD deltas (including Fusion Lead/Sidekick breakdowns), and formats Paseo native metrics.
- `server/provider.ts`: Wraps `devin acp` with `runAcpProvider()`, maps the virtual `fusion` model ID plus `fusion_lead`, `fusion_sidekick`, and `speed` settings onto live Devin ACP `session/set_config_option` calls, preserves effort/speed across Lead/Sidekick changes, and enriches `session.usage`, `session.metrics`, and `session.turn` with live cost data.
- `client/model-picker.tsx`: Cross-platform React Native composer action and Devin.app-aligned split modal (`Adaptive`, `Fusion` with `Lead` / segmented `Effort` / cost-badged `Sidekick` / `Fast Mode` rate diff / structured `Pricing` card, `Recommended`, `All Models`, cost tier pills, and search).

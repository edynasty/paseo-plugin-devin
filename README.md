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

- `server/models.ts`: Enriches live `devin acp` model options with `devin models list --format json` so every model gets accurate per-model thinking options, speed options, context windows, and cost summaries without probing every model sequentially over ACP.
- `server/provider.ts`: Wraps `devin acp` with `runAcpProvider()`, maps the virtual `fusion` model ID plus `fusion_lead`, `fusion_sidekick`, and `speed` settings onto live Devin ACP `session/set_config_option` calls, and preserves effort/speed across Lead/Sidekick changes.
- `client/model-picker.tsx`: Cross-platform React Native composer action and modal matching Devin Desktop's model picker layout (`Adaptive`, `Fusion` with `Lead` / `Effort` / `Sidekick` / `Fast Mode` / `Cost`, `Recommended`, `All Models`, and search).

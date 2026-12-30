# herdr-ai-usage-side-tracker

A herdr-app UI mod (`monitor`): system load and AI subscription usage in the sidebar.

## What it shows

- **System** block: CPU, RAM and VRAM bars (VRAM needs `nvidia-smi`).
- **AI usage** block: one ring pair per provider (weekly window outside, 5-hour window inside), reset times, the week's token total, and `+` to add a provider.
- **Detail column** beside the sheet: every limit per provider. Clicking a sidebar block toggles it.

Requires Node >= 22 on `PATH`.

## Install

1. Copy `mods/monitor/` to `<appHome>/mods/monitor/` in herdr-app. The folder must keep that path: the mod runs `<appHome>/mods/monitor/collect.mjs`.
2. Add the blocks below to `<appHome>/layouts/studio.json`.

Sidebar blocks (children of the sidebar column, above the footer):

```json
{
  "id": "monitor-system",
  "type": "block",
  "content": {
    "mod": "monitor",
    "props": {
      "part": "system"
    }
  },
  "size": {
    "px": 48
  }
},
{
  "id": "monitor-usage",
  "type": "block",
  "content": {
    "mod": "monitor",
    "props": {
      "part": "usage"
    }
  },
  "size": {
    "px": 156
  }
}
```

Collapsible detail column (a child of the `sheet` row, hidden by default). When it opens, the mod hides the `studio` and `routers` columns, if the layout has them, and takes over their width.

```json
{
  "id": "monitor",
  "type": "column",
  "children": [
    {
      "id": "monitor-body",
      "type": "block",
      "content": {
        "mod": "monitor",
        "props": {
          "part": "panel"
        }
      }
    }
  ],
  "size": {
    "px": 340
  },
  "min": 260,
  "max": 700,
  "hidden": true,
  "padding": [
    1,
    0
  ]
}
```

## Providers

| id | Name | Shown | Source |
|---|---|---|---|
| `omp` | omp | always (ring hidden without `omp`) | `omp usage --json` |
| `claude` | Claude | always | Claude Code sign-in (`$CLAUDE_CONFIG_DIR` or `~/.claude`), with omp as fallback |
| `agy` | agy | always | `agy usage` |
| `codex` | Codex | once added | `codex app-server` |
| `openrouter` | OpenRouter | once added | `OPENROUTER_API_KEY`, or the key saved by opencode, pi or omp |

Tokens and keys are sent only to their own host, and are never refreshed, written or printed.

Optional: where Omarchy usage records exist (`$XDG_STATE_HOME/omarchy/agents/usage/<id>.json`, default `~/.local/state/...`), they are read first. Without them the weekly token total is counted from Claude Code and pi/omp session files.

## Collector CLI

```sh
node mods/monitor/collect.mjs <mode> [--refresh]
node mods/monitor/collect.mjs add|remove <id>
```

`<mode>` is `system`, a provider id, `agy-extra` (needs an Omarchy `agy` record), `omarchy` (week's tokens and extra agents) or `providers`. `add` and `remove` accept `codex` and `openrouter`.

Prints one JSON object. Exit code 1: the source gave no result. Exit code 2: unknown mode or id.

## State

Directory: `$XDG_STATE_HOME/herdr-monitor/`; otherwise `%LOCALAPPDATA%\herdr-monitor\` on Windows and `~/.local/state/herdr-monitor/` elsewhere. It is outside `mods/` because a write there hot-reloads the mod.

| File | Content |
|---|---|
| `providers.json` | added provider ids |
| `claude-limits.json` | last Claude limits |
| `tokens.json` | session token count cache |

## Tests

```sh
npm test
```

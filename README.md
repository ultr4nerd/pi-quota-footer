# pi-quota-footer

A footer for [pi](https://pi.dev) that shows how much of your **Claude** or **ChatGPT** subscription you have left, whether you are on pace, and how full the context window is.

```
~/projects/app • fix-login                                                         main
────────────────────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────────────────────
5h ▮▮▮▮▮▮▮▮▮▮ 60% 2h00m  7d ▮▮▮▮▮▮▮▮▮▮ 40% 1d7h  Fable ▮▮▮▮▮▮▮▮▮▮ 99% 1d7h  │ Opus 5.5 ▮▮▮▮▮▮▮▮▮▮ 13%
```

- **Quota bars** for each limit window: the 5-hour session, the weekly limit, and per-model weekly limits when your plan has them.
- **Pace marker**: one underlined cell per bar shows where you would be if you spread the quota evenly over the window.
- **Context bar** for the current model.
- **Responsive**: drops detail as the terminal narrows, and never wraps.
- **Gentle on rate limits**: reads usage from response headers when possible, shares one cache across all pi windows, and backs off on errors.

## Install

```bash
pi install git:github.com/<owner>/pi-quota-footer
```

Then run `/reload` or restart pi. It replaces pi's built-in footer; only one footer extension can be active at a time.

## Reading the footer

### Quota bars

Bars and percentages show what is **left**. The color depends only on how much is left:

| Left | Color |
|---|---|
| 30% or more | green |
| 20–29% | yellow |
| 10–19% | orange |
| under 10% | red |

The time after each percentage is when that window resets (`2h00m`, `1d7h`). ChatGPT also shows available limit-reset credits (`2 resets`).

### Pace marker

The underlined cell marks the share of **time** left in the window. Compare it with the fill:

- Fill reaches past the marker: you have more quota left than time. You are on pace.
- Fill stops before the marker: you are spending faster than the window refills.

Example: 2 hours are left in a 5-hour window, so the marker sits at 40%. With 60% of the quota left, the fill reaches past it.

### Context

The bar after the model name shows how much of the context window is **used**: blue below 70%, then yellow, orange from 85%, and red from 95%.

### Stale data

A window that has not been updated for 30 minutes, or whose reset time has passed, is drawn dimmed and the line ends with `?`. If nothing could be loaded yet, the footer shows `usage: no data`. Run `/quota-footer` to see why.

## Where the numbers come from

| | Source | How often |
|---|---|---|
| Claude 5h and weekly | Rate-limit headers on every Claude response | Every response, no extra requests |
| Claude per-model limits | Claude's OAuth usage endpoint | At most every 15 minutes |
| ChatGPT | ChatGPT's usage endpoint | At most every 5 minutes |

These usage endpoints are not public, documented APIs. They can change without notice; when a response has an unexpected shape, the footer keeps the last good data.

Credentials are only used when the active model talks directly to the provider's own API. Custom base URLs and proxies are skipped. Requests never follow redirects. The cache file (`~/.pi/agent/cache/quota-footer.json`) holds usage numbers only, never tokens.

### Claude

Uses your existing pi login (`/login` with a Claude subscription). API keys have no subscription quota, so nothing is shown for them.

### ChatGPT and the Codex login (opt-in)

pi's ChatGPT sign-in can run models, but it is not allowed to read subscription usage. The [Codex CLI](https://github.com/openai/codex) login is. If you use Codex, you can let this footer borrow that login to read your usage:

```json
// ~/.pi/agent/settings.json
{
  "quotaFooter": { "codexFallback": true }
}
```

With `codexFallback` on, the footer:

- **reads** `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`),
- sends that token **only** to `https://chatgpt.com/backend-api/wham/usage`, to read your usage,
- **never** writes, refreshes, or copies the login anywhere.

Codex refreshes its own login when you use it. If you have not used Codex for a while and its login expires, the ChatGPT bars turn dim until you open Codex again.

This setting is only read from your personal settings file. A project's `.pi/settings.json` cannot turn it on.

If your pi login already carries a ChatGPT account (for example the `openai-codex` provider), the Codex file is not needed or read.

## Settings

Add a `quotaFooter` object to `~/.pi/agent/settings.json` (or a project's `.pi/settings.json`), then `/reload`. Defaults:

```json
{
  "quotaFooter": {
    "palette": "theme",
    "barCells": 10,
    "showResets": true,
    "showContextBar": true,
    "showPathLine": true,
    "codexFallback": false
  }
}
```

| Setting | Description |
|---|---|
| `palette` | `"theme"` uses your pi theme's success, warning, and error colors. `"catppuccin"` uses Catppuccin Mocha on dark themes and Latte on light ones. |
| `barCells` | Cells per quota bar at full width, 3–20. |
| `showResets` | Show time until each window resets. |
| `showContextBar` | Show a bar next to the context percentage. |
| `showPathLine` | Show the path, session name, extension statuses, and git branch above the editor. |
| `codexFallback` | Read the Codex CLI login for ChatGPT usage. See above. Personal settings only. |

## Commands

`/quota-footer` shows the current source, each window's numbers and age, the last error, and why usage may be missing.

## Limitations

- Claude and ChatGPT subscriptions only.
- Several Claude accounts on one machine share one cache entry.
- Interactive terminal only (no RPC or print mode).

## Development

```bash
npm install
npm run check   # typecheck + tests
pi -e ./src/index.ts
```

## License

MIT

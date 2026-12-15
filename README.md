# pi-quota-footer

A footer for [pi](https://pi.dev) that shows how much of your **Claude** or **ChatGPT** subscription you have left, whether you are on pace, and how full the context window is.

![pi-quota-footer showing Claude and ChatGPT quota bars in every state](https://raw.githubusercontent.com/ultr4nerd/pi-quota-footer/main/docs/screenshot.png)

- **Quota bars** for the 5-hour session, the weekly limit, and per-model weekly limits when your plan reports them. Plans without a 5-hour limit (such as Claude Ultra on verified accounts) show only their weekly bars.
- **Pace marker**: one underlined cell per bar shows where you would be if you spread the quota evenly over the window.
- **Context bar** for the current model.
- **Responsive**: drops detail as the terminal narrows, and never wraps.
- **Gentle on rate limits**: reads Claude usage from response headers, shares one cache across all pi windows, and backs off on errors.

Tested with pi 1.10. Interactive terminal (TUI) only.

## Install

```bash
pi install npm:pi-quota-footer
# or from GitHub
pi install git:github.com/ultr4nerd/pi-quota-footer
```

Then run `/reload` or restart pi. It replaces pi's built-in footer; only one footer extension can be active at a time.

## Reading the footer

### Quota bars

Bars and percentages show what is **left**. The color depends only on how much is left:

| Left | Color |
|---|---|
| 30% and above | ok (green) |
| 20% to under 30% | caution (yellow) |
| 10% to under 20% | low (orange) |
| under 10% | critical (red) |

With the default `theme` palette these are your pi theme's success and warning colors, a warning/error blend, and the error color.

The time after each percentage is how long until that window resets, rounded down (`2h00m`, `1d7h`; days omit minutes). ChatGPT also shows available limit-reset credits (`2 resets`).

### Pace marker

The underlined cell marks the share of **time** left in the window, rounded to a cell. Compare it with the fill:

- Fill reaches past the marker: you have more quota left than time. You are on pace.
- Fill stops before the marker: you are spending faster than the window refills.

Example: 2 hours are left in a 5-hour window, so the marker sits at 40%. With 60% of the quota left, the fill reaches past it.

The marker appears only on visible bars whose reset time and window length are known and current.

### Context

The bar after the model name shows how much of the context window is **used**: below 70% it uses the palette's context color (your theme's link color by default), then caution from 70%, low from 85%, and critical from 95%.

### Stale and missing data

A window is drawn dimmed, and the quota section ends with `?`, when it was last updated 30 minutes ago or more, when its reset time has passed, or when the login used to read it has expired.

If a request fails before any data was loaded, the footer shows `usage: no data`. While the first request is still running, nothing is shown. Run `/quota-footer` to see why usage is missing.

### Narrow terminals

As the width shrinks, the footer drops, in order: per-model bars, then shortens the other bars, then all bars (quota and context), then reset times, reset credits and full labels, then the quota section, and finally shortens the model name. The context percentage stays as long as it fits. The line above the editor drops extension statuses first, then shortens the path, and may drop the branch.

## Where the numbers come from

| | Source | How often |
|---|---|---|
| Claude 5h and weekly | Rate-limit headers on Claude responses that include them | Every such response, no extra requests |
| All Claude windows, including per-model limits | Claude's OAuth usage endpoint | At most one request every 15 minutes per account |
| ChatGPT | ChatGPT's usage endpoint | At most one request every 5 minutes per account |

Requests are also considered at startup, on model changes, and when a response finishes, but the limits above are shared by all pi windows on the machine: each window checks the shared cache first, and only one window can start a request per account in any given minute. After a failure, the wait doubles each time (up to 1 hour), and a server's `Retry-After` is honored (up to 6 hours).

If the cache directory is not writable, each pi window falls back to its own in-memory cache with the same limits, but windows no longer coordinate with each other; `/quota-footer` says so.

These usage endpoints are not public, documented APIs and can change without notice. If a response has an unexpected shape, the footer keeps the last good data and reports it in `/quota-footer`. A response that omits a window drops it, unless that window was updated from response headers after the request started. Supported shapes: Claude's `limits` list and the older `five_hour` / `seven_day` / `seven_day_opus` / `seven_day_sonnet` fields; ChatGPT's primary and secondary `rate_limit` windows (other metered features are not shown).

### Privacy and credentials

- A usage request is only made when the active model talks directly to the provider's own API with a subscription (OAuth) login. Models or logins with custom base URLs are skipped. This does not cover a network-level proxy configured for the whole process.
- Claude response headers are read only while the active model passed those checks. pi does not tell extensions which URL a response came from, so this relies on the model's configuration.
- Usage requests go to fixed first-party URLs (`https://api.anthropic.com/api/oauth/usage`, `https://chatgpt.com/backend-api/wham/usage`) and never follow redirects.
- Credentials are resolved through pi, which may refresh its own login as it normally does.
- The cache lives in pi's agent directory (by default `~/.pi/agent/cache/quota-footer/`). It stores quota percentages, labels, timestamps, an error code, and coordination data; ChatGPT entries are keyed by a one-way hash of the account id. It never stores tokens or raw error messages. Files are created with mode `0600`.

### Claude

Uses your existing pi login (`/login` with a Claude subscription). API keys have no subscription quota, so nothing is shown for them.

### ChatGPT and the Codex login (opt-in)

There are two ways pi can be signed in to ChatGPT:

- The `openai-codex` provider's login usually carries your ChatGPT account. The footer uses it directly; nothing else is read.
- pi's direct ChatGPT sign-in for the `openai` provider can run models, but it is not allowed to read subscription usage.

For the second case, if you use the [Codex CLI](https://github.com/openai/codex), you can let the footer borrow the Codex login to read your usage:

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

Things to know:

- It is only used when pi itself is signed in to ChatGPT with a subscription login (not an API key) for an OpenAI model on OpenAI's own API.
- It shows the usage of whatever account Codex is signed in to. If that differs from pi's account, the numbers are for the Codex account.
- Codex refreshes its own login when you use it. If its login has expired, the ChatGPT bars turn dim on the next check (within about 5 minutes) and no request is made until you open Codex again.
- This setting is only read from your personal settings file. A project's `.pi/settings.json` cannot turn it on.

## Settings

Add a `quotaFooter` object to `~/.pi/agent/settings.json` (or a project's `.pi/settings.json`, except `codexFallback`), then `/reload`. Defaults:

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
| `palette` | `"theme"` uses your pi theme's colors. `"catppuccin"` uses Catppuccin-inspired colors: Mocha on dark themes, Latte on light ones. `"ultramarine"` uses the Hermes Agent hues, lightened on dark themes and darkened on light ones. |
| `barCells` | Cells per quota bar at full width, 3–20. |
| `showResets` | Show time until each window resets. |
| `showContextBar` | Show a bar next to the context percentage. |
| `showPathLine` | Show the path, session name, extension statuses, and git branch above the editor. |
| `codexFallback` | Read the Codex CLI login for ChatGPT usage. See above. Personal settings only. |

## Commands

`/quota-footer` shows the current source, each window's numbers and age, the last error, and why usage may be missing.

## Limitations

- Claude and ChatGPT subscriptions only.
- Several Claude accounts on one machine share one cache entry. After switching accounts (logging in again), numbers may briefly show the previous account until the next update.
- Interactive terminal only (not RPC, JSON, or print mode).
- Coordination between pi windows is best effort and uses no locks. If two windows write the cache at the same instant, the last write wins; at worst one reading is lost until the next update. Requests can very rarely start twice right at a minute boundary.
- Large system clock jumps can briefly let an extra request through or delay one.
- Claude response headers are attributed to the active model's configuration; pi does not expose which URL a response came from.

## Development

Requires Node.js 22.19 or later.

```bash
npm install
npm run check   # typecheck + tests
pi -e ./src/index.ts
```

pi provides `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` at runtime; they are only dev dependencies here.

`npm run screenshot` regenerates `docs/screenshot.png` from mock data (needs `rsvg-convert`).

## License

MIT

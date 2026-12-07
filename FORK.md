# About this fork

This is an unofficial fork of [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) (CloudCLI / Claude Code UI). It tracks upstream and adds a small number of changes on top. It is not affiliated with or endorsed by the upstream project or Anthropic. Upstream's [AGPL-3.0 license](LICENSE) applies to everything here.

## Added: weekly usage bar

An always-visible bar at the top of the workspace for your Claude Code weekly limit:

- **Used** — share of the weekly limit consumed, from Anthropic's account usage endpoint (`/api/oauth/usage`, the same one Claude Code uses; see caveats).
- **Elapsed** — how much of the reset-to-reset week has passed, drawn as a marker on the bar and a thin time track under it.
- **Segments** — the consumed part is split per day. The split uses your local Claude Code request counts (assistant responses in `~/.claude/projects/**/*.jsonl`), the same measure as the "share of your requests" chart on claude.ai. A **Day / 24h** toggle switches between calendar days and 24h blocks aligned with the weekly reset.
- When you are ahead of pace it shows the **catch-up** time (how long until elapsed time reaches what you have used) and the time left until the reset.

Code: `server/modules/usage` (`GET /api/usage/weekly`) and `src/modules/usage`.

### Caveats

- It reads the OAuth login Claude Code stores in `~/.claude/.credentials.json` and calls an **undocumented** Anthropic endpoint. That endpoint can change or disappear, and it rate-limits quickly. The server caches readings for 3 minutes, backs off on HTTP 429 and keeps the last good reading in `~/.cloudcli/weekly-usage-cache.json`. The token is only sent to `api.anthropic.com` and is never logged or returned to the browser.
- The per-day split only knows about requests made on the machine running the server. Usage from other devices counts toward the weekly total but cannot be assigned to a day.
- Anthropic's weekly counter can lag behind your real use by a few hours, so a fresh week may briefly read 0%.
- Without a login or network the bar shows time elapsed only, once a first reading has been saved.

## Staying in sync with upstream

```bash
node scripts/sync-upstream.mjs   # fetch upstream, merge into main, reinstall if needed, rebuild, push origin
```

It aborts without changes on a merge conflict. The in-app **Update** button runs the same script. Restart the server afterwards.

To use this fork instead of the npm package: clone it, `npm ci && npm run build`, then `npm link` so the `cloudcli` command points here.

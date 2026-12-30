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

## Live dictation with Gemini

With a Gemini API key the mic button streams to `gemini-transcribe-live-1`: words appear in the input box while you speak, **Stop** leaves the text to edit, **Send** or Enter stops and sends. If the live connection fails, the recording goes to `gemini-transcribe-1`, and after that to the configured voice backend (`VOICE_API_BASE_URL`), so nothing said is lost. Read-aloud is unchanged.

| Variable | Meaning |
|---|---|
| `VOICE_GEMINI_API_KEY_FILE` | File holding the key. Unset = feature off. |
| `VOICE_GEMINI_LANGUAGES` | Comma-separated BCP-47 codes, e.g. `en-US`. Empty = detect. |
| `VOICE_VOCABULARY_FILE` | Names and jargon, one per line (default `~/.cloudcli/voice-vocabulary.txt`). Read on every use. |

The key stays on the server; the browser gets a single-use token. On Google's free tier the audio may be used to improve Google's products. Code: `server/modules/voice`, `src/modules/chat/utils/liveDictation.ts`.

## Staying in sync with upstream

```bash
node scripts/sync-upstream.mjs   # fetch upstream, merge into main, reinstall if needed, rebuild, push origin
```

It aborts without changes on a merge conflict. The in-app **Update** button runs the same script.

- Dependencies unchanged: rebuilds in place; restart the server afterwards.
- Dependencies changed (`package-lock.json` differs from `node_modules`): `npm ci` cannot run beside a live server, so a detached helper stops the server, reinstalls, rebuilds (rolling back to the pre-merge commit on failure), pushes and releases `~/.cloudcli/update.lock`. A supervisor must restart the server and wait while that lock exists: `start-cloudcli.ps1` on Windows, `deploy/linux/cloudcli-supervisor.sh` on Linux. Log: `~/.cloudcli/update.log`. Optionally set `CLOUDCLI_START_COMMAND` to run a command once the update finishes.
- `--inline` runs everything in the current process (use it from a terminal with the server stopped).

To use this fork instead of the npm package: clone it, `npm ci && npm run build`, then `npm link` so the `cloudcli` command points here.

## Running on Linux

Nothing in the fork is Windows-specific; only the supervisor differs.

```bash
sudo apt install build-essential python3 git        # toolchain for the native modules (better-sqlite3, node-pty)
git clone https://github.com/wrapperNo1/claudecodeui-fork.git && cd claudecodeui-fork
git remote add upstream https://github.com/siteboon/claudecodeui.git
npm ci && npm run build && npm link                 # `cloudcli` on PATH (use a user-writable npm prefix)
# keep it running, restart-safe during updates:
mkdir -p ~/.config/systemd/user && cp deploy/linux/cloudcli.service ~/.config/systemd/user/
$EDITOR ~/.config/systemd/user/cloudcli.service     # set the ExecStart path
systemctl --user daemon-reload && systemctl --user enable --now cloudcli && loginctl enable-linger "$USER"
```

`deploy/linux/cloudcli-supervisor.sh` is the equivalent of `start-cloudcli.ps1`: restart with backoff, log to `~/.cloudcli/logs`, wait on `update.lock`. Shell scripts are forced to LF via `.gitattributes`.

## Claude in Chrome from CloudCLI sessions

Every Claude session started by CloudCLI passes `--chrome` (`extraArgs.chrome` in `claude-runtime.provider.ts`), so the `mcp__claude-in-chrome__*` tools load (deferred: load them with ToolSearch). Needs, once per OS: the Claude extension signed in, and the native host manifest `com.anthropic.claude_code_browser_extension.json` in Chrome's `NativeMessagingHosts` folder, which `claude --chrome` writes on first run. Sessions control the Chrome that is signed into the same claude.ai account; each session works in its own tab group.

## Dual boot: sessions shared between Windows and Linux

Project folders in `~/.claude/projects` may be junctions (Windows) or symlinks (Linux) into one store on a shared drive, so a chat started on one OS can be continued on the other. The session scan and the watcher follow those links. A session records the `cwd` of the OS it started on; `CLOUDCLI_PATH_MAP` (env or `.env`, `from=to` pairs separated by `;`) maps it to this OS, e.g. `CLOUDCLI_PATH_MAP=D:\Development=/mnt/d/Development` on Linux and `CLOUDCLI_PATH_MAP=/mnt/d/Development=D:\Development` on Windows. Claude Code itself finds the transcript through the linked folder of the mapped path.

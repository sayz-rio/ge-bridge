# opencode-ge-bridge

OpenCode plugin that registers a `ge` provider backed by your signed-in
**Gemini Enterprise** browser tab, through a local ge-bridge server
(OpenAI-compatible API on `http://127.0.0.1:47873/v1`).

The plugin spawns the server if it isn't running, captures the widget auth
material from your browser tab over the Chrome DevTools Protocol (CDP), and
executes the server's fetch jobs in the page context.

## Requirements

- **OpenCode** 1.19+ (`@opencode/plugin` API v2)
- **ge-bridge server**: the plugin looks for `ge-bridge.exe` in this order:
  the `serverExe` plugin option → `GE_BRIDGE_EXE` env var → next to the
  cloned repo (`../ge-bridge.exe` relative to this plugin) →
  `~/ge-bridge/ge-bridge.exe` → `./ge-bridge.exe`.
  Get it from the [GitHub Releases](https://github.com/sayz-rio/ge-bridge/releases)
  or build it with `bun run build` in a clone of the repo.
  (Or start the server yourself with `bun run start` — the plugin only spawns
  it when `/health` is down.)
- **Chrome or Brave** launched with remote debugging, with a signed-in
  Gemini Enterprise tab open:
  `brave --remote-debugging-port=9222` (keep that instance running)
- A Gemini Enterprise workspace/account you are signed into in that browser.

No API key to buy: the bridge reuses your own signed-in session. Keys between
the plugin and the local server are generated automatically on first run
(`~/.config/ge-bridge/.env`).

> Warning: this uses Gemini Enterprise outside its official web UI. That can
> violate the service terms and risks your entitlement/account.

## Install

### npm (recommended)

Add to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["opencode-ge-bridge"]
}
```

### From a local clone

```jsonc
{
  "plugins": ["C:/path/to/ge-bridge/plugin/index.ts"]
}
```

(Replace with your clone path; keep `index.ts` and `cdp.ts` in the same folder.)

### Options

Pass options as a tuple-object entry if needed:

```jsonc
{
  "plugins": [
    ["opencode-ge-bridge", { "cdpPort": 9222, "serverExe": "C:/tools/ge-bridge.exe" }]
  ]
}
```

Restart OpenCode, then pick a `ge/...` model (e.g. `ge/gemini-4-argon`) in the
model picker. Check `http://127.0.0.1:47873/health` if something seems off.

## License

MIT

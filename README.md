# ge-bridge

Local bridge from your signed-in **Gemini Enterprise** tab to [OpenCode](https://opencode.ai),
exposed as an OpenAI-compatible provider on `http://127.0.0.1:47873/v1`.

All Gemini Enterprise protocol logic lives in the Bun server (`src/index.ts`). The browser
extension is a dumb pipe: its service worker polls the server, and its main-world stub
captures the page's own widget auth headers/tokens and executes generic fetch commands in
page context. Fixes to sessions, streaming, frame parsing, or tool-call handling are
server-only changes — restart the server, no extension reload needed. Reloading the
extension is only required when the stub itself changes.

> Warning: this uses Gemini Enterprise outside its official web UI. That can violate the
> service terms and risks your entitlement/account. Proceed at your own risk. Tool calling
> is emulated with `<tool_call>` text tags (Gemini Enterprise chat has no native function
> calling), like other web-bridge proxies.

## Requirements

- [Bun](https://bun.sh) (to run/setup, or to build the exe)
- Chrome or Brave with a signed-in Gemini Enterprise session
- [OpenCode](https://opencode.ai)

## One-click setup (Windows, recommended)

1. Download `ge-bridge-windows.zip` from the [latest release](https://github.com/sayz-rio/ge-bridge/releases/latest) and unzip it anywhere.
2. Double-click **`ge-bridge-setup.exe`** and answer the prompts (defaults are all Yes): it generates your local keys, writes the extension configs, installs the OpenCode plugin copy, writes a ready-to-merge OpenCode config snippet (with your key filled in), optionally creates an autostart launcher, starts the server, and opens your browser extensions page with the extension folder path copied to your clipboard.
3. In the browser: enable Developer mode → **Load unpacked** → select the `extension` folder (paste the copied path into the folder picker).
4. Open your signed-in Gemini Enterprise tab (reload it once) and keep it open. Restart OpenCode once if setup installed the plugin copy.
5. Pick a `ge/...` model in OpenCode. Done.

## Setup (one time, manual/source)

1. Clone/download this repo, then generate keys:

   ```sh
   bun run setup
   ```

   This writes `~/.config/ge-bridge/.env` (bridge secret + client API key) and the
   extension config files with the same secret. It prints your `CLIENT_API_KEY` — keep it.
2. Load the extension in Chrome/Brave: `chrome://extensions` (or `brave://extensions`)
   → Developer mode → Load unpacked → select the `extension/` folder in this repo.
3. Open Gemini Enterprise in that browser (your organisation's entry point; if your org
   fronts it with a portal, sign in there first — the tab ends up on
   `vertexaisearch.cloud.google`). Reload that tab once and keep it open.
4. Start the server: `bun run start`, or run `ge-bridge.exe` from the
   [latest release](https://github.com/sayz-rio/ge-bridge/releases) (Windows).
   Check `http://127.0.0.1:47873/health` — you want `extensionConnected`,
   `extensionHasTokens`, and `hasMaterial` all true.
5. Add the provider to your OpenCode config (`~/.config/opencode/opencode.jsonc`),
   using the `CLIENT_API_KEY` from step 1:

   ```jsonc
   {
     "provider": {
       "ge": {
         "npm": "@ai-sdk/openai-compatible",
         "name": "Gemini Enterprise",
         "options": {
           "baseURL": "http://127.0.0.1:47873/v1",
           "apiKey": "ge-XXXX" // ← from `bun run setup`
         },
         "models": {
           "gemini-4-argon": { "name": "Gemini 4 Argon" }
         }
       }
     }
   }
   ```

   Then pick `ge/gemini-4-argon` (or another model listed by `/v1/models`) in the
   OpenCode model picker.

Port `47873` is fixed (the extension manifest only grants that port), and can be changed
via `PORT` in `~/.config/ge-bridge/.env` before running setup.

## Confirmation popup flow

When a Gemini Enterprise turn ends with a pending write action, the server converts it
into an OpenCode question popup with Confirm and Cancel options. Confirm invokes the same
`actionExecutionParams` the browser Send button uses; Cancel tells the agent the action was
declined. Typed chat text does not drive the gate. Browser clicking remains needed only for
turns started in the Gemini Enterprise web UI itself.

## Alternative: OpenCode plugin (no extension)

`plugin/` is an OpenCode plugin that drives the same server over Chrome DevTools Protocol
(CDP) instead of the extension. It spawns `ge-bridge.exe` (override with the `GE_BRIDGE_EXE`
env var or the `serverExe` plugin option), captures widget auth from a Gemini Enterprise
tab in a CDP-attached Brave/Chrome (`--remote-debugging-port=9222`), and registers the `ge`
provider itself. Use the extension if you don't want CDP; use the plugin if you don't want
to load an unpacked extension.

## Autostart (optional, Windows)

Create `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ge-bridge.vbs`:

```vbs
CreateObject("Wscript.Shell").Run """<path-to>\ge-bridge.exe""", 0, False
```

It starts `ge-bridge.exe` hidden at every logon. Delete that `.vbs` file to remove autostart.

## Rebuild

Stop the server first (overwriting a running exe fails with EPERM), then:

```sh
bun run build   # writes ge-bridge.exe
```

## Notes

- The Gemini Enterprise tab must stay open in the browser. Page-context fetch to loopback
  is blocked in some browsers, which is why the service worker polls the server instead of
  the content script.
- Auth material lives in server memory. After a server restart it is empty until the tab
  makes new widget calls or the tab reloads (the stub also periodically resends captured
  material).
- Chats are stateful per OpenCode conversation on the Gemini Enterprise side: after the
  first turn only new turns are sent.
- Uninstall: delete the Startup launcher (if any), remove the extension, stop the server,
  delete this folder and `~/.config/ge-bridge`.

## Troubleshooting

### Windows SmartScreen / Defender warning

The exes are unsigned (open-source release, no code-signing certificate), so SmartScreen may show "Windows protected your PC" on first run, and some antivirus heuristics may flag a newly compiled binary. That warning is about reputation (no signature history), not a malware detection — the binaries are built from the public source in this repo, which you can inspect or rebuild yourself (`bun run build` / `bun run build:setup`). The v0.1.3 binaries were scanned clean by Microsoft Defender at release time.

To run anyway:

1. (Optional) Verify the download: compare `(Get-FileHash .\ge-bridge-setup.exe -Algorithm SHA256).Hash` in PowerShell against the SHA256 hashes in the [release notes](https://github.com/sayz-rio/ge-bridge/releases). Or right-click the downloaded zip → Properties → check **Unblock** before extracting (also: `Unblock-File .\ge-bridge-windows.zip`).
2. Double-click the exe; if SmartScreen appears, click **More info → Run anyway**.

If your antivirus quarantines the file, restore it from quarantine only if you trust the source — or build from source instead, which avoids the download-reputation issue entirely.

## License

[MIT](LICENSE)

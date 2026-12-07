# cosmog-plugins

Plugins for [Cosmog](https://github.com/cosmog-app/cosmog). Design: `docs/PLUGINS.md` in the app repo.

- `sdk/`: `@cosmog/plugin-sdk`, plugin side of protocol v1.
- `plugins/excalidraw/`: Excalidraw document editor (desktop). The editor is
  [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT, by Excalidraw and contributors), packaged
  unchanged; its build writes `THIRD_PARTY_NOTICES.txt` into the package.

## Build and load

```sh
npm install
npm run build
```

In a Cosmog debug build: Plugins > Load unpacked > `plugins/<id>/dist`.

## Publish to the store

Cosmog lists what is in `index.json` (Plugins page) and installs signed zips from this repo's releases.

1. Bump `version` in `plugins/<id>/public/cosmog-plugin.json` and commit to `main`.
2. `git tag <id>-v<version> && git push origin <id>-v<version>`.
3. The `release` workflow builds (no secrets), then zips and signs in the `release` environment
   (secret `COSMOG_SIGNING_KEY`, key id `cosmog-2026-1`, needs a reviewer's approval), then attaches
   the zip to a GitHub release and commits the new entry to `index.json` on `main`. A failed run can be
   re-run as is. Zips are reproducible: rebuilding a tag gives the same sha256.

Store page fields come from the manifest: `summary`, `description`, `icon`, `author`, `license`,
`homepage`, `repository`, `upstream`.

Signing key: made once with `node scripts/keygen.mjs <out.pem> <key-id>`. The private key lives only in
the Actions secret and the owner's backup; the public half is compiled into Cosmog
(`src-tauri/src/plugins/store/keys.rs`) and listed in `scripts/trusted-keys.json`, which `pack.mjs`
checks every signature against. A new key needs a Cosmog release before it can sign.

## Protocol v1 (plugin side, `sdk/`)

Messages are `{cosmog: 1, id?, method, params}`; a request with an `id` gets `{cosmog: 1, id, result}` or
`{cosmog: 1, id, error: {code, message}}`. Full spec: `docs/PLUGINS.md` in the app repo.

- Host to plugin: `doc.load`, `doc.serialize`, `doc.exportPreview`, `doc.saved`, `ui.theme`, `ui.pinch`
  (handled by `connect()`).
- Plugin to host, no reply: `ready`, `doc.dirty`, `shell.save`, `ui.toast`.
- Plugin to host, with reply (`request()` in the SDK, ids `p<n>`, 10 s timeout):
  - `clipboard.write` `{text?, png?: ArrayBuffer}` (at least one; caps 10 MB text, 32 MB PNG) -> `null`.
  - `clipboard.read` `{}` -> `{text: string | null, png: ArrayBuffer | null}`. The host rate-limits reads
    and answers only while the frame has focus.

Hosts older than the clipboard methods answer `unknown_method`. The SDK then stops asking and treats the
clipboard as empty: nothing throws into the editor.

### Clipboard bridge

The frame is denied the Clipboard API, so the SDK goes through the host. `client.clipboard` offers
`readText()`, `writeText(t)`, `read()` (`{text, png: Blob | null}`) and `write({text?, png?})`; none of
them reject. With `connect(h, {clipboardBridge: true})` (the default), or by calling
`installClipboardBridge()` directly, the SDK also makes plain web code work:

- `navigator.clipboard.readText/writeText/read/write` are replaced with host calls (`ClipboardItem` with
  `text/plain` and `image/png`); a minimal `ClipboardItem` is added if the webview has none.
- Ctrl/Cmd+V: the key's default is prevented, the host clipboard is read, and a synthetic `paste` event
  carrying a `DataTransfer` (`text/plain`, plus an `image/png` file) is dispatched on the focused element.
  Text fields and contenteditable get the text inserted, since a synthetic paste has no default action.
  If the webview still fires its own paste, the synthetic one is skipped.
- Ctrl/Cmd+C and X: the native `copy`/`cut` event runs as usual. Whatever the editor puts in
  `clipboardData` during it (or the selected text, when the default action runs) is sent with
  `clipboard.write`. Writes through `navigator.clipboard` during the event take precedence.

Editors that feature-detect the Clipboard API while their modules load (Excalidraw does) need
`installClipboardBridge()` called from a module imported before the editor, as
`plugins/excalidraw/src/env.ts` does.

## Rules for plugins (sandboxed, null origin)

- Vite with `base: "./"`; keep `crossorigin` on script/link tags.
- No network (`connect-src 'none'`). Ship every asset in the bundle.
- Fonts: inline as `data:` where WebKit refuses scheme URLs from a null origin.
- Workers: inline as `blob:` (`?worker&inline`); URL workers never start.

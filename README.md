# bloodterm

[![bloodterm demo — watch 18s 1080p60 video](assets/demo-poster.jpg)](https://github.com/acoyfellow/bloodterm/releases/download/v0.4.0/bloodterm-demo.mp4)

**[Watch the 18s 1080p60 demo (MP4)](https://github.com/acoyfellow/bloodterm/releases/download/v0.4.0/bloodterm-demo.mp4)** — built with [Bloodshot](https://github.com/anomalyco/bloodshot).

One lightweight browser pane shared by you and your agent — **pixels for you**, sanitized **`COSM/2`** for your agent, powered by [blood-browser](https://github.com/context-dot-dev/blood-browser) (no Chromium).

| Live Page | Raw HTML | `COSM/2` Wire | Reduction |
| --- | --- | --- | --- |
| `coey.dev/blog` | 533.8 KB (~133k tok) | **5.2 KB (~1.3k tok)** | **99.0%** |
| `github.com/cloudflare/workerd` | 397.7 KB (~99k tok) | **21.9 KB (~5.5k tok)** | **94.5%** |
| `en.wikipedia.org/wiki/Web_browser` | 418.2 KB (~105k tok) | **35.8 KB (~9.0k tok)** | **91.4%** |

*Token counts are `bytes / 4` estimates; local dev loads in ~35 ms and COSM clicks settle in ~37–45 ms.*

A lightweight, scriptable browser pane for your own machine, powered by [blood-browser](https://github.com/context-dot-dev/blood-browser): a single browser binary, no Chromium. A small [Bun](https://bun.sh) server runs the pages and streams them to any browser tab or iframe, so sites that refuse to be framed work too.

## Quickstart

```sh
git clone https://github.com/acoyfellow/bloodterm && cd bloodterm
bun install
bun start        # http://localhost:7890
```

Needs Bun 1.2 or later, on macOS (Apple silicon) or Linux (x64 or arm64, glibc).

To keep it running in the background:

```sh
bin/bloodterm start     # also: stop, restart, status, logs, run
```

On macOS this is a launchd agent, which comes back after a crash and at every login. On Linux it is a plain background process; use your own service manager to start it at boot, with `bin/bloodterm run`.

## Features

- **Tabs** live on the server, so a reload or a second window shows the same ones. They share one cookie jar, which is kept on disk.
- **User scripts** run at `document-start`, `document-end` or `document-idle`, with private stored values and a live editor and log.
- **Network rules** block, rewrite or add headers to requests through CDP `Fetch`. The blocklist can be edited while bloodterm runs.
- **Custom CAs**: a local TLS relay checks every connection against a PEM file you choose.
- **A sanitized view for agents**: visible text and numbered controls, without the text a person cannot see.
- **Plain notices** when a page did not load: the HTTP status, a bot challenge, an empty answer, a bad certificate or the blocklist.

### Keyboard

| Keys | Action |
| --- | --- |
| Ctrl/Cmd+L | Select the address |
| Ctrl/Cmd+T or Alt+T | New tab |
| Ctrl/Cmd+W or Alt+W | Close the tab |
| Ctrl/Cmd+R | Reload the page inside |
| Alt+Left, Alt+Right | Back, forward |
| Ctrl/Cmd+click, middle click | Open the link in a new tab |

Desktop browsers keep Ctrl/Cmd+T and Ctrl/Cmd+W for themselves. Use the Alt keys there.

## User scripts

Open the `<>` drawer, use the API, or edit the files in `~/.config/bloodterm/scripts/`. Changes are picked up within a second and apply from the next page load. `manifest.json` lists the scripts, and the code is in `<id>.js` beside it:

```json
{ "scripts": [{ "id": "count", "name": "Count visits", "matches": ["*://*.example.com/*"], "exclude": [], "runAt": "document-end", "allFrames": false, "enabled": true }] }
```

```js
const n = (await window.__blood.kv.get('visits') ?? 0) + 1;
await window.__blood.kv.set('visits', n);
window.__blood.log('visit', n);
```

- **`matches`**: `<all_urls>`, `*://host/*`, `*://*.host/*`, `http://localhost:*/*`, any text with stars, or `/regex/i`.
- **`runAt`**: `document-start` runs before the page's own scripts, `document-end` once the page has been read, `document-idle` after everything loaded.
- **`__blood.kv`**: `get`, `set` and `del` return promises. Values are JSON, and each script has its own.
- **`__blood.log`** and errors go to the drawer.

Scripts run in the page's own world, also under a strict CSP. `__blood` exists only inside your script: the page cannot find it or read its values, unless you hand it over.

## Network rules and blocklist

`~/.config/bloodterm/blocklist.json` holds hosts. `evil.com` also covers its subdomains; `*.ads.net` covers only those.

```json
["evil.com", "*.ads.net"]
```

`~/.config/bloodterm/rules.json` changes requests before they leave:

```json
{ "rules": [
  { "matches": ["*://api.example.com/*"], "headers": { "x-team": "me" } },
  { "matches": ["*tracker.js*"], "block": true },
  { "matches": ["https://example.com/old/*"], "rewrite": { "from": "/old/", "to": "/new/" } }
] }
```

Both files are read again when they change. A file with a mistake changes nothing, and `/healthz` reports it. CDP `Fetch` does not see WebSockets: rules never apply to them, and a new blocklist entry covers them after a restart.

## Custom certificate authorities

blood-browser has no option to add a CA. Set `BLOODTERM_CA_FILE` if you use a private CA, or a network that re-signs TLS:

```sh
BLOODTERM_CA_FILE=/path/to/ca.pem bun start
BLOODTERM_CA_FILE=system bun start
```

| Value | macOS | Linux |
| --- | --- | --- |
| unset | Homebrew's bundle if it exists (`/opt/homebrew/etc/ca-certificates/cert.pem`), else off | off |
| `system` | Homebrew's bundle, else `/etc/ssl/cert.pem` | `/etc/ssl/certs/ca-certificates.crt`, or your distribution's equivalent |
| a path | that PEM file | that PEM file |
| `none` | off | off |

When it is on, all browser traffic goes through a relay on 127.0.0.1. The relay makes the TLS connection to the site and checks its chain, dates and name on that same connection, for WebSockets too. The browser's own check is off only while the relay is on. `/healthz` shows `caFile` and `tlsGate`.

The file replaces the usual authorities, so it must also hold the public ones you need. Sites are read over HTTP/1.1 through the relay. It needs the `openssl` command.

Do not put `--ignore-certificate-errors` in `BLOODTERM_BROWSER_ARGS`. Nothing would check certificates then.

## The view for agents

The COSM button, or `"mode": "cosm"` in the API, gives the page as COSM/2: a short, indented text format with visible text and numbered controls that can be clicked and filled in.

It leaves out scripts, frames, HTML comments, invisible Unicode, and text a person could not see: `display:none`, zero opacity, tiny, clipped, offscreen, or the colour of its background. Hidden text that reads like an instruction to an AI is flagged under the shield, and most of it is also removed from the live page. Try `/test-injection` in the address bar.

This lowers the risk of prompt injection; it does not remove it:

- An injection written in plain sight stays in the view, and is only counted.
- Flags come from a few patterns in `sanitize.mjs`. They miss other wordings and can flag honest pages.
- A page is cut at 1,500 blocks, with a note saying so.

## Security

**bloodterm has no login.** Every program on your machine can use it, with every site you are signed in to and with your scripts.

- It listens on 127.0.0.1 only. Put a login in front of it before you set `BLOODTERM_BIND`.
- It answers only to names that mean this machine, and those in `BLOODTERM_HOSTS`. This stops DNS rebinding.
- `/ws` and `/api/*` refuse requests from other sites. The page carries a random key, new at every start, so that it also works inside a sandboxed iframe. The key guards against other websites, not against local programs.
- Pages inside bloodterm cannot open bloodterm's own address or local files. They can open `localhost` and private networks.
- blood-browser gets a random token, so other programs cannot drive it directly.
- `cookies.json` and `script-kv.json` have mode 0600. They are not encrypted.

## Reference

### Environment

| Variable | Meaning |
| --- | --- |
| `PORT` | Default 7890. |
| `BLOODTERM_CA_FILE` | See [Custom certificate authorities](#custom-certificate-authorities). |
| `BLOODTERM_HOSTS` | More host names to answer to, for use behind a proxy. Separated by commas. |
| `BLOODTERM_BIND` | Another address to listen on. Default `127.0.0.1`. |
| `BLOODTERM_CONFIG_DIR` | Scripts, their values, rules and blocklist. Default `~/.config/bloodterm`. |
| `BLOODTERM_DATA_DIR` | Where `cookies.json` is kept. Default `~/.local/share/bloodterm`. Run one bloodterm per folder. |
| `BLOODTERM_BLOCKLIST` | More hosts to refuse, separated by commas. |
| `BLOODTERM_PAGE_MEMORY_MB` | Script memory for one page, 768 to 1536. Default 1536. |
| `BLOODTERM_BROWSER_ARGS` | More options for `blood-browser serve`. |
| `BLOOD_BROWSER_BIN` | Another blood-browser binary. |

`bin/bloodterm start` and `restart` pass on the variables that are set in your shell at that moment.

### HTTP

| Request | |
| --- | --- |
| `GET /healthz` | Version, counts, `caFile`, `tlsGate`, and errors in your files |
| `POST /api/op?tab=ID` | One operation on a tab, see below |
| `GET`, `POST /api/scripts` | List, add |
| `GET`, `PUT`, `PATCH`, `DELETE /api/scripts/:id` | Read, change, delete with its stored values |
| `GET /api/scripts/logs?since=N&script=ID`, `DELETE /api/scripts/logs` | Read, clear |
| `GET`, `PUT /api/blocklist` | `{ "hosts": ["evil.com", "*.ads.net"] }` |

`ID` is any 16 to 64 letters, digits and dashes. A new one opens a new tab.

```sh
curl -s "localhost:7890/api/op?tab=my-first-agent-tab" -d '{"op":"open","url":"example.com","mode":"cosm"}'
```

The answer has `ok`, `error` and `state`, with `title`, `url`, `httpStatus`, `notice`, `doc`, and `wire` (COSM/2) or `frame` (a picture), depending on the `mode`: `cosm`, `visual` or `both`.

| `op` | Fields |
| --- | --- |
| `open` | `url` |
| `view`, `reload`, `back`, `forward` | |
| `click` | `ref` and `doc` from the last state, or `x` and `y`. `newTab` opens a link in a new tab. |
| `fill` | `ref`, `doc`, `value`, `submit` |
| `select` | `ref`, `doc`, `value` |
| `type` | `text` |
| `key` | `key`, such as `Enter` or `Tab`, and `shift`. `all` selects everything. |
| `scroll` | `x`, `y`, `dx`, `dy` |
| `resize` | `width`, `height`, `scale` (1 to 2), `dark` |
| `tabs`, `close` | |

### WebSocket

`/ws?tab=ID` takes the same operations as JSON text, with an `id` of your choice that comes back in the answer. Answers are binary: the length of the JSON (4 bytes, little-endian), the JSON, then the WebP picture. Messages with `"push": true` come by themselves when a page or the list of tabs changes.

## Limits

- No WebRTC, so no calls.
- Local storage and the list of tabs are not kept across a restart. Cookies are, session cookies too.
- At most 24 pages stay loaded. Older ones, and any not used for an hour, load again when you return to them.
- Some sites answer with a bot challenge.

## Development

```sh
bun run test    # unit tests, then the certificate, script and tab suites
bun run bench   # see BENCHMARK.md
```

The suites use a real bloodterm, a real blood-browser and local servers. With a CA file, the default on a Mac with Homebrew's bundle, they also visit a few public sites. `test/e2e.mjs` and `test/ui.mjs` always use public sites, and need bloodterm on port 7890.

| File | Job |
| --- | --- |
| `server.mjs` | HTTP, WebSocket and the list of tabs |
| `blood.mjs` | Starts blood-browser and talks CDP to it |
| `tab.mjs` | One tab |
| `scripts.mjs`, `match.mjs` | User scripts |
| `policy.mjs`, `rules.mjs` | Blocklist and network rules |
| `tls-gate.mjs` | The certificate relay |
| `sanitize.mjs` | The view for agents |
| `config.mjs`, `cookies.mjs` | Files on disk |
| `public/` | The pane |

## License

[MIT](LICENSE)

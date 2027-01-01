# Benchmark

`test/bench.mjs` opens nine public sites and one local ES-module app, and writes what it saw to `benchmark.json`.

```sh
bun run bench                         # three runs of each site
bun test/bench.mjs /tmp/pictures 5    # five runs, and keep the final picture of each
```

No numbers are published here. They depend on the machine, and even more on the network: sites treat a home connection, a data centre and a filtering proxy differently. `benchmark.json` names your machine and stays out of git.

If your network re-signs TLS traffic, set `BLOODTERM_CA_FILE` as you would for bloodterm itself. Certificate checks are never switched off.

## What is measured

Every run has a bloodterm and a browser of its own, with no cookies and no cache, at 1280x800 and 1x.

| Field | Meaning |
| --- | --- |
| `first`, `status` | HTTP status right after opening, and at the end. |
| `shown` | Milliseconds from the command to the finished first picture. |
| `notice`, `challenge` | What bloodterm told the person, such as a bot challenge. |
| `look` | Seen by a user script inside the page: its own load times, script errors, new globals and length of text. |
| `idle`, `peak` | Resident memory of the browser processes in MB, before opening and at its highest. Sampled every 100 ms. |
| `peakAll` | The same, with the bloodterm server. |
| `restarts` | Browser crashes during the run. |

A status of 200 does not mean that a page works. Look at the pictures too.

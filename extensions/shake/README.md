# Shake and recall for Demi

Off by default. Pi can discover this extension with the rest of the package.
It only registers `recall` and the automatic shake hook when the process has a
matching `DEMI_ROLE` **and** an explicit opt-in. No Demi patch required.

## Enable for new sessions

Set one of these in the environment starting the Demi daemon. An already
running daemon keeps its original environment. Start a fresh Pi writer to
pick up a change. Keep `recall` enabled if you use a tool allowlist.

| Environment | Who gets shake | Horizon at 50% / 75% |
| --- | --- | --- |
| `DEMI_SHAKE=director` | Directors | 12 / 32 requests |
| `DEMI_SHAKE=worker` | Leads and workers | 4 / 12 requests |
| `DEMI_SHAKE=all` | Both | Each uses its own policy |

Workers often finish sooner. Their shorter planning horizon requires a
larger payoff before breaking a warm prefix. Long test loops with large logs
can still qualify. Both roles prioritize free space at 90%. These are initial
estimates, not tuned against private sessions.

For explicit Pi argv instead, add `--demi-shake` for directors and/or
`--demi-shake-workers` for workers to the Pi command. For example, with
no other launcher options:

```sh
DEMI_PI_COMMAND='["pi","--demi-shake","--demi-shake-workers"]' demi
```

Flags avoid passing the opt-in down to nested Pi subprocesses inheriting
Demi environment variables. The environment option preserves Demi's default
direct Pi command. Demi treats any command override as a custom launcher,
which can restrict automatic writer recovery after a crash.

## Replay a session locally

Run `npm ci` once from the pi-extensions root. No Pi credentials needed.

```sh
find "${XDG_DATA_HOME:-$HOME/.local/share}/demi/pi-sessions" -name '*.jsonl'
node --import tsx extensions/shake/replay.ts --budget 183616 /path/to/director.jsonl
node --import tsx extensions/shake/replay.ts --worker --budget 183616 /path/to/worker.jsonl
node --import tsx extensions/shake/replay.ts --budget 183616 --weight 0.25 --horizon 8 --pressure-horizon 24 --json /path/to/director.jsonl
```

Set `--budget` to the model window minus Pi's effective reserve. The example
uses 200,000 minus 16,384. Pass multiple filenames to compare independent
sessions. Use `--leaf ID` for a particular branch. By default the last
entry is the leaf. Use a complete Pi session tree, preferably from before
enabling shake. The script reads the files and imports Pi's SDK for token
estimation and projection. It starts no agent and writes no session data.
JSON mode prints one object per file with the path, policy and totals.

Compare **adaptive** (live policy) against **none** (recorded history),
**fixed** (reclaim at 8k), **percentage** (reclaim from 75% utilization)
and **economic** (same horizon at all pressures above 50%, no emergency).
All shake strategies protect the same content. Smaller **weighted** with
later **firstOver** is a good sign. Check both across multiple weights.

- **requests** counts recorded assistant attempts. **peak** is the largest
  estimated input before an attempt. **firstOver** is the first request
  at or above budget, or zero if none reached it.
- **shakes** counts simulated batches. **saved** sums net tokens removed at
  those boundaries, including a possible final shake with no later request.
- **cached** estimates the unchanged input prefix shared with the previous
  request on the same provider/model. **fresh** is the rest. **weighted**
  is fresh plus cached times the weight (default 0.1). This is a sensitivity
  analysis, not a measurement of subscription usage.

Replay holds recorded behavior and compactions fixed. It honors historical
context edits, including existing shake markers. It cannot predict alternate
replies, recalls, retries, compaction timing, or provider caching. It assumes
warm prefixes, no write premium and no cache chunk rounding. Pi's estimates
can differ from wire tokens. A recorded compaction can keep every strategy
below budget. No session content is needed in a bug report.

## Live policy

At completed `turn_end` boundaries the extension considers successful,
text-only results of bash, read, grep, find, ls and Demi's agents list.
It requires a matching call and at least 1,000 estimated tokens. It skips
skill file reads, previous edits, reports, recall pages, errors and images.
The last 24k tokens and last two tool turns are always protected.

Below 50% of the effective budget it does nothing. Otherwise a backward
scan scores every eligible suffix using net tokens saved times cache
weight times horizon, less retained suffix tokens times (1 − weight).
Choose the best positive score. The horizon grows at 75% as shown above. Require eight requests between shakes and savings of at least
8k and 5% of budget. At 90%, reclaim all eligible results regardless of
cooldown or score. Adjust `defaults` and `workerDefaults` in policy.ts after replay. Pi still
handles ordinary compaction and overflow.

Each replacement is a native branch-local `context_edit`. The original
tool call and raw result stay in Pi's transcript. `recall({ "id": "…" })`
reads the original text for a marked entry on the active branch, joining
blocks with newlines. Continue with the returned UTF-16 offset. Default
page size is 4,000 units, maximum 8,000 plus a possible surrogate pair
boundary adjustment. No extra archive files, idle timers or model calls.

Disabling the extension stops future shakes and removes recall. Existing
edits persist in Pi, so keep the extension loaded to recover those results.

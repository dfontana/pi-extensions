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
Omit filenames to evaluate all local Demi sessions in one pass.

```sh
node --import tsx extensions/shake/replay.ts --budget 183616
node --import tsx extensions/shake/replay.ts --budget 183616 --weight 0.25 --json
```

Set `--budget` to the model window minus Pi's effective reserve. The example
uses 200,000 minus 16,384. One run applies one budget across all sessions.
For mixed models, rerun at each relevant budget to compare scenarios.

Discovery scans regular JSONL files under
`${XDG_DATA_HOME:-$HOME/.local/share}/demi/pi-sessions`, including older
conversations from before `/new`. Each file contributes its last leaf's
parent chain once, with a fresh simulated cache. It looks up the parent
directory's agent ID in `${XDG_STATE_HOME:-$HOME/.local/state}/demi/demi.db`
using read-only SQLite. Recorded Pi system sections `demi_director` and
`demi_worker` also identify removed agents or sessions without a registry.
Use `--sessions-dir DIR` and `--registry DB` for other locations.

Director and worker totals use their respective horizons. Leads count as
workers. Explicit horizon overrides apply to both groups. Start with
**savingsPct**, the percent reduction in total weighted input versus
**none**. Positive values favor shaking. **cheaper** and **costlier** count
sessions on either side of that comparison. **overBudget** counts sessions
that reached the budget and **shakenSessions** counts those with any shake.
**peak** is the maximum across sessions. Other token and request counts sum.

`--json` emits a single object with both groups, registry status, skipped
files and unreadable directories. Unknown or conflicting roles, malformed
files and sessions without requests are excluded. Check coverage before
drawing conclusions. Retry after active writers settle if necessary. A run
with no usable sessions exits nonzero. Output can include local paths.

For per-file results pass one or more paths. Select the worker preset with
`--worker` and a specific branch with `--leaf ID`. In this mode JSON output
has one object per file.

```sh
node --import tsx extensions/shake/replay.ts --budget 183616 /path/to/director.jsonl
node --import tsx extensions/shake/replay.ts --worker --budget 183616 /path/to/worker.jsonl
```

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

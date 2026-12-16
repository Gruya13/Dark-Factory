# Exposure score — local proxy measurements (16 December 2026)

Sources: the official [Exposure score section](../arena/starfield-buildathon-2026/docs/participant-guide.md),
the 2026-12-13 [product audit](/home/gru/Downloads/Exposure-audit-2026-12-13.md), and
`arena/starfield-buildathon-2026/challenges/exposure/test/{world_N.py,held.py}`.

## What the judges measure

- Three **held-back** quarters per stage; stage N carries N/10 of the Exposure component,
  so stages 3–4 are 70% of it.
- A quarter's score is `100 * clamp((start_loss - loss) / start_loss)`, where `start_loss`
  is the spec's starting policy. A broken rule, a response over 1 s, or a misreported
  record makes that quarter **0**.
- The stage score is the mean of its quarters, scaled by the fraction of the stage's checks
  that pass (100% -> full, 50% -> zero). The held tests are much larger than the shipped
  samples (3% / 9% / 8% / 6% per stage).
- The judges' `reference/held-quarters.jsonl.gz` is not in the kickoff package. This
  repository therefore uses the 12 local audit quarters whose starting-policy losses were
  measured against the same `world_N` code (package `4c87496`). This is a **proxy**, not
  the official score.

Starting-policy losses and the replay command are in
[scripts/exposure-start-losses.json](../scripts/exposure-start-losses.json).
The script is [scripts/exposure-score.py](../scripts/exposure-score.py).

## Measured: official-run-9 (v2.7.0 mandates, new models)

Command:

```bash
arena/starfield-buildathon-2026/.venv/bin/python scripts/exposure-score.py \
  --result-dir runs/official-run-9/result --stages 3,4 \
  --out /tmp/run9-exposure-score.json
```

| Stage | Quarter | Loss | Proxy score | Slowest |
|---|---|---:|---:|---:|
| 3 | 7 standard | 81,170,169 | 65.4 | 0.525 s |
| 3 | 19 shared | — | **0.0** | timeout > 1 s (`POST /plans`) |
| 3 | 51 staggered | 122,574,027 | 68.9 | 0.138 s |
| 4 | 7 standard | 97,281,870 | 61.3 | 0.493 s |
| 4 | 19 shared | — | **0.0** | timeout > 1 s (`POST /plans`) |
| 4 | 51 interrupted | 221,471,828 | 59.1 | 0.406 s |

Stage 3 mean **44.8**; stage 4 mean **40.1**; weighted stages 3+4 **42.1**. Two of six
quarters scored 0 because of the 1-second deadline. This is the same failure mode the
13 December audit found on the shared profile (S3 1.264 s, S4 2.673 s), and it is still
present in run 9.

## Estimated: official-run-2 (v2.4.1) from its archived raw losses

Run 2's 90-day losses are in `manifest.md` / the submission candidate archive. Pairing
them with the audit's starting losses for the same profiles gives:

| Stage | Standard | Shared | Staggered | Interrupted | Proxy mean |
|---|---:|---:|---:|---:|---:|
| 3 | 65.4 | 90.7 | 81.2 | — | **79.1** |
| 4 | 61.6 | 88.0 | (n/a locally) | 79.7 | **76.4** |

Weighted stages 3+4 ≈ **77.6** (with three comparable stage-4 profiles). This is an
estimate, not a measured replay: run 2's stage stores use `synchronous=FULL`, and a full
90-day replay is very slow on this host (the measured run-9 replay took about five minutes
for six quarters; a run-2 replay was stopped after several minutes on its first quarter).

## What this changes

- The Exposure component is not just "lower raw loss": a single 1-second timeout costs a
  whole quarter. Run 9's two timeouts are expensive; run 2's archived 9/9 sweep has no such
  failure.
- Run 9's Stage 3/4 losses are also worse on the staggered/shared profiles, so the two
  timeouts are not the only reason its proxy score is lower.
- The local proxy supports keeping v2.4.1 for run 11, but it does **not** measure the held
  tests. The stage-check pass fraction can still pull Exposure down; a stronger Auditor /
  broader spec coverage remains a separate lever. The clean A/B is run 11 (v2.4.1) against
  run 9 (v2.7.0) with the same models and config.
- The judges use different seeds/profiles and their own full-mark planner; do not report
  these proxy numbers as the official Exposure score. Report them as local evidence and
  keep the raw per-quarter outputs.

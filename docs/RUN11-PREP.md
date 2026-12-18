# Run 11 preparation (17–19 December 2026)

Status: internal checklist. Sources: the official [participant guide](../arena/starfield-buildathon-2026/docs/participant-guide.md),
the [event page](https://starfieldlabs.ai/ai-hackathons/dark-factory-hackathon), and the StarfieldLabs Discord
(`#darkfactory-announcements`, `#darkfactory-participants-chat`, 14–16 December 2026).

**Readiness snapshot — 18 Dec 2026, 20:50 CET:** services up, Gemini quota reset passed
(18 Dec 19:25 UTC), standalone quota preflight OK, fresh run-11 homes and run-11 result
path free, no official run yet. Submission repo (public GitHub), room export, FACTORY/README
completion, PDF and YouTube are post-run tasks.

**Incident 18 Dec ~21:00 CET (aborted attempt):** the first run-11 launch was stopped
after the Builder (Antigravity ACP) was observed using the old `~/.gemini-df-builder`
home. BAND's ACP transport did not preserve `--spawn-cwd` for `agy`, so the cwd-based
`seat-homes.env` lookup missed and the wrapper fell back to the old home (and old run-10
MCP config). The aborted run is preserved as
`runs/official-run-11-aborted-old-builder-home` (room deleted; fresh homes removed).
`launch-factory-run.sh` now writes per-seat wrappers under `scratch/seat-wrappers/`
that export the three run-scoped homes explicitly before exec'ing the role wrapper;
the Builder no longer depends on cwd. This also covers the other seats.

**Run 11 completed — 18 Dec 2026, 23:09 CET** (clean attempt, room
`3a81cb2b-d928-4135-8159-a8bb1782acab`): **4/4 stages sealed**, 2 h 05 min, 9 verification
attempts, 5 failed verifies, 3 auditor catches, 0 timeouts, 0 escalations. Local Exposure
proxy (stages 3–4, audit seeds): **71.6 / 62.8 / weighted 66.6**, all six quarters under the
1-second limit (run 9 was 44.8 / 40.1 / 42.1 with two broken quarters). Fresh homes were
verified in use for all four seats. Raw recording: `scratch/recording/raw.mp4`; 4:10 BAND-only
edit: `scratch/recording/run11-exposure-5min.mp4`. `usage.json` is committed. Still open:
`room.json` export, FACTORY/README content, public GitHub repo, YouTube upload, PDF, event-hub
submission.

## Current rules that changed the plan

- **Four criteria:** Factory 25%, **Exposure score 30%**, Agent Teamwork 25%, App 20%.
  The old `manifest.md` still says three criteria and has no Exposure score.
- **Only part of the tests ships:** exposure stages 1–4 ship **3% / 9% / 8% / 6%** of the checks.
  A green shipped run is not proof of the full held suite. The Exposure score is scaled by the
  fraction of each stage's checks that pass (100% -> full, 50% -> zero).
- **Exposure score:** three held-back quarters per stage. Stage N counts N of 10, so stages 3–4
  are 70%. `quarter_score = 100 * clamp((start_loss - loss) / start_loss)`. A broken rule, a
  response over 1 s, or a misreported record makes that quarter **0**.
- **Fresh run:** fresh room, fresh result repository, empty agent memory. Old session logs count
  as carried-over memory (guide + Discord, 15 December).
- **No mid-run changes:** a runtime/model change between stages is not covered by the guide;
  Steve (16 December) advised settling the setup before the fresh run and keeping it for all
  stages. Do not change models between stage 1 and stage 4.
- **Submission:** event hub -> Submit your project. Public GitHub repo with `README.md`,
  `FACTORY.md`, `mandates/`, `room.json`, `usage.json`, `stage-1/` (and completed 2–4); PDF <= 50 MB;
  **YouTube link** to a <= 5 min video showing the room, a handoff and the result. No live demo URL.
- **Tie-break:** if scores tie, the faster band wins (first-to-last seat message in the room;
  pauses count).

## Mandate decision for run 11

Keep **v2.4.1** (the current master files) frozen. It is the only version with a measured
**9/9** 90-day sweep (run 2) and the lowest Stage 3–4 losses (96–110 M). Run 9 (v2.7.0) is the
control with the same models; the two runs are the clean A/B for the mandate question.

Do not add, remove or reorder mandate text before run 11. If run 11's Exposure proxy score or
its application-test coverage is weak, the next experiment is one targeted change (for example
a hybrid: v2.4.1 Builder + stronger Auditor), not another round of rules on all four seats.

## Fresh seat homes (compliance)

`launch-factory-run.sh --fresh-seat-homes` creates per-run homes:

- `~/.codex-df-<run-id>` (Coordinator + Verifier, Codex proxy)
- `~/.codex-df-chatgpt-<run-id>` (Spec-Auditor, ChatGPT subscription)
- `~/.gemini-df-builder-<run-id>` (Builder, Antigravity ACP)

Seat spawn commands point at `scratch/seat-wrappers/*.sh`; each tiny wrapper exports all
three run-scoped homes explicitly and execs the normal role wrapper. The role wrappers also
look for `scratch/seat-homes.env` from their cwd, but the explicit export is what makes the
Antigravity Builder obey the fresh home even though BAND's ACP transport starts `agy` in its
own mount directory. Without `--fresh-seat-homes` the old shared homes
(`~/.codex-dark-factory`, `~/.codex-df-chatgpt`, `~/.gemini-df-builder`) are reused,
including their `sessions/`, `memories_*.sqlite`, `thread_history` and `skills`.

**Treat runs 1–10 as laboratory runs.** Do not submit them unless you can prove their seat
homes were empty at the start.

## Pre-run sequence

```bash
cd /home/gru/Projects/Dark-Factory
H="$PWD/arena/starfield-buildathon-2026"

# 1. Services (proxy, BAND Desktop, Docker)
scripts/ensure-services.sh

# 2. Optional standalone quota preflight. It reads the ACP log from the fresh
#    home and falls back to ~/.gemini-df-builder, because quota is account-wide.
#    It must FAIL until the Gemini reset (about 18 Dec 20:25 CET).
node scripts/quota-preflight.mjs \
  --agy-gemini-dir "$HOME/.gemini-df-builder-official-run-11" \
  --codex-home "$HOME/.codex-df-official-run-11" \
  --chatgpt-codex-home "$HOME/.codex-df-chatgpt-official-run-11" \
  --upstreams factory/upstreams.json \
  --model-a deepseek-flash --model-b deepseek-flash-verifier \
  --require-fresh-homes

# 3. Start recording/soak monitoring first, with output OUTSIDE the run root.
#    The launcher creates the run root itself and refuses an existing one.
#    Move the files into runs/official-run-11/scratch/ after the run.
scripts/record-run.sh --output /tmp/official-run-11-raw.mp4 \
  --metrics-log /tmp/official-run-11-record-metrics.jsonl \
  --duration 10800 --interval 30

# 4. Launch (fresh room + fresh result repo + fresh seat homes + preflight).
#    The same command creates the run root, the room and the single dispatch.
scripts/launch-factory-run.sh --preset 3-frontier --track exposure \
  --harness-root "$H" --harness-python "$H/.venv/bin/python" \
  --run-id official-run-11 --fresh-seat-homes --quota-preflight

# 5. In a second terminal, watch for quota walls and silence (no room messages).
node scripts/watch-run.mjs --run-root runs/official-run-11 --idle-min 10
```

`--prepare-only` creates the run root and seats but exits before creating the room or
sending the dispatch; the current script has no matching `--launch-only`. For an official
run, do not use `--prepare-only` in the same run-id as the launch above. A proper
`--prepare-only` -> record -> `--launch-only` split is a planned hardening item.

`run 11` must be a fresh room and a fresh result repository. Do not send a second dispatch,
hint, approval or rerun after launch. Restarting a crashed seat/daemon is allowed only if
nobody sends a room message and no mandate changes.

## After the run

0. Move `/tmp/official-run-11-raw.mp4` and `/tmp/official-run-11-record-metrics.jsonl`
   into `runs/official-run-11/scratch/` and `runs/official-run-11/scratch/logs/`.
1. Download the room from the Band Web console: `⋮ -> Open in Band -> ⋮ -> Download ->
   Download full session`, save unchanged as `result/room.json`.
2. `scripts/finalize-run.sh --run-root runs/official-run-11 --require-room --require-complete`
   — writes `scratch/metrics.json`, `result/usage.json`, `scratch/event-replay.txt`,
   archived harness reports and `scratch/archive/FINALIZE.txt`.
3. `scripts/judge-verify.sh --run-root runs/official-run-11 --room-json \
   runs/official-run-11/result/room.json --track exposure --harness-root "$H" \
   --harness-python "$H/.venv/bin/python" --strict-committed`
4. Exposure proxy score (takes a few minutes per stage; stages 3–4 are 70%):
   ```bash
   "$H/.venv/bin/python" scripts/exposure-score.py \
     --result-dir runs/official-run-11/result --stages 3,4 \
     --out /tmp/official-run-11-exposure-score.json
   ```
5. Fill `FACTORY.md` and `README.md` (the launch template is a placeholder), commit
   `room.json`, `usage.json`, `README.md`, `FACTORY.md`, push the result repo to a **public**
   GitHub repository before the 21 December 18:00 CET deadline.
6. Submit from the Starfield Labs event hub: repo URL, PDF, YouTube link. Keep the receipt.

## Notes

- `usage.json` only sees Codex/Claude sessions. Builder (Antigravity) and any other harness must
  be reported in `FACTORY.md` (model, time, tokens/spend, hardware if local).
- `harness check` currently reports only the missing `room.json` for old result repos; the
  event page and the guide still require `usage.json`, a written `FACTORY.md` and `README.md`.
- `--quota-preflight` is opt-in; `--fresh-seat-homes` is opt-in. Both are intended for run 11.
- The hardening scripts do not touch existing runs unless you point them at one; runs 1–10
  remain laboratory evidence for the mandate comparison.

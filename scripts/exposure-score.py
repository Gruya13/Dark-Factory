#!/usr/bin/env python3
"""Replay the 12 local Exposure audit quarters and estimate held.quarter_score.

The judges' held quarters are not in the kickoff package. This script uses the
12 quarters whose starting-policy loss was measured by the 2026-12-13 product
audit (world_N and defaults are unchanged in package 4c87496), plays them
against the submitted stage builds, and reports the local quarter_score.

This is a *proxy* for the Exposure score, not the judges' score: the judges use
their own seeds/profiles and their own starting-policy reference.
"""
from __future__ import annotations

import argparse
import importlib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
ARENA = ROOT / "arena" / "starfield-buildathon-2026"
TEST_DIR = ARENA / "challenges" / "exposure" / "test"

# Import the official harness Docker driver and the judge-identical simulator.
for entry in (str(ARENA), str(TEST_DIR)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

from harness.docker_driver import service  # noqa: E402  pylint: disable=wrong-import-position
from held import quarter_score  # noqa: E402  pylint: disable=wrong-import-position


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--result-dir", required=True, help="Submission result repository")
    parser.add_argument("--stages", default="1,2,3,4", help="Comma-separated stages to score")
    parser.add_argument(
        "--quarters-file",
        default=str(ROOT / "scripts" / "exposure-start-losses.json"),
        help="JSON with audit start_loss rows",
    )
    parser.add_argument("--out", default="", help="Write JSON here (default: stdout only)")
    parser.add_argument("--dry-run", action="store_true", help="List quarters and exit without Docker")
    return parser.parse_args()


def load_quarters(path: pathlib.Path) -> list[dict]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return data["quarters"]


def make_quarter(world, stage: int, seed: int, profile: str):
    if stage <= 2:
        return world.make_quarter(seed)
    return world.make_quarter(seed, profile=profile)


def play_one(world, base_url: str, stage: int, row: dict) -> dict:
    sim = world.Http(base_url)
    entry = {
        "stage": stage,
        "seed": row["seed"],
        "profile": row["profile"],
        "start_loss": row["start_loss"],
        "loss": None,
        "score": 0.0,
        "broke": None,
        "slowest_seconds": None,
        "calls": 0,
    }
    try:
        quarter = make_quarter(world, stage, row["seed"], row["profile"])
        played = world.World(quarter, sim, stage)
        result = played.play()
        world.audit(played)
        entry["loss"] = result.loss
        entry["score"] = quarter_score(result.loss, row["start_loss"])
    except Exception as error:  # a broken/late/misreported quarter scores 0
        entry["broke"] = f"{type(error).__name__}: {error}"[:500]
    finally:
        entry["slowest_seconds"] = round(sim.slowest, 3)
        entry["calls"] = sim.calls
        sim.close()
    return entry


def score_stage(result_dir: pathlib.Path, stage: int, rows: list[dict]) -> dict:
    stage_dir = result_dir / f"stage-{stage}"
    print(f"=== stage {stage}: {stage_dir} ({len(rows)} quarters) ===", file=sys.stderr)
    world = importlib.import_module(f"world_{stage}")
    if not stage_dir.is_dir() or not (stage_dir / "Dockerfile").is_file():
        return {
            "stage": stage,
            "error": f"missing stage folder or Dockerfile: {stage_dir}",
            "quarters": [],
            "proxy_score": 0.0,
            "weighted": 0.0,
        }
    played: list[dict] = []
    try:
        with service(stage_dir, mode="host") as (base_url, _container):
            for row in rows:
                entry = play_one(world, base_url, stage, row)
                played.append(entry)
                print(
                    f"  seed={row['seed']} profile={row['profile']}: "
                    f"loss={entry['loss']} score={entry['score']} "
                    f"slowest={entry['slowest_seconds']}s"
                    + (f" broke={entry['broke']}" if entry["broke"] else ""),
                    file=sys.stderr,
                )
    except Exception as error:  # build/start failure counts as a failed stage
        return {
            "stage": stage,
            "error": f"{type(error).__name__}: {error}"[:750],
            "quarters": played,
            "proxy_score": 0.0,
            "weighted": 0.0,
        }
    mean = round(sum(q["score"] for q in played) / len(played), 1) if played else 0.0
    return {
        "stage": stage,
        "quarters": played,
        "proxy_score": mean,
        "weighted": round(mean * stage, 1),
        "broken": sum(1 for q in played if q["broke"]),
    }


def main() -> int:
    args = parse_args()
    result_dir = pathlib.Path(args.result_dir).resolve()
    rows = load_quarters(pathlib.Path(args.quarters_file))
    stages = [int(part) for part in args.stages.split(",") if part.strip()]
    selected = [row for row in rows if row["stage"] in stages]
    if args.dry_run:
        for row in selected:
            print(f"stage={row['stage']} seed={row['seed']} profile={row['profile']} start_loss={row['start_loss']}")
        return 0
    if not result_dir.is_dir():
        print(f"error: result dir not found: {result_dir}", file=sys.stderr)
        return 2

    results = []
    for stage in stages:
        stage_rows = [row for row in selected if row["stage"] == stage]
        if stage_rows:
            results.append(score_stage(result_dir, stage, stage_rows))

    weights = sum(stage for stage in stages if any(r["stage"] == stage for r in results))
    weighted_total = sum(r.get("weighted", 0.0) for r in results)
    report = {
        "schema": 1,
        "kind": "local-proxy-exposure-score",
        "note": "Not the judges' score: local seeds/profiles from the 2026-12-13 audit; "
                "held quarters and the organizers' full-mark planner are not available.",
        "result_dir": str(result_dir),
        "stages": stages,
        "quarters_file": str(pathlib.Path(args.quarters_file).resolve()),
        "selected_weighted_proxy": round(weighted_total / weights, 2) if weights else 0.0,
        "stage_results": results,
    }
    text = json.dumps(report, indent=2)
    if args.out:
        out = pathlib.Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(f"{text}\n", encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

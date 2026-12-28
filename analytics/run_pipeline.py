"""End-to-end Lakehouse orchestrator: Export -> Bronze -> Silver -> Gold -> Serving JSON."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path

try:
    from analytics.bronze_ingest_stream import (
        DEFAULT_CHECKPOINT_DIR,
        DEFAULT_INPUT_DIR,
        DEFAULT_OUTPUT_DIR as DEFAULT_BRONZE_DIR,
        run_bronze_stream,
    )
    from analytics.gold_benchmarks import (
        DEFAULT_BULLWHIP_DIR,
        DEFAULT_COHORT_DIR,
        DEFAULT_SERVING_PATH,
        build_gold_benchmarks,
    )
    from analytics.silver_trajectories import (
        DEFAULT_SILVER_DIR,
        upsert_silver_trajectories,
    )
    from analytics.spark_session import REPO_ROOT, create_spark_session
except ModuleNotFoundError:
    from bronze_ingest_stream import (  # type: ignore[no-redef]
        DEFAULT_CHECKPOINT_DIR,
        DEFAULT_INPUT_DIR,
        DEFAULT_OUTPUT_DIR as DEFAULT_BRONZE_DIR,
        run_bronze_stream,
    )
    from gold_benchmarks import (  # type: ignore[no-redef]
        DEFAULT_BULLWHIP_DIR,
        DEFAULT_COHORT_DIR,
        DEFAULT_SERVING_PATH,
        build_gold_benchmarks,
    )
    from silver_trajectories import (  # type: ignore[no-redef]
        DEFAULT_SILVER_DIR,
        upsert_silver_trajectories,
    )
    from spark_session import REPO_ROOT, create_spark_session  # type: ignore[no-redef]


def run_export_stage(landing_dir: Path, db_path: str | None = None) -> dict[str, object]:
    env = os.environ.copy()
    env["ANALYTICS_LANDING_DIR"] = str(landing_dir)
    if db_path:
        env["GAME_DB_PATH"] = db_path

    exporter_script = REPO_ROOT / "server" / "analytics" / "sessionExporter.mjs"
    proc = subprocess.run(
        ["node", str(exporter_script)],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run the full Beer Game analytics pipeline (Export -> Bronze -> Silver -> Gold)."
    )
    parser.add_argument("--db-path", type=str, default=None)
    parser.add_argument("--landing-dir", type=Path, default=DEFAULT_INPUT_DIR)
    parser.add_argument("--bronze-dir", type=Path, default=DEFAULT_BRONZE_DIR)
    parser.add_argument("--checkpoint-dir", type=Path, default=DEFAULT_CHECKPOINT_DIR)
    parser.add_argument("--silver-dir", type=Path, default=DEFAULT_SILVER_DIR)
    parser.add_argument("--bullwhip-dir", type=Path, default=DEFAULT_BULLWHIP_DIR)
    parser.add_argument("--cohort-dir", type=Path, default=DEFAULT_COHORT_DIR)
    parser.add_argument("--serving-path", type=Path, default=DEFAULT_SERVING_PATH)
    args = parser.parse_args()

    export_summary = run_export_stage(landing_dir=args.landing_dir, db_path=args.db_path)

    spark = create_spark_session(app_name="beer-game-lakehouse-pipeline")
    try:
        bronze_summary = run_bronze_stream(
            spark=spark,
            input_dir=args.landing_dir,
            output_dir=args.bronze_dir,
            checkpoint_dir=args.checkpoint_dir,
            continuous=False,
        )

        if (Path(args.bronze_dir).resolve() / "_delta_log").exists():
            silver_summary = upsert_silver_trajectories(
                spark=spark,
                bronze_dir=args.bronze_dir,
                silver_dir=args.silver_dir,
            )
            gold_summary = build_gold_benchmarks(
                spark=spark,
                silver_dir=args.silver_dir,
                bullwhip_dir=args.bullwhip_dir,
                cohort_dir=args.cohort_dir,
                serving_path=args.serving_path,
            )
        else:
            silver_summary = {"skipped": True, "reason": "no_completed_sessions"}
            gold_summary = {"skipped": True, "reason": "no_completed_sessions"}

        print(
            json.dumps(
                {
                    "export": export_summary,
                    "bronze": bronze_summary,
                    "silver": silver_summary,
                    "gold": gold_summary,
                },
                indent=2,
            )
        )
    finally:
        spark.stop()


if __name__ == "__main__":
    main()

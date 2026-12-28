"""Gold-layer aggregations: bullwhip ratios, cohort percentiles, and serving JSON snapshot."""

from __future__ import annotations

import argparse
import json
import math
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pyspark.sql import DataFrame, SparkSession, functions as F

try:
    from analytics.spark_session import LAKEHOUSE_DIR, create_spark_session
except ModuleNotFoundError:
    from spark_session import LAKEHOUSE_DIR, create_spark_session  # type: ignore[no-redef]

DEFAULT_SILVER_DIR = LAKEHOUSE_DIR / "delta" / "silver_round_trajectories"
DEFAULT_BULLWHIP_DIR = LAKEHOUSE_DIR / "delta" / "gold_game_bullwhip"
DEFAULT_COHORT_DIR = LAKEHOUSE_DIR / "delta" / "gold_cohort_benchmarks"
DEFAULT_SERVING_PATH = LAKEHOUSE_DIR / "serving" / "cohort_benchmarks.json"


def _clean_value(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return None
        return round(value, 4)
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def _clean_row(row_dict: dict[str, Any]) -> dict[str, Any]:
    return {
        key: _clean_value(val)
        for key, val in row_dict.items()
        if key != "gold_updated_at"
    }


def compute_game_bullwhip(silver_df: DataFrame) -> DataFrame:
    """Compute per-game, per-role bullwhip ratio, cost totals, backorder depth, and stockout rounds."""
    return (
        silver_df.groupBy(
            "game_id",
            "role",
            "game_mode",
            "visibility_mode",
            "controller_type",
            "ai_policy_name",
        )
        .agg(
            F.count("*").alias("rounds_played"),
            F.coalesce(F.var_pop("order_quantity"), F.lit(0.0)).alias("order_variance"),
            F.coalesce(F.var_pop("incoming_demand"), F.lit(0.0)).alias("demand_variance"),
            F.sum("total_cost").alias("total_cost"),
            F.sum("holding_cost").alias("total_holding_cost"),
            F.sum("backorder_cost").alias("total_backorder_cost"),
            F.max("ending_backorders").alias("max_backorder_depth"),
            F.sum(F.when(F.col("ending_backorders") > F.lit(0.0), 1).otherwise(0)).alias(
                "stockout_rounds"
            ),
            F.sum(F.when(F.col("panic_order_flag"), 1).otherwise(0)).alias(
                "panic_order_rounds"
            ),
            F.avg("ending_inventory").alias("avg_ending_inventory"),
            F.avg("coach_divergence").alias("avg_coach_divergence"),
        )
        .withColumn(
            "bullwhip_ratio",
            F.when(
                F.col("demand_variance") > F.lit(0.0),
                F.col("order_variance") / F.col("demand_variance"),
            ),
        )
        .withColumn("gold_updated_at", F.current_timestamp())
    )


def compute_cohort_benchmarks(
    bullwhip_df: DataFrame,
    group_cols: tuple[str, ...] = ("game_mode", "visibility_mode", "controller_type", "role"),
) -> DataFrame:
    """Aggregate cost, bullwhip, backorder, and stockout percentiles across cohorts."""
    return (
        bullwhip_df.groupBy(*group_cols)
        .agg(
            F.count("*").alias("sample_size"),
            F.countDistinct("game_id").alias("distinct_games"),
            F.avg("total_cost").alias("avg_total_cost"),
            F.percentile_approx("total_cost", 0.25).alias("cost_p25"),
            F.percentile_approx("total_cost", 0.50).alias("cost_p50"),
            F.percentile_approx("total_cost", 0.75).alias("cost_p75"),
            F.avg("bullwhip_ratio").alias("avg_bullwhip_ratio"),
            F.percentile_approx("bullwhip_ratio", 0.25).alias("bullwhip_p25"),
            F.percentile_approx("bullwhip_ratio", 0.50).alias("bullwhip_p50"),
            F.percentile_approx("bullwhip_ratio", 0.75).alias("bullwhip_p75"),
            F.avg("max_backorder_depth").alias("avg_max_backorder_depth"),
            F.avg("stockout_rounds").alias("avg_stockout_rounds"),
            F.avg("panic_order_rounds").alias("avg_panic_order_rounds"),
        )
        .withColumn("gold_updated_at", F.current_timestamp())
    )


def build_gold_benchmarks(
    spark: SparkSession,
    silver_dir: Path = DEFAULT_SILVER_DIR,
    bullwhip_dir: Path = DEFAULT_BULLWHIP_DIR,
    cohort_dir: Path = DEFAULT_COHORT_DIR,
    serving_path: Path = DEFAULT_SERVING_PATH,
) -> dict[str, Any]:
    """Write Gold Delta tables and atomically materialize the serving JSON snapshot."""
    silver_dir = Path(silver_dir).resolve()
    bullwhip_dir = Path(bullwhip_dir).resolve()
    cohort_dir = Path(cohort_dir).resolve()
    serving_path = Path(serving_path).resolve()

    silver_df = spark.read.format("delta").load(str(silver_dir))

    bullwhip_df = compute_game_bullwhip(silver_df)
    bullwhip_dir.parent.mkdir(parents=True, exist_ok=True)
    (
        bullwhip_df.write.format("delta")
        .mode("overwrite")
        .option("overwriteSchema", "true")
        .save(str(bullwhip_dir))
    )

    persisted_bullwhip = spark.read.format("delta").load(str(bullwhip_dir))

    cohort_df = compute_cohort_benchmarks(persisted_bullwhip)
    cohort_dir.parent.mkdir(parents=True, exist_ok=True)
    (
        cohort_df.write.format("delta")
        .mode("overwrite")
        .option("overwriteSchema", "true")
        .save(str(cohort_dir))
    )

    persisted_cohorts = spark.read.format("delta").load(str(cohort_dir))
    cohorts = [
        _clean_row(r.asDict())
        for r in persisted_cohorts.orderBy("game_mode", "visibility_mode", "controller_type", "role").collect()
    ]
    by_mode = [
        _clean_row(r.asDict())
        for r in compute_cohort_benchmarks(persisted_bullwhip, ("game_mode",)).orderBy("game_mode").collect()
    ]
    by_controller = [
        _clean_row(r.asDict())
        for r in compute_cohort_benchmarks(persisted_bullwhip, ("controller_type",)).orderBy("controller_type").collect()
    ]
    by_visibility = [
        _clean_row(r.asDict())
        for r in compute_cohort_benchmarks(persisted_bullwhip, ("visibility_mode",)).orderBy("visibility_mode").collect()
    ]

    overall = persisted_bullwhip.agg(
        F.count("*").alias("total_role_runs"),
        F.countDistinct("game_id").alias("total_games"),
        F.percentile_approx("total_cost", 0.25).alias("cost_p25"),
        F.percentile_approx("total_cost", 0.50).alias("cost_p50"),
        F.percentile_approx("total_cost", 0.75).alias("cost_p75"),
        F.percentile_approx("bullwhip_ratio", 0.25).alias("bullwhip_p25"),
        F.percentile_approx("bullwhip_ratio", 0.50).alias("bullwhip_p50"),
        F.percentile_approx("bullwhip_ratio", 0.75).alias("bullwhip_p75"),
    ).collect()[0].asDict()

    serving_payload = {
        "schemaVersion": "1.0",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "summary": {
            "totalGames": int(overall["total_games"] or 0),
            "totalRoleRuns": int(overall["total_role_runs"] or 0),
            "overallCostPercentiles": {
                "p25": _clean_value(overall["cost_p25"]),
                "p50": _clean_value(overall["cost_p50"]),
                "p75": _clean_value(overall["cost_p75"]),
            },
            "overallBullwhipPercentiles": {
                "p25": _clean_value(overall["bullwhip_p25"]),
                "p50": _clean_value(overall["bullwhip_p50"]),
                "p75": _clean_value(overall["bullwhip_p75"]),
            },
        },
        "byMode": by_mode,
        "byController": by_controller,
        "byVisibility": by_visibility,
        "cohorts": cohorts,
    }

    serving_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = serving_path.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(serving_payload, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )
    os.replace(tmp_path, serving_path)

    return {
        "bullwhipDir": str(bullwhip_dir),
        "cohortDir": str(cohort_dir),
        "servingPath": str(serving_path),
        "bullwhipRows": int(overall["total_role_runs"] or 0),
        "cohortRows": len(cohorts),
        "summary": serving_payload["summary"],
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build Gold bullwhip & cohort benchmark Delta tables plus serving JSON."
    )
    parser.add_argument("--silver-dir", type=Path, default=DEFAULT_SILVER_DIR)
    parser.add_argument("--bullwhip-dir", type=Path, default=DEFAULT_BULLWHIP_DIR)
    parser.add_argument("--cohort-dir", type=Path, default=DEFAULT_COHORT_DIR)
    parser.add_argument("--serving-path", type=Path, default=DEFAULT_SERVING_PATH)
    args = parser.parse_args()

    spark = create_spark_session(app_name="beer-game-gold-benchmarks")
    try:
        result = build_gold_benchmarks(
            spark=spark,
            silver_dir=args.silver_dir,
            bullwhip_dir=args.bullwhip_dir,
            cohort_dir=args.cohort_dir,
            serving_path=args.serving_path,
        )
        print(json.dumps(result, indent=2))
    finally:
        spark.stop()


if __name__ == "__main__":
    main()

"""Silver-layer transformation: flatten Bronze sessions and engineer Window features via Delta MERGE."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from delta.tables import DeltaTable
from pyspark.sql import DataFrame, SparkSession, Window, functions as F
from pyspark.sql.types import DoubleType, StringType, StructField, StructType

try:
    from analytics.spark_session import LAKEHOUSE_DIR, create_spark_session
except ModuleNotFoundError:
    from spark_session import LAKEHOUSE_DIR, create_spark_session  # type: ignore[no-redef]

DEFAULT_BRONZE_DIR = LAKEHOUSE_DIR / "delta" / "bronze_sessions"
DEFAULT_SILVER_DIR = LAKEHOUSE_DIR / "delta" / "silver_round_trajectories"

# Polymorphic schema covering both human AI-coach traces and automated AI role policy traces.
AI_TRACE_SCHEMA = StructType(
    [
        StructField("source", StringType(), True),
        StructField("recommendedOrderQuantity", DoubleType(), True),
        StructField("confidence", StringType(), True),
        StructField("runId", StringType(), True),
        StructField("policy", StringType(), True),
        StructField("observedDemand", DoubleType(), True),
        StructField("pipelineUnits", DoubleType(), True),
        StructField("inventoryPosition", DoubleType(), True),
        StructField("targetInventory", DoubleType(), True),
        StructField("targetPosition", DoubleType(), True),
        StructField("adjustmentFactor", DoubleType(), True),
    ]
)


def build_silver_trajectories(bronze_df: DataFrame) -> DataFrame:
    """Transform Bronze nested session rows into one curated row per (game_id, round_number, role)."""
    # Deduplicate Bronze rows per game_id so Delta MERGE always sees unique source keys.
    dedupe_window = Window.partitionBy("game_id").orderBy(
        F.col("ingested_at").desc(),
        F.col("exportedAt").desc(),
    )
    latest_sessions = (
        bronze_df
        .withColumn("_rn", F.row_number().over(dedupe_window))
        .filter(F.col("_rn") == 1)
        .drop("_rn")
    )

    game_meta_df = latest_sessions.select(
        F.col("game_id"),
        F.col("game.mode").alias("game_mode"),
        F.col("game.visibility_mode").alias("visibility_mode"),
        F.col("game.total_rounds").alias("total_rounds"),
        F.col("game.rules.shippingDelayWeeks").alias("shipping_delay_weeks"),
        F.col("game.rules.productionDelayWeeks").alias("production_delay_weeks"),
        F.col("game.rules.orderDelayWeeks").alias("order_delay_weeks"),
        F.col("game.rules.inventoryCostPerUnit").alias("inventory_cost_per_unit"),
        F.col("game.rules.backorderCostPerUnit").alias("backorder_cost_per_unit"),
        F.col("exportedAt").alias("exported_at"),
        F.col("ingested_at").alias("bronze_ingested_at"),
    )

    participants_df = latest_sessions.select(
        F.col("game_id"),
        F.explode("participants").alias("participant"),
    ).select(
        F.col("game_id"),
        F.col("participant.role").alias("role"),
        F.col("participant.id").alias("participant_id"),
        F.col("participant.controller_type").alias("controller_type"),
        F.col("participant.policy_name").alias("participant_policy_name"),
    )

    moves_df = latest_sessions.select(
        F.col("game_id"),
        F.explode("moves").alias("move"),
    ).select(
        F.col("game_id"),
        F.col("move.round_number").alias("round_number"),
        F.col("move.role").alias("role"),
        F.col("move.id").alias("move_id"),
        F.col("move.actor_type").alias("actor_type"),
        F.col("move.order_quantity").alias("order_quantity"),
        F.col("move.ai_trace_json").alias("ai_trace_json"),
        F.col("move.created_at").alias("move_created_at"),
        F.from_json(F.col("move.ai_trace_json"), AI_TRACE_SCHEMA).alias("ai_trace"),
    ).select(
        "game_id",
        "round_number",
        "role",
        "move_id",
        "actor_type",
        "order_quantity",
        "ai_trace_json",
        "move_created_at",
        F.col("ai_trace.source").alias("ai_trace_source"),
        F.col("ai_trace.recommendedOrderQuantity").alias("ai_coach_recommended_order"),
        F.col("ai_trace.confidence").alias("ai_coach_confidence"),
        F.col("ai_trace.runId").alias("ai_coach_run_id"),
        F.col("ai_trace.policy").alias("ai_trace_policy"),
        F.col("ai_trace.observedDemand").alias("ai_policy_observed_demand"),
        F.col("ai_trace.inventoryPosition").alias("ai_policy_inventory_position"),
        F.col("ai_trace.targetPosition").alias("ai_policy_target_position"),
    )

    round_states_df = latest_sessions.select(
        F.col("game_id"),
        F.explode("round_states").alias("rs"),
    ).select(
        F.col("game_id"),
        F.col("rs.round_number").alias("round_number"),
        F.col("rs.role").alias("role"),
        F.col("rs.id").alias("round_state_id"),
        F.col("rs.customer_demand").alias("customer_demand"),
        F.col("rs.opening_inventory").alias("opening_inventory"),
        F.col("rs.opening_backorders").alias("opening_backorders"),
        F.col("rs.incoming_shipment").alias("incoming_shipment"),
        F.col("rs.incoming_demand").alias("incoming_demand"),
        F.col("rs.order_placed").alias("order_placed"),
        F.col("rs.units_shipped").alias("units_shipped"),
        F.col("rs.newly_backordered_units").alias("newly_backordered_units"),
        F.col("rs.ending_inventory").alias("ending_inventory"),
        F.col("rs.ending_backorders").alias("ending_backorders"),
        F.col("rs.holding_cost").alias("holding_cost"),
        F.col("rs.backorder_cost").alias("backorder_cost"),
        F.col("rs.total_cost").alias("total_cost"),
        F.aggregate(
            F.col("rs.incoming_shipments_json"),
            F.lit(0.0),
            lambda acc, item: acc + item["quantity"],
        ).alias("in_transit_shipments_qty"),
        F.aggregate(
            F.col("rs.incoming_orders_json"),
            F.lit(0.0),
            lambda acc, item: acc + item["quantity"],
        ).alias("in_transit_orders_qty"),
        F.col("rs.resolved_at").alias("resolved_at"),
    )

    joined_df = (
        round_states_df
        .join(moves_df, on=["game_id", "round_number", "role"], how="inner")
        .join(participants_df, on=["game_id", "role"], how="left")
        .join(game_meta_df, on=["game_id"], how="inner")
        .withColumn("ai_policy_name", F.coalesce("ai_trace_policy", "participant_policy_name"))
    )

    role_window = Window.partitionBy("game_id", "role").orderBy("round_number")
    cumulative_window = role_window.rowsBetween(Window.unboundedPreceding, Window.currentRow)

    silver_df = (
        joined_df
        .withColumn("prev_order_qty", F.lag("order_quantity", 1).over(role_window))
        .withColumn(
            "order_delta",
            F.when(
                F.col("prev_order_qty").isNotNull(),
                F.col("order_quantity") - F.col("prev_order_qty"),
            ),
        )
        .withColumn("prev_ending_backorders", F.lag("ending_backorders", 1).over(role_window))
        .withColumn(
            "panic_order_flag",
            F.coalesce(
                (F.col("prev_ending_backorders") > F.lit(0.0)) & (F.col("order_delta") > F.lit(0.0)),
                F.lit(False),
            ),
        )
        .withColumn(
            "coach_divergence",
            F.when(
                (F.col("actor_type") == F.lit("human"))
                & F.col("ai_coach_recommended_order").isNotNull(),
                F.col("order_quantity") - F.col("ai_coach_recommended_order"),
            ),
        )
        .withColumn("cumulative_role_cost", F.sum("total_cost").over(cumulative_window))
        .withColumn("silver_updated_at", F.current_timestamp())
        .select(
            "game_id",
            "round_number",
            "role",
            "game_mode",
            "visibility_mode",
            "total_rounds",
            "shipping_delay_weeks",
            "production_delay_weeks",
            "order_delay_weeks",
            "inventory_cost_per_unit",
            "backorder_cost_per_unit",
            "participant_id",
            "controller_type",
            "actor_type",
            "ai_policy_name",
            "move_id",
            "round_state_id",
            "customer_demand",
            "opening_inventory",
            "opening_backorders",
            "incoming_shipment",
            "incoming_demand",
            "order_placed",
            "order_quantity",
            "units_shipped",
            "newly_backordered_units",
            "ending_inventory",
            "ending_backorders",
            "in_transit_shipments_qty",
            "in_transit_orders_qty",
            "holding_cost",
            "backorder_cost",
            "total_cost",
            "cumulative_role_cost",
            "prev_order_qty",
            "order_delta",
            "prev_ending_backorders",
            "panic_order_flag",
            "ai_trace_source",
            "ai_coach_recommended_order",
            "ai_coach_confidence",
            "ai_coach_run_id",
            "coach_divergence",
            "ai_policy_observed_demand",
            "ai_policy_inventory_position",
            "ai_policy_target_position",
            "ai_trace_json",
            "move_created_at",
            "resolved_at",
            "exported_at",
            "bronze_ingested_at",
            "silver_updated_at",
        )
    )

    return silver_df


def upsert_silver_trajectories(
    spark: SparkSession,
    bronze_dir: Path = DEFAULT_BRONZE_DIR,
    silver_dir: Path = DEFAULT_SILVER_DIR,
) -> dict[str, object]:
    """Upsert curated trajectories into Delta Lake Silver using MERGE on (game_id, round_number, role)."""
    bronze_dir = Path(bronze_dir).resolve()
    silver_dir = Path(silver_dir).resolve()

    bronze_df = spark.read.format("delta").load(str(bronze_dir))
    silver_df = build_silver_trajectories(bronze_df)

    silver_dir.parent.mkdir(parents=True, exist_ok=True)
    if DeltaTable.isDeltaTable(spark, str(silver_dir)):
        target = DeltaTable.forPath(spark, str(silver_dir))
        (
            target.alias("target")
            .merge(
                silver_df.alias("source"),
                (
                    "target.game_id = source.game_id "
                    "AND target.round_number = source.round_number "
                    "AND target.role = source.role"
                ),
            )
            .whenMatchedUpdateAll()
            .whenNotMatchedInsertAll()
            .execute()
        )
        operation = "MERGE"
    else:
        silver_df.write.format("delta").mode("overwrite").save(str(silver_dir))
        operation = "CREATE"

    silver_table = DeltaTable.forPath(spark, str(silver_dir))
    latest_history = silver_table.history(1).select("version", "operation").collect()[0].asDict()

    result_df = spark.read.format("delta").load(str(silver_dir))
    stats = result_df.agg(
        F.count("*").alias("totalRows"),
        F.countDistinct("game_id").alias("distinctGames"),
        F.countDistinct("game_id", "round_number", "role").alias("distinctKeys"),
        F.sum(F.when(F.col("panic_order_flag"), 1).otherwise(0)).alias("panicOrderCount"),
        F.sum(F.when(F.col("coach_divergence").isNotNull(), 1).otherwise(0)).alias("coachedMoveCount"),
    ).collect()[0].asDict()

    return {
        "operation": operation,
        "bronzeDir": str(bronze_dir),
        "silverDir": str(silver_dir),
        "deltaVersion": latest_history["version"],
        "deltaOperation": latest_history["operation"],
        **{k: int(v or 0) for k, v in stats.items()},
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build curated Silver round trajectories Delta table with Window features and MERGE."
    )
    parser.add_argument("--bronze-dir", type=Path, default=DEFAULT_BRONZE_DIR)
    parser.add_argument("--silver-dir", type=Path, default=DEFAULT_SILVER_DIR)
    args = parser.parse_args()

    spark = create_spark_session(app_name="beer-game-silver-trajectories")
    try:
        summary = upsert_silver_trajectories(
            spark=spark,
            bronze_dir=args.bronze_dir,
            silver_dir=args.silver_dir,
        )
        print(json.dumps(summary, indent=2))
    finally:
        spark.stop()


if __name__ == "__main__":
    main()

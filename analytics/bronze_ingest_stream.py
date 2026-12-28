"""Bronze-layer Spark Structured Streaming ingestion into Delta Lake."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from pyspark.sql import SparkSession, functions as F
from pyspark.sql.types import (
    ArrayType,
    DoubleType,
    IntegerType,
    StringType,
    StructField,
    StructType,
)

try:
    from analytics.spark_session import LAKEHOUSE_DIR, create_spark_session
except ModuleNotFoundError:
    from spark_session import LAKEHOUSE_DIR, create_spark_session  # type: ignore[no-redef]

DEFAULT_INPUT_DIR = LAKEHOUSE_DIR / "landing" / "sessions"
DEFAULT_OUTPUT_DIR = LAKEHOUSE_DIR / "delta" / "bronze_sessions"
DEFAULT_CHECKPOINT_DIR = LAKEHOUSE_DIR / "checkpoints" / "bronze_sessions"

PIPELINE_ENTRY_SCHEMA = StructType(
    [
        StructField("arrivalRound", IntegerType(), False),
        StructField("quantity", DoubleType(), False),
    ]
)

RULES_SCHEMA = StructType(
    [
        StructField("shippingDelayWeeks", IntegerType(), False),
        StructField("productionDelayWeeks", IntegerType(), False),
        StructField("orderDelayWeeks", IntegerType(), False),
        StructField("inventoryCostPerUnit", DoubleType(), False),
        StructField("backorderCostPerUnit", DoubleType(), False),
    ]
)

GAME_SCHEMA = StructType(
    [
        StructField("id", StringType(), False),
        StructField("joinCode", StringType(), True),
        StructField("mode", StringType(), False),
        StructField("status", StringType(), False),
        StructField("visibility_mode", StringType(), False),
        StructField("current_round", IntegerType(), False),
        StructField("total_rounds", IntegerType(), False),
        StructField("rules", RULES_SCHEMA, False),
        StructField("demand_sequence", ArrayType(IntegerType(), False), False),
        StructField("created_at", StringType(), False),
        StructField("updated_at", StringType(), False),
    ]
)

PARTICIPANT_SCHEMA = StructType(
    [
        StructField("id", StringType(), False),
        StructField("role", StringType(), False),
        StructField("controller_type", StringType(), False),
        StructField("policy_name", StringType(), True),
    ]
)

MOVE_SCHEMA = StructType(
    [
        StructField("id", StringType(), False),
        StructField("participant_id", StringType(), False),
        StructField("round_number", IntegerType(), False),
        StructField("role", StringType(), False),
        StructField("actor_type", StringType(), False),
        StructField("order_quantity", DoubleType(), False),
        StructField("ai_trace_json", StringType(), True),
        StructField("created_at", StringType(), False),
    ]
)

ROUND_STATE_SCHEMA = StructType(
    [
        StructField("id", StringType(), False),
        StructField("round_number", IntegerType(), False),
        StructField("role", StringType(), False),
        StructField("customer_demand", DoubleType(), False),
        StructField("opening_inventory", DoubleType(), False),
        StructField("opening_backorders", DoubleType(), False),
        StructField("incoming_shipment", DoubleType(), False),
        StructField("incoming_demand", DoubleType(), False),
        StructField("order_placed", DoubleType(), False),
        StructField("units_shipped", DoubleType(), False),
        StructField("newly_backordered_units", DoubleType(), False),
        StructField("ending_inventory", DoubleType(), False),
        StructField("ending_backorders", DoubleType(), False),
        StructField("holding_cost", DoubleType(), False),
        StructField("backorder_cost", DoubleType(), False),
        StructField("total_cost", DoubleType(), False),
        StructField("incoming_shipments_json", ArrayType(PIPELINE_ENTRY_SCHEMA, False), False),
        StructField("incoming_orders_json", ArrayType(PIPELINE_ENTRY_SCHEMA, False), False),
        StructField("resolved_at", StringType(), False),
    ]
)

# Explicit schema matching server/analytics/sessionExporter.mjs schemaVersion 1.0 (no inference).
BRONZE_SESSION_SCHEMA = StructType(
    [
        StructField("schemaVersion", StringType(), False),
        StructField("exportedAt", StringType(), False),
        StructField("game", GAME_SCHEMA, False),
        StructField("participants", ArrayType(PARTICIPANT_SCHEMA, False), False),
        StructField("moves", ArrayType(MOVE_SCHEMA, False), False),
        StructField("round_states", ArrayType(ROUND_STATE_SCHEMA, False), False),
    ]
)


def run_bronze_stream(
    spark: SparkSession,
    input_dir: Path = DEFAULT_INPUT_DIR,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    checkpoint_dir: Path = DEFAULT_CHECKPOINT_DIR,
    continuous: bool = False,
    processing_time: str = "5 seconds",
) -> dict[str, object]:
    """Ingest immutable completed-session JSON files into the Bronze Delta table."""
    input_dir = Path(input_dir).resolve()
    output_dir = Path(output_dir).resolve()
    checkpoint_dir = Path(checkpoint_dir).resolve()

    input_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    checkpoint_dir.parent.mkdir(parents=True, exist_ok=True)

    raw_stream = (
        spark.readStream
        .schema(BRONZE_SESSION_SCHEMA)
        .option("multiLine", "true")
        .option("maxFilesPerTrigger", 100)
        .json(str(input_dir))
        .withColumn("game_id", F.col("game.id"))
        .withColumn("source_file", F.col("_metadata.file_path"))
        .withColumn("ingested_at", F.current_timestamp())
    )

    writer = (
        raw_stream.writeStream
        .format("delta")
        .outputMode("append")
        .option("checkpointLocation", str(checkpoint_dir))
    )

    if continuous:
        writer = writer.trigger(processingTime=processing_time)
    else:
        writer = writer.trigger(availableNow=True)

    query = writer.start(str(output_dir))
    try:
        query.awaitTermination()
    except KeyboardInterrupt:
        query.stop()
        query.awaitTermination()

    summary: dict[str, object] = {
        "mode": "continuous" if continuous else "availableNow",
        "processingTime": processing_time if continuous else None,
        "inputDir": str(input_dir),
        "outputDir": str(output_dir),
        "checkpointDir": str(checkpoint_dir),
    }

    if not continuous and (output_dir / "_delta_log").exists():
        df = spark.read.format("delta").load(str(output_dir))
        rows = df.select(
            "game_id",
            F.col("game.mode").alias("mode"),
            F.size("moves").alias("move_count"),
            F.size("round_states").alias("round_state_count"),
        ).collect()
        summary["totalRows"] = len(rows)
        summary["games"] = [row.asDict() for row in rows]

    return summary


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Ingest completed Beer Game JSON sessions into Delta Lake Bronze."
    )
    parser.add_argument("--input-dir", type=Path, default=DEFAULT_INPUT_DIR)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--checkpoint-dir", type=Path, default=DEFAULT_CHECKPOINT_DIR)
    parser.add_argument(
        "--continuous",
        action="store_true",
        help="Run continuously with processingTime trigger instead of availableNow=True.",
    )
    parser.add_argument(
        "--processing-time",
        type=str,
        default="5 seconds",
        help="Trigger interval used when --continuous is enabled.",
    )
    args = parser.parse_args()

    spark = create_spark_session()
    try:
        summary = run_bronze_stream(
            spark=spark,
            input_dir=args.input_dir,
            output_dir=args.output_dir,
            checkpoint_dir=args.checkpoint_dir,
            continuous=args.continuous,
            processing_time=args.processing_time,
        )
        print(json.dumps(summary, indent=2))
    finally:
        spark.stop()


if __name__ == "__main__":
    main()

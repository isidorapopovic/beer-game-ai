"""Isolated CI verifier for the PySpark + Delta Lake Bronze -> Silver -> Gold pipeline."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

SEED_SCRIPT = """
import { createSqliteDatabase } from './server/db/sqliteAdapter.mjs';
import { createGameRepository } from './server/db/gameRepository.mjs';

const dbPath = process.env.CI_SEED_DB_PATH;
const db = createSqliteDatabase(dbPath);
try {
  const repo = createGameRepository(db);
  const created = repo.createMultiplayerRoom({
    roles: {
      retailer: 'human',
      wholesaler: 'human',
      distributor: 'human',
      factory: 'human',
    },
    demandSequence: [4, 4, 8],
    visibilityMode: 'role_scoped',
  });
  const gameId = created.game.id;
  for (let round = 1; round <= 3; round += 1) {
    const orderQty = round === 3 ? 8 : 4;
    for (const role of ['retailer', 'wholesaler', 'distributor', 'factory']) {
      repo.submitRoleMove({
        gameIdOrCode: gameId,
        roundNumber: round,
        role,
        orderQuantity: orderQty,
        actorType: 'human',
      });
    }
  }
  const snapshot = repo.getGameSnapshot(gameId);
  if (snapshot.game.status !== 'completed') {
    throw new Error(`Expected seeded game status 'completed', got '${snapshot.game.status}'.`);
  }
  console.log(JSON.stringify({ seededGameId: gameId, moves: snapshot.moves.length, roundStates: snapshot.roundStates.length }));
} finally {
  db.close();
}
"""


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="beer-game-analytics-ci-") as temp_root:
        base = Path(temp_root)
        db_path = base / "ci-beer-game.sqlite"
        landing_dir = base / "lakehouse" / "landing" / "sessions"
        bronze_dir = base / "lakehouse" / "delta" / "bronze_sessions"
        checkpoint_dir = base / "lakehouse" / "checkpoints" / "bronze_sessions"
        silver_dir = base / "lakehouse" / "delta" / "silver_round_trajectories"
        bullwhip_dir = base / "lakehouse" / "delta" / "gold_game_bullwhip"
        cohort_dir = base / "lakehouse" / "delta" / "gold_cohort_benchmarks"
        serving_path = base / "lakehouse" / "serving" / "cohort_benchmarks.json"

        seed_env = os.environ.copy()
        seed_env["CI_SEED_DB_PATH"] = str(db_path)
        seed_proc = subprocess.run(
            ["node", "--input-type=module", "-e", SEED_SCRIPT],
            cwd=str(REPO_ROOT),
            env=seed_env,
            capture_output=True,
            text=True,
            check=True,
        )
        seed_info = json.loads(seed_proc.stdout)

        pipeline_script = REPO_ROOT / "analytics" / "run_pipeline.py"
        pipeline_proc = subprocess.run(
            [
                sys.executable,
                str(pipeline_script),
                "--db-path",
                str(db_path),
                "--landing-dir",
                str(landing_dir),
                "--bronze-dir",
                str(bronze_dir),
                "--checkpoint-dir",
                str(checkpoint_dir),
                "--silver-dir",
                str(silver_dir),
                "--bullwhip-dir",
                str(bullwhip_dir),
                "--cohort-dir",
                str(cohort_dir),
                "--serving-path",
                str(serving_path),
            ],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        decoder = json.JSONDecoder()
        raw_out = pipeline_proc.stdout
        json_start = raw_out.find("{")
        if json_start == -1:
            raise AssertionError(f"Expected JSON summary in pipeline stdout, got:\n{raw_out}")
        pipeline_summary, _ = decoder.raw_decode(raw_out[json_start:])

        landing_files = sorted(landing_dir.glob("game_*.json"))
        if len(landing_files) < 1:
            raise AssertionError(f"Expected at least 1 exported landing JSON in {landing_dir}.")

        for label, delta_dir in [
            ("bronze", bronze_dir),
            ("silver", silver_dir),
            ("gold_game_bullwhip", bullwhip_dir),
            ("gold_cohort_benchmarks", cohort_dir),
        ]:
            delta_log = delta_dir / "_delta_log"
            if not delta_log.is_dir():
                raise AssertionError(f"Missing Delta _delta_log directory for {label} at {delta_log}.")

        if not serving_path.is_file():
            raise AssertionError(f"Missing Gold serving snapshot at {serving_path}.")

        serving = json.loads(serving_path.read_text(encoding="utf-8"))
        total_games = serving.get("summary", {}).get("totalGames", 0)
        cohorts = serving.get("cohorts", [])
        if total_games < 1:
            raise AssertionError(f"Expected summary.totalGames >= 1, got {total_games}.")
        if not isinstance(cohorts, list) or len(cohorts) < 1:
            raise AssertionError(f"Expected non-empty cohorts list in {serving_path}.")

        print(
            json.dumps(
                {
                    "ciAnalyticsPassed": True,
                    "seed": seed_info,
                    "landingFiles": len(landing_files),
                    "totalGames": total_games,
                    "cohortRows": len(cohorts),
                    "pipeline": pipeline_summary,
                },
                indent=2,
            )
        )


if __name__ == "__main__":
    main()

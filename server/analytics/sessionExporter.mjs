import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSqliteDatabase } from '../db/sqliteAdapter.mjs';
import { createGameRepository } from '../db/gameRepository.mjs';

export const DEFAULT_LANDING_DIR = '.local/lakehouse/landing/sessions';

const SAFE_FILE_STEM = /^[A-Za-z0-9_-]+$/;

export function getSessionExportPath(outputDir, gameId) {
  if (typeof gameId !== 'string' || !gameId.trim()) {
    throw new Error('A valid gameId is required for analytics export.');
  }
  const trimmed = gameId.trim();
  const fileStem = trimmed.startsWith('game_') ? trimmed : `game_${trimmed}`;
  if (!SAFE_FILE_STEM.test(fileStem)) {
    throw new Error(`Unsafe gameId for analytics export path: "${gameId}".`);
  }
  return join(resolve(outputDir), `${fileStem}.json`);
}

export function buildCompletedSessionPayload(snapshot, { exportedAt = new Date().toISOString() } = {}) {
  if (!snapshot?.game || snapshot.game.status !== 'completed') {
    throw new Error('Only completed games can be exported to the analytics landing zone.');
  }

  return {
    schemaVersion: '1.0',
    exportedAt,
    game: {
      id: snapshot.game.id,
      joinCode: snapshot.game.joinCode,
      mode: snapshot.game.mode,
      status: snapshot.game.status,
      visibility_mode: snapshot.game.visibilityMode,
      current_round: snapshot.game.currentRound,
      total_rounds: snapshot.game.totalRounds,
      rules: snapshot.game.rules,
      demand_sequence: snapshot.game.demandSequence,
      created_at: snapshot.game.createdAt,
      updated_at: snapshot.game.updatedAt,
    },
    participants: snapshot.participants.map((participant) => ({
      id: participant.id,
      role: participant.role,
      controller_type: participant.controllerType,
      policy_name: participant.policyName,
    })),
    moves: snapshot.moves.map((move) => ({
      id: move.id,
      participant_id: move.participantId,
      round_number: move.roundNumber,
      role: move.role,
      actor_type: move.actorType,
      order_quantity: move.orderQuantity,
      ai_trace_json: move.aiTrace,
      created_at: move.createdAt,
    })),
    round_states: snapshot.roundStates.map((row) => ({
      id: row.id,
      round_number: row.roundNumber,
      role: row.role,
      customer_demand: row.customerDemand,
      opening_inventory: row.openingInventory,
      opening_backorders: row.openingBackorders,
      incoming_shipment: row.incomingShipment,
      incoming_demand: row.incomingDemand,
      order_placed: row.orderPlaced,
      units_shipped: row.unitsShipped,
      newly_backordered_units: row.newlyBackorderedUnits,
      ending_inventory: row.endingInventory,
      ending_backorders: row.endingBackorders,
      holding_cost: row.holdingCost,
      backorder_cost: row.backorderCost,
      total_cost: row.totalCost,
      incoming_shipments_json: row.incomingShipments,
      incoming_orders_json: row.incomingOrders,
      resolved_at: row.resolvedAt,
    })),
  };
}

export function createSessionExporter({
  outputDir = DEFAULT_LANDING_DIR,
  now = () => new Date().toISOString(),
} = {}) {
  const resolvedOutputDir = resolve(outputDir);

  function exportSession(repository, gameId) {
    const targetPath = getSessionExportPath(resolvedOutputDir, gameId);
    if (existsSync(targetPath)) {
      return { gameId, path: targetPath, exported: false, skipped: true };
    }

    const snapshot = repository.getGameSnapshot(gameId);
    if (snapshot.game.status !== 'completed') {
      return {
        gameId,
        path: targetPath,
        exported: false,
        skipped: true,
        reason: 'not_completed',
      };
    }

    const payload = buildCompletedSessionPayload(snapshot, { exportedAt: now() });
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const fileStem = gameId.startsWith('game_') ? gameId : `game_${gameId}`;

    mkdirSync(resolvedOutputDir, { recursive: true });
    const tmpPath = join(
      resolvedOutputDir,
      `.tmp-${fileStem}-${process.pid}-${randomUUID()}.tmp`,
    );

    try {
      writeFileSync(tmpPath, serialized, { encoding: 'utf8', flag: 'wx' });
      try {
        // Hard-link publish is atomic and fails with EEXIST if another writer beat us.
        linkSync(tmpPath, targetPath);
      } catch (error) {
        if (error?.code === 'EEXIST') {
          return { gameId, path: targetPath, exported: false, skipped: true };
        }
        if (error?.code === 'EPERM' || error?.code === 'EXDEV') {
          if (existsSync(targetPath)) {
            return { gameId, path: targetPath, exported: false, skipped: true };
          }
          renameSync(tmpPath, targetPath);
        } else {
          throw error;
        }
      }
      return { gameId, path: targetPath, exported: true, skipped: false };
    } finally {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore best-effort temp file cleanup errors.
        }
      }
    }
  }

  function backfillCompletedSessions(repository) {
    const completedIds = repository.listCompletedGameIds();
    const results = completedIds.map((gameId) => exportSession(repository, gameId));
    const exported = results.filter((entry) => entry.exported).length;
    const skipped = results.length - exported;
    return {
      outputDir: resolvedOutputDir,
      totalCompleted: completedIds.length,
      exported,
      skipped,
      results,
    };
  }

  return {
    outputDir: resolvedOutputDir,
    exportSession,
    backfillCompletedSessions,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbPath = resolve(process.env.GAME_DB_PATH?.trim() || '.local/beer-game.sqlite');
  const outputDir = resolve(process.env.ANALYTICS_LANDING_DIR?.trim() || DEFAULT_LANDING_DIR);

  if (!existsSync(dbPath)) {
    console.log(JSON.stringify({
      dbPath,
      outputDir,
      totalCompleted: 0,
      exported: 0,
      skipped: 0,
      message: 'No local database file found yet.',
    }, null, 2));
  } else {
    const db = createSqliteDatabase(dbPath);
    try {
      const repository = createGameRepository(db);
      const exporter = createSessionExporter({ outputDir });
      const summary = exporter.backfillCompletedSessions(repository);
      console.log(JSON.stringify({ dbPath, ...summary }, null, 2));
    } finally {
      db.close();
    }
  }
}

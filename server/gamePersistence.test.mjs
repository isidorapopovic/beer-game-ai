import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_GAME_DB_PATH, createSqliteDatabase, resolveDatabasePath } from './db/sqliteAdapter.mjs';
import { runMigrations } from './db/migrator.mjs';
import {
  DuplicateMoveError,
  createGameRepository,
} from './db/gameRepository.mjs';
import { createAgentServer } from './index.mjs';
import { SUPPLY_CHAIN_ROLES } from '../src/game/simulationStep.ts';

function createTempDbPath(t) {
  const root = resolve('.local/tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'db-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, 'beer-game.sqlite');
}

test('migrations create all 4 domain tables and re-run idempotently', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const first = runMigrations(db);
    assert.deepEqual(first, ['001_initial_schema.sql', '002_multiplayer_rooms.sql', '003_realtime_and_tokens.sql']);

    const tables = db
      .all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
      .map((row) => row.name);
    for (const expected of ['games', 'game_participants', 'moves', 'round_states', 'schema_migrations']) {
      assert.ok(tables.includes(expected), `Missing table ${expected}`);
    }

    const second = runMigrations(db);
    assert.deepEqual(second, []);
  } finally {
    db.close();
  }
});

test('single-player game initializes 1 game and 4 participants (1 human, 3 AI)', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    const created = repo.createSinglePlayerGame({
      sessionId: 'session_11111111-1111-4111-8111-111111111111',
      displayLabel: 'PlayerOne',
    });

    assert.equal(created.game.mode, 'single_player');
    assert.equal(created.game.status, 'in_progress');
    assert.equal(created.game.currentRound, 1);
    assert.equal(created.game.totalRounds, 10);
    assert.equal(created.participants.length, 4);

    const byRole = Object.fromEntries(created.participants.map((p) => [p.role, p]));
    assert.equal(byRole.retailer.controllerType, 'human');
    assert.equal(byRole.retailer.displayLabel, 'PlayerOne');
    for (const aiRole of ['wholesaler', 'distributor', 'factory']) {
      assert.equal(byRole[aiRole].controllerType, 'ai');
      assert.equal(byRole[aiRole].policyName, 'base_stock_anchor_v1');
    }
  } finally {
    db.close();
  }
});

test('full 10-round single-player game saves 40 immutable moves and 40 materialized round_states', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    const { game } = repo.createSinglePlayerGame();
    const orders = [4, 4, 4, 4, 8, 8, 8, 8, 8, 8];

    let lastResult;
    for (let round = 1; round <= 10; round += 1) {
      lastResult = repo.submitSinglePlayerTurn({
        gameId: game.id,
        roundNumber: round,
        retailerOrder: orders[round - 1],
        retailerAiTrace: round === 5 ? { source: 'decision_coach', recommendedOrderQuantity: 8 } : null,
      });
      assert.equal(lastResult.moves.length, 4);
      assert.equal(lastResult.roundStates.length, 4);
    }

    assert.equal(lastResult.game.status, 'completed');
    assert.equal(lastResult.game.currentRound, 10);

    const snapshot = repo.getGameSnapshot(game.id);
    assert.equal(snapshot.moves.length, 40);
    assert.equal(snapshot.roundStates.length, 40);

    const humanMoves = snapshot.moves.filter((m) => m.actorType === 'human');
    const aiMoves = snapshot.moves.filter((m) => m.actorType === 'ai');
    assert.equal(humanMoves.length, 10);
    assert.equal(aiMoves.length, 30);
    assert.ok(aiMoves.every((m) => m.aiTrace && m.aiTrace.policy === 'base_stock_anchor_v1'));
    assert.equal(humanMoves[4].aiTrace.source, 'decision_coach');

    const moveCount = db.get('SELECT COUNT(*) AS count FROM moves WHERE game_id = $1', [game.id]);
    const stateCount = db.get('SELECT COUNT(*) AS count FROM round_states WHERE game_id = $1', [game.id]);
    assert.equal(Number(moveCount.count), 40);
    assert.equal(Number(stateCount.count), 40);
  } finally {
    db.close();
  }
});

test('UNIQUE (game_id, round_number, role) rejects duplicate moves and rolls back duplicate turns', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    const { game, participants } = repo.createSinglePlayerGame();
    const retailer = participants.find((p) => p.role === 'retailer');

    // Submit round 1 cleanly.
    repo.submitSinglePlayerTurn({
      gameId: game.id,
      roundNumber: 1,
      retailerOrder: 4,
    });

    // Duplicate via recordMove.
    assert.throws(
      () => repo.recordMove({ gameId: game.id, roundNumber: 1, role: 'retailer', orderQuantity: 9 }),
      DuplicateMoveError,
    );

    // Duplicate via submitSinglePlayerTurn rolls back cleanly with no extra rows.
    assert.throws(
      () => repo.submitSinglePlayerTurn({ gameId: game.id, roundNumber: 1, retailerOrder: 9 }),
      DuplicateMoveError,
    );

    // Duplicate directly at SQLite constraint level.
    assert.throws(() => {
      db.run(
        `INSERT INTO moves (id, game_id, participant_id, round_number, role, actor_type, order_quantity)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        ['move_dup_raw', game.id, retailer.id, 1, 'retailer', 'human', 12],
      );
    }, /UNIQUE constraint failed/i);

    assert.equal(Number(db.get('SELECT COUNT(*) AS c FROM moves WHERE game_id = $1', [game.id]).c), 4);
    assert.equal(Number(db.get('SELECT COUNT(*) AS c FROM round_states WHERE game_id = $1', [game.id]).c), 4);
  } finally {
    db.close();
  }
});

test('replayGameFromMoves reproduces every materialized round_states row exactly', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    const { game } = repo.createSinglePlayerGame({
      demandSequence: [4, 4, 8, 12, 6, 4],
    });
    const retailerOrders = [4, 6, 10, 14, 4, 4];

    for (let round = 1; round <= retailerOrders.length; round += 1) {
      repo.submitSinglePlayerTurn({
        gameId: game.id,
        roundNumber: round,
        retailerOrder: retailerOrders[round - 1],
      });
    }

    const snapshot = repo.getGameSnapshot(game.id);
    const replay = repo.replayGameFromMoves(game.id);
    assert.equal(replay.replayedRounds.length, 6);

    for (const roundOutput of replay.replayedRounds) {
      for (const role of SUPPLY_CHAIN_ROLES) {
        const persisted = snapshot.roundStates.find(
          (row) => row.roundNumber === roundOutput.completedRound && row.role === role,
        );
        const replayed = roundOutput.roleOutcomes[role];
        assert.ok(persisted);
        assert.equal(persisted.openingInventory, replayed.openingInventory);
        assert.equal(persisted.openingBackorders, replayed.openingBackorders);
        assert.equal(persisted.incomingShipment, replayed.incomingShipment);
        assert.equal(persisted.incomingDemand, replayed.incomingDemand);
        assert.equal(persisted.orderPlaced, replayed.orderPlaced);
        assert.equal(persisted.unitsShipped, replayed.unitsShipped);
        assert.equal(persisted.newlyBackorderedUnits, replayed.newlyBackorderedUnits);
        assert.equal(persisted.endingInventory, replayed.endingInventory);
        assert.equal(persisted.endingBackorders, replayed.endingBackorders);
        assert.equal(persisted.holdingCost, replayed.costs.holdingCost);
        assert.equal(persisted.backorderCost, replayed.costs.backorderCost);
        assert.equal(persisted.totalCost, replayed.costs.totalCost);
        assert.deepEqual(persisted.incomingShipments, roundOutput.nextState.roles[role].incomingShipments);
        assert.deepEqual(persisted.incomingOrders, roundOutput.nextState.roles[role].incomingOrders);
      }
    }
  } finally {
    db.close();
  }
});

test('SQLite file persists across close and reopen', (t) => {
  const dbPath = createTempDbPath(t);
  let gameId;

  const db1 = createSqliteDatabase(dbPath);
  try {
    const repo1 = createGameRepository(db1);
    const created = repo1.createSinglePlayerGame();
    gameId = created.game.id;
    repo1.submitSinglePlayerTurn({ gameId, roundNumber: 1, retailerOrder: 5 });
    repo1.submitSinglePlayerTurn({ gameId, roundNumber: 2, retailerOrder: 7 });
  } finally {
    db1.close();
  }

  const db2 = createSqliteDatabase(dbPath);
  try {
    const repo2 = createGameRepository(db2);
    const snapshot = repo2.getGameSnapshot(gameId);
    assert.equal(snapshot.game.currentRound, 3);
    assert.equal(snapshot.participants.length, 4);
    assert.equal(snapshot.moves.length, 8);
    assert.equal(snapshot.roundStates.length, 8);
  } finally {
    db2.close();
  }
});

test('HTTP /api/games routes persist turns without GEMINI_API_KEY and return 409/404/403 appropriately', async (t) => {
  const dbPath = createTempDbPath(t);
  // Deliberately omit GEMINI_API_KEY to prove DB persistence is decoupled from AI provider setup.
  const server = createAgentServer({ env: { GAME_DB_PATH: dbPath } });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const deniedOrigin = await fetch(`${base}/api/games`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.invalid' },
      body: JSON.stringify({}),
    });
    assert.equal(deniedOrigin.status, 403);

    const createRes = await fetch(`${base}/api/games`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ demandSequence: [4, 4, 8] }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const gameId = created.game.id;

    const turnRes = await fetch(`${base}/api/games/${gameId}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roundNumber: 1, orderQuantity: 4 }),
    });
    assert.equal(turnRes.status, 201);
    const turn = await turnRes.json();
    assert.equal(turn.game.currentRound, 2);
    assert.equal(turn.moves.length, 4);
    assert.equal(turn.roundStates.length, 4);

    const dupRes = await fetch(`${base}/api/games/${gameId}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roundNumber: 1, orderQuantity: 6 }),
    });
    assert.equal(dupRes.status, 409);
    assert.equal((await dupRes.json()).code, 'DUPLICATE_MOVE');

    const getRes = await fetch(`${base}/api/games/${gameId}`);
    assert.equal(getRes.status, 200);
    const loaded = await getRes.json();
    assert.equal(loaded.moves.length, 4);
    assert.equal(loaded.roundStates.length, 4);

    const missingRes = await fetch(`${base}/api/games/game_00000000-0000-4000-8000-000000000000`);
    assert.equal(missingRes.status, 404);
    assert.equal((await missingRes.json()).code, 'GAME_NOT_FOUND');
  } finally {
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test('resolveDatabasePath handles defaults, memory, and nested mounted volume paths', (t) => {
  assert.equal(resolveDatabasePath(undefined), resolve(DEFAULT_GAME_DB_PATH));
  assert.equal(resolveDatabasePath('   '), resolve(DEFAULT_GAME_DB_PATH));
  assert.equal(resolveDatabasePath(':memory:'), ':memory:');
  assert.equal(resolveDatabasePath('  :memory:  '), ':memory:');
  assert.equal(resolveDatabasePath('custom/data/beer.sqlite'), resolve('custom/data/beer.sqlite'));

  const root = resolve('.local/tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'nested-db-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Simulates a nested mounted disk path like /var/data/beer-game.sqlite.
  const nestedPath = join(dir, 'var', 'data', 'beer-game.sqlite');
  const db = createSqliteDatabase(nestedPath);
  try {
    const repo = createGameRepository(db);
    const { game } = repo.createSinglePlayerGame({ demandSequence: [4, 4] });
    const reloaded = repo.getGameSnapshot(game.id);
    assert.equal(reloaded.game.id, game.id);
    assert.equal(reloaded.participants.length, 4);
  } finally {
    db.close();
  }
});

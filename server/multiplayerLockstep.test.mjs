import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createSqliteDatabase } from './db/sqliteAdapter.mjs';
import {
  DuplicateMoveError,
  RoleConflictError,
  RoleForbiddenError,
  createGameRepository,
  normalizeRole,
} from './db/gameRepository.mjs';
import { createAiTurnScheduler } from './multiplayer/aiTurnScheduler.mjs';
import { createAgentServer } from './index.mjs';
import { SUPPLY_CHAIN_ROLES } from '../src/game/simulationStep.ts';
import { decideAiRoleOrder } from '../src/game/aiRolePolicy.ts';

function createTempDbPath(t) {
  const root = resolve('.local/tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'mp-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, 'multiplayer.sqlite');
}

async function pollUntil(fn, { timeoutMs = 3_000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

test('multiplayer room creation assigns join_code, normalizes manufacturer, and enforces join rules', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    assert.equal(normalizeRole('manufacturer'), 'factory');

    const created = repo.createMultiplayerRoom({
      roles: {
        retailer: 'human',
        wholesaler: 'ai',
        distributor: 'human',
        manufacturer: 'human',
      },
      host: {
        role: 'retailer',
        sessionId: 'session_11111111-1111-4111-8111-111111111111',
        displayLabel: 'Host',
      },
    });

    assert.equal(created.game.mode, 'multiplayer');
    assert.match(created.game.joinCode, /^[A-Z2-9]{6}$/);
    assert.equal(created.barrier.submittedCount, 0);
    assert.equal(created.barrier.requiredCount, 4);

    // Join manufacturer role via joinCode (case-insensitive).
    const joined = repo.joinRoom({
      gameIdOrCode: created.game.joinCode.toLowerCase(),
      role: 'manufacturer',
      sessionId: 'session_22222222-2222-4222-8222-222222222222',
      displayLabel: 'Plant Lead',
    });
    assert.equal(joined.participant.role, 'factory');
    assert.equal(joined.participant.displayLabel, 'Plant Lead');

    // Claiming an already-claimed human role fails with RoleConflictError (409).
    assert.throws(
      () => repo.joinRoom({
        gameIdOrCode: created.game.joinCode,
        role: 'manufacturer',
        sessionId: 'session_33333333-3333-4333-8333-333333333333',
      }),
      RoleConflictError,
    );

    // Claiming an AI-controlled role fails with RoleForbiddenError (403).
    assert.throws(
      () => repo.joinRoom({
        gameIdOrCode: created.game.joinCode,
        role: 'wholesaler',
        sessionId: 'session_33333333-3333-4333-8333-333333333333',
      }),
      RoleForbiddenError,
    );
  } finally {
    db.close();
  }
});

test('lockstep turn barrier waits for all 4 roles before ticking and advancing round', () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    const { game } = repo.createMultiplayerRoom({
      roles: {
        retailer: 'human',
        wholesaler: 'human',
        distributor: 'human',
        manufacturer: 'human',
      },
      demandSequence: [4, 8, 8],
    });

    const m1 = repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: 1, role: 'retailer', orderQuantity: 4 });
    assert.equal(m1.roundResolved, false);
    assert.equal(m1.game.currentRound, 1);
    assert.equal(m1.barrier.submittedCount, 1);
    assert.equal(m1.roundStates.length, 0);

    const m2 = repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: 1, role: 'wholesaler', orderQuantity: 4 });
    assert.equal(m2.roundResolved, false);
    assert.equal(m2.barrier.submittedCount, 2);

    const m3 = repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: 1, role: 'distributor', orderQuantity: 4 });
    assert.equal(m3.roundResolved, false);
    assert.equal(m3.barrier.submittedCount, 3);
    assert.deepEqual(m3.barrier.pendingRoles, ['factory']);

    assert.equal(Number(db.get('SELECT COUNT(*) AS c FROM round_states WHERE game_id = $1', [game.id]).c), 0);

    // 4th move (using manufacturer alias) resolves the round atomically.
    const m4 = repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: 1, role: 'manufacturer', orderQuantity: 4 });
    assert.equal(m4.roundResolved, true);
    assert.equal(m4.game.currentRound, 2);
    assert.equal(m4.barrier.submittedCount, 4);
    assert.equal(m4.roundStates.length, 4);
    assert.equal(m4.stepOutput.costs.totalCost, 24);

    assert.equal(Number(db.get('SELECT COUNT(*) AS c FROM moves WHERE game_id = $1', [game.id]).c), 4);
    assert.equal(Number(db.get('SELECT COUNT(*) AS c FROM round_states WHERE game_id = $1', [game.id]).c), 4);

    // Duplicate move on an already-resolved round is rejected with DuplicateMoveError.
    assert.throws(
      () => repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: 1, role: 'retailer', orderQuantity: 9 }),
      DuplicateMoveError,
    );
  } finally {
    db.close();
  }
});

test('concurrent same-millisecond HTTP submissions advance round exactly once and reject duplicate role', async (t) => {
  const dbPath = createTempDbPath(t);
  const server = createAgentServer({ env: { GAME_DB_PATH: dbPath, ANALYTICS_LANDING_DIR: join(dbPath, '..', 'lakehouse') } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const createRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visibilityMode: 'full_visibility',
        roles: { retailer: 'human', wholesaler: 'human', distributor: 'human', manufacturer: 'human' },
        demandSequence: [4, 6, 8],
      }),
    });
    assert.equal(createRes.status, 201);
    const { game } = await createRes.json();

    const postMove = (role, orderQuantity) => fetch(`${base}/api/rooms/${game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roundNumber: 1, role, orderQuantity }),
    }).then(async (res) => ({ status: res.status, body: await res.json() }));

    // Submit first 2 roles.
    assert.equal((await postMove('retailer', 4)).status, 201);
    assert.equal((await postMove('wholesaler', 4)).status, 201);

    // Fire the final 2 roles at the exact same millisecond.
    const [resA, resB] = await Promise.all([
      postMove('distributor', 4),
      postMove('manufacturer', 4),
    ]);
    assert.equal(resA.status, 201);
    assert.equal(resB.status, 201);

    const resolvedFlags = [resA.body.roundResolved, resB.body.roundResolved];
    assert.equal(resolvedFlags.filter(Boolean).length, 1);

    // Fire the SAME role twice concurrently in round 2.
    const [dupA, dupB] = await Promise.all([
      fetch(`${base}/api/rooms/${game.joinCode}/moves`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roundNumber: 2, role: 'retailer', orderQuantity: 6 }),
      }).then(async (res) => ({ status: res.status, body: await res.json() })),
      fetch(`${base}/api/rooms/${game.joinCode}/moves`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roundNumber: 2, role: 'retailer', orderQuantity: 9 }),
      }).then(async (res) => ({ status: res.status, body: await res.json() })),
    ]);

    const statuses = [dupA.status, dupB.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    const roomRes = await fetch(`${base}/api/rooms/${game.joinCode}`);
    assert.equal(roomRes.status, 200);
    const snapshot = await roomRes.json();
    assert.equal(snapshot.game.currentRound, 2);
    assert.equal(snapshot.roundStates.length, 4);
    assert.equal(snapshot.moves.filter((m) => m.roundNumber === 1).length, 4);
    assert.equal(snapshot.moves.filter((m) => m.roundNumber === 2).length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('async AI scheduler does not block HTTP requests and chains next-round AI moves', async (t) => {
  const dbPath = createTempDbPath(t);
  let aiCallCount = 0;
  const aiOrderDecider = async ({ participant, roleState, observedDemand, game }) => {
    aiCallCount += 1;
    // Simulate slow external LLM latency.
    await new Promise((r) => setTimeout(r, 60));
    const decision = decideAiRoleOrder({
      role: participant.role,
      roleState,
      observedDemand,
      rules: game.rules,
    });
    return {
      orderQuantity: decision.orderQuantity,
      aiTrace: { ...decision.trace, simulatedAsync: true },
    };
  };

  const server = createAgentServer({ env: { GAME_DB_PATH: dbPath, ANALYTICS_LANDING_DIR: join(dbPath, '..', 'lakehouse') }, aiOrderDecider });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const startCreate = Date.now();
    const createRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visibilityMode: 'full_visibility',
        roles: {
          retailer: 'human',
          wholesaler: 'ai',
          distributor: 'human',
          manufacturer: 'ai',
        },
        demandSequence: [4, 8, 8],
      }),
    });
    const createElapsed = Date.now() - startCreate;
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    // Room creation returns immediately before the 60ms AI decider finishes.
    assert.equal(created.barrier.submittedCount, 0);
    assert.ok(createElapsed < 200, `Expected fast non-blocking response, got ${createElapsed}ms`);

    // Submit the 2 human moves right away.
    const r1 = await fetch(`${base}/api/rooms/${created.game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roundNumber: 1, role: 'retailer', orderQuantity: 4 }),
    });
    const d1 = await fetch(`${base}/api/rooms/${created.game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roundNumber: 1, role: 'distributor', orderQuantity: 4 }),
    });
    assert.equal(r1.status, 201);
    assert.equal(d1.status, 201);

    // Wait for async AI roles to complete Round 1 AND automatically kick off Round 2.
    const snapshot = await pollUntil(async () => {
      const res = await fetch(`${base}/api/rooms/${created.game.joinCode}`);
      const data = await res.json();
      const round2AiMoves = data.moves.filter((m) => m.roundNumber === 2 && m.actorType === 'ai');
      return data.game.currentRound === 2 && round2AiMoves.length === 2 ? data : null;
    });

    assert.equal(snapshot.game.currentRound, 2);
    assert.equal(snapshot.roundStates.length, 4);
    const r1AiMoves = snapshot.moves.filter((m) => m.roundNumber === 1 && m.actorType === 'ai');
    assert.equal(r1AiMoves.length, 2);
    assert.ok(r1AiMoves.every((m) => m.aiTrace?.simulatedAsync === true));
    assert.ok(aiCallCount >= 4, `Expected AI calls for rounds 1 and 2, got ${aiCallCount}`);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('multiplayer mixed Human+AI game replays identically from immutable moves', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db);
    const scheduler = createAiTurnScheduler({ repository: repo });

    const { game } = repo.createMultiplayerRoom({
      roles: {
        retailer: 'human',
        wholesaler: 'ai',
        distributor: 'ai',
        manufacturer: 'human',
      },
      demandSequence: [4, 6, 8, 8],
    });
    scheduler.scheduleRound(game.id, 1);

    const retailerPlan = [4, 6, 10, 8];
    const manufacturerPlan = [4, 8, 8, 6];
    for (let round = 1; round <= 4; round += 1) {
      await scheduler.whenIdle();
      repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: round, role: 'retailer', orderQuantity: retailerPlan[round - 1] });
      repo.submitRoleMove({ gameIdOrCode: game.id, roundNumber: round, role: 'manufacturer', orderQuantity: manufacturerPlan[round - 1] });
      scheduler.scheduleRound(game.id, round + 1);
      await scheduler.whenIdle();
    }

    const snapshot = repo.getRoomSnapshot(game.joinCode);
    assert.equal(snapshot.game.status, 'completed');
    assert.equal(snapshot.moves.length, 16);
    assert.equal(snapshot.roundStates.length, 16);

    const replay = repo.replayGameFromMoves(game.id);
    assert.equal(replay.replayedRounds.length, 4);
    for (const roundOutput of replay.replayedRounds) {
      for (const role of SUPPLY_CHAIN_ROLES) {
        const persisted = snapshot.roundStates.find(
          (row) => row.roundNumber === roundOutput.completedRound && row.role === role,
        );
        assert.equal(persisted.endingInventory, roundOutput.roleOutcomes[role].endingInventory);
        assert.equal(persisted.endingBackorders, roundOutput.roleOutcomes[role].endingBackorders);
        assert.equal(persisted.totalCost, roundOutput.roleOutcomes[role].costs.totalCost);
      }
    }
    scheduler.stop();
  } finally {
    db.close();
  }
});

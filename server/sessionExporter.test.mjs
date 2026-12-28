import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createSqliteDatabase } from './db/sqliteAdapter.mjs';
import { createGameRepository } from './db/gameRepository.mjs';
import { createSessionExporter, getSessionExportPath } from './analytics/sessionExporter.mjs';
import { createAgentServer } from './index.mjs';

function createTempDir(t) {
  const root = resolve('.local/tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'export-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('auto-exports completed single-player and multiplayer sessions without player secrets', (t) => {
  const landingDir = join(createTempDir(t), 'landing', 'sessions');
  let tick = 0;
  const exporter = createSessionExporter({
    outputDir: landingDir,
    now: () => `2026-12-28T10:30:0${tick++}.000Z`,
  });

  const db = createSqliteDatabase(':memory:');
  try {
    const repo = createGameRepository(db, {
      onGameCompleted: (gameId, r) => exporter.exportSession(r, gameId),
    });

    // Single-player 2-round game.
    const sp = repo.createSinglePlayerGame({
      demandSequence: [4, 8],
      sessionId: 'session_11111111-1111-4111-8111-111111111111',
      displayLabel: 'SecretNickname',
    });
    repo.submitSinglePlayerTurn({ gameId: sp.game.id, roundNumber: 1, retailerOrder: 4 });
    // In-progress game must NOT be exported yet.
    const spPath = getSessionExportPath(landingDir, sp.game.id);
    assert.equal(existsSync(spPath), false);

    repo.submitSinglePlayerTurn({ gameId: sp.game.id, roundNumber: 2, retailerOrder: 8 });
    assert.equal(existsSync(spPath), true);

    const spJson = JSON.parse(readFileSync(spPath, 'utf8'));
    assert.equal(spJson.game.mode, 'single_player');
    assert.equal(spJson.game.visibility_mode, 'role_scoped');
    assert.deepEqual(spJson.game.rules.shippingDelayWeeks, 2);
    assert.equal(spJson.participants.length, 4);
    assert.equal(spJson.moves.length, 8);
    assert.equal(spJson.round_states.length, 8);
    assert.ok(spJson.moves.some((m) => m.ai_trace_json && m.ai_trace_json.policy === 'base_stock_anchor_v1'));
    assert.equal(JSON.stringify(spJson).includes('SecretNickname'), false);
    assert.equal(JSON.stringify(spJson).includes('session_11111111'), false);

    // Multiplayer 1-round game.
    const mp = repo.createMultiplayerRoom({
      visibilityMode: 'full_visibility',
      roles: { retailer: 'human', wholesaler: 'human', distributor: 'human', manufacturer: 'human' },
      demandSequence: [6],
    });
    const joined = repo.joinRoom({
      gameIdOrCode: mp.game.joinCode,
      role: 'retailer',
      sessionId: 'session_22222222-2222-4222-8222-222222222222',
      displayLabel: 'Alice',
    });
    for (const role of ['retailer', 'wholesaler', 'distributor', 'manufacturer']) {
      repo.submitRoleMove({ gameIdOrCode: mp.game.id, roundNumber: 1, role, orderQuantity: 6 });
    }

    const mpPath = getSessionExportPath(landingDir, mp.game.id);
    assert.equal(existsSync(mpPath), true);
    const mpJson = JSON.parse(readFileSync(mpPath, 'utf8'));
    assert.equal(mpJson.game.mode, 'multiplayer');
    assert.equal(mpJson.game.visibility_mode, 'full_visibility');
    assert.equal(JSON.stringify(mpJson).includes(joined.playerToken), false);
    assert.equal(JSON.stringify(mpJson).includes('Alice'), false);
  } finally {
    db.close();
  }
});

test('exportSession and backfillCompletedSessions are strictly idempotent and skip in-progress games', (t) => {
  const landingDir = join(createTempDir(t), 'landing', 'sessions');
  let clock = '2026-12-28T10:00:00.000Z';
  const exporter = createSessionExporter({
    outputDir: landingDir,
    now: () => clock,
  });

  const db = createSqliteDatabase(':memory:');
  try {
    // No auto-hook here so we can test backfill directly.
    const repo = createGameRepository(db);

    const g1 = repo.createSinglePlayerGame({ demandSequence: [4] });
    repo.submitSinglePlayerTurn({ gameId: g1.game.id, roundNumber: 1, retailerOrder: 4 });

    const g2 = repo.createSinglePlayerGame({ demandSequence: [5] });
    repo.submitSinglePlayerTurn({ gameId: g2.game.id, roundNumber: 1, retailerOrder: 5 });

    const active = repo.createSinglePlayerGame({ demandSequence: [4, 4] });
    repo.submitSinglePlayerTurn({ gameId: active.game.id, roundNumber: 1, retailerOrder: 4 });

    const firstRun = exporter.backfillCompletedSessions(repo);
    assert.equal(firstRun.totalCompleted, 2);
    assert.equal(firstRun.exported, 2);
    assert.equal(firstRun.skipped, 0);
    assert.equal(readdirSync(landingDir).filter((f) => f.endsWith('.json')).length, 2);

    const g1Path = getSessionExportPath(landingDir, g1.game.id);
    const originalContent = readFileSync(g1Path, 'utf8');

    // Advance clock and re-run both exportSession and backfill.
    clock = '2026-12-29T12:00:00.000Z';
    const dupSingle = exporter.exportSession(repo, g1.game.id);
    assert.equal(dupSingle.exported, false);
    assert.equal(dupSingle.skipped, true);

    const secondRun = exporter.backfillCompletedSessions(repo);
    assert.equal(secondRun.totalCompleted, 2);
    assert.equal(secondRun.exported, 0);
    assert.equal(secondRun.skipped, 2);

    // File must remain byte-for-byte immutable.
    assert.equal(readFileSync(g1Path, 'utf8'), originalContent);
  } finally {
    db.close();
  }
});

test('GET /api/analytics/benchmarks returns graceful unavailable state then serves Gold snapshot', async (t) => {
  const dir = createTempDir(t);
  const benchmarksPath = join(dir, 'serving', 'cohort_benchmarks.json');
  const server = createAgentServer({
    env: {
      GAME_DB_PATH: join(dir, 'beer-game.sqlite'),
      ANALYTICS_LANDING_DIR: join(dir, 'lakehouse', 'sessions'),
      ANALYTICS_BENCHMARKS_PATH: benchmarksPath,
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const missingRes = await fetch(`${base}/api/analytics/benchmarks`);
    assert.equal(missingRes.status, 200);
    const missing = await missingRes.json();
    assert.equal(missing.available, false);
    assert.match(missing.reason, /analytics:run/);

    const methodDenied = await fetch(`${base}/api/analytics/benchmarks`, { method: 'POST' });
    assert.equal(methodDenied.status, 405);

    const originDenied = await fetch(`${base}/api/analytics/benchmarks`, {
      headers: { Origin: 'https://attacker.invalid' },
    });
    assert.equal(originDenied.status, 403);

    mkdirSync(join(dir, 'serving'), { recursive: true });
    writeFileSync(
      benchmarksPath,
      JSON.stringify({
        schemaVersion: '1.0',
        summary: { totalGames: 3, totalRoleRuns: 12 },
        cohorts: [{ game_mode: 'single_player', role: 'retailer', cost_p50: 42 }],
      }),
    );

    const readyRes = await fetch(`${base}/api/analytics/benchmarks`);
    assert.equal(readyRes.status, 200);
    const ready = await readyRes.json();
    assert.equal(ready.available, true);
    assert.equal(ready.schemaVersion, '1.0');
    assert.equal(ready.summary.totalGames, 3);
    assert.equal(ready.cohorts[0].cost_p50, 42);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

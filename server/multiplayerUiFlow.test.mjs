import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAgentServer } from './index.mjs';
import { createProductionServer } from './secureApp.mjs';
import {
  createMultiplayerRoom,
  fetchAnalyticsBenchmarks,
  fetchRoleView,
  fetchRoomSummary,
  hydrateMultiplayerSession,
  joinMultiplayerRoom,
  submitMultiplayerMove,
} from '../src/game/multiplayerClient.ts';
import { computeSupplyChainBullwhip, findMatchingCohort } from '../src/multiplayer/bullwhipMetrics.ts';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

async function openSseStream(url) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/i);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = [];
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawFrame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let eventType = 'message';
          const dataLines = [];
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event:')) eventType = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const parsed = { type: eventType, data: JSON.parse(dataLines.join('\n')) };
            events.push(parsed);
            for (const waiter of waiters.splice(0)) waiter();
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Closed intentionally during teardown.
    }
  })();

  return {
    events,
    async waitFor(predicate, timeoutMs = 4_000) {
      const deadline = Date.now() + timeoutMs;
      while (!events.some(predicate)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timed out waiting for SSE event. Received: ${events.map((e) => `${e.type}:${JSON.stringify(e.data)}`).join(' | ')}`,
          );
        }
        await Promise.race([
          new Promise((resolveWait) => waiters.push(resolveWait)),
          new Promise((resolveWait) => setTimeout(resolveWait, Math.min(remaining, 100))),
        ]);
      }
      return events.find(predicate);
    },
    async close() {
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancel errors.
      }
      await pump;
    },
  };
}

async function waitForRoundOrCompletion(baseUrl, roomCode, token, predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await fetchRoleView({ roomIdOrCode: roomCode, playerToken: token, baseUrl });
    if (predicate(view)) return view;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for room ${roomCode} view predicate.`);
}

test('2-Human + 2-AI multiplayer UI flow runs end-to-end with SSE, hydration, isolation, and bullwhip benchmarks', async (t) => {
  const root = resolve('.local/tests');
  mkdirSync(root, { recursive: true });
  const tempDir = mkdtempSync(join(root, 'mp-ui-e2e-'));
  const dbPath = join(tempDir, 'beer-game.sqlite');
  const distDir = join(tempDir, 'dist');
  const benchmarksPath = join(tempDir, 'cohort_benchmarks.json');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
  writeFileSync(
    benchmarksPath,
    JSON.stringify({
      schemaVersion: '1.0',
      generatedAt: '2026-12-28T10:00:00.000Z',
      summary: {
        totalGames: 5,
        totalRoleRuns: 20,
        overallCostPercentiles: { p25: 18, p50: 32, p75: 55 },
        overallBullwhipPercentiles: { p25: 1.0, p50: 1.5, p75: 2.8 },
      },
      byMode: [],
      byController: [],
      byVisibility: [],
      cohorts: [
        {
          game_mode: 'multiplayer',
          visibility_mode: 'role_scoped',
          controller_type: 'human',
          role: 'retailer',
          sample_size: 5,
          distinct_games: 5,
          avg_total_cost: 30,
          cost_p25: 16,
          cost_p50: 28,
          cost_p75: 44,
          avg_bullwhip_ratio: 1.3,
          bullwhip_p25: 1.0,
          bullwhip_p50: 1.2,
          bullwhip_p75: 1.7,
          avg_max_backorder_depth: 1,
          avg_stockout_rounds: 0.4,
          avg_panic_order_rounds: 0.2,
        },
      ],
    }),
  );

  const apiServer = createAgentServer({
    env: {
      GAME_DB_PATH: dbPath,
      ANALYTICS_EXPORT_ENABLED: 'false',
      ANALYTICS_BENCHMARKS_PATH: benchmarksPath,
    },
    aiOrderDecider: ({ observedDemand }) => ({
      orderQuantity: observedDemand,
      trace: { policy: 'test_ai_mirror_v1', observedDemand },
    }),
  });
  const server = createProductionServer({ apiServer, distPath: distDir });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let retailerStream = null;
  let wholesalerStream = null;

  try {
    const retailerStorage = createMemoryStorage();
    const wholesalerStorage = createMemoryStorage();

    // 1. Human 1 creates a 2-Human + 2-AI role-scoped room (3 rounds).
    const created = await createMultiplayerRoom({
      roles: {
        retailer: 'human',
        wholesaler: 'human',
        distributor: 'ai',
        factory: 'ai',
      },
      visibilityMode: 'role_scoped',
      host: {
        role: 'retailer',
        participant: {
          sessionId: 'session_11111111-1111-4111-8111-111111111111',
          label: 'RetailerAna',
        },
      },
      demandSequence: [4, 4, 8],
      storage: retailerStorage,
      baseUrl,
    });
    const joinCode = created.game.joinCode;
    assert.ok(joinCode, 'Expected shareable joinCode');
    assert.equal(created.hostRole, 'retailer');
    assert.ok(created.playerToken);

    // 2. Human 2 looks up the room summary before joining as Wholesaler.
    const summary = await fetchRoomSummary(joinCode, baseUrl);
    assert.equal(summary.fullVisibility, false);
    const byRole = Object.fromEntries(summary.participants.map((p) => [p.role, p]));
    assert.equal(byRole.retailer.claimed, true);
    assert.equal(byRole.wholesaler.controllerType, 'human');
    assert.equal(byRole.wholesaler.claimed, false);
    assert.equal(byRole.distributor.controllerType, 'ai');
    assert.equal(byRole.factory.controllerType, 'ai');

    // Open Retailer SSE before Wholesaler joins so player_joined is observed live.
    retailerStream = await openSseStream(
      `${baseUrl}/api/rooms/${encodeURIComponent(joinCode)}/events?token=${encodeURIComponent(created.playerToken)}`,
    );
    await retailerStream.waitFor((e) => e.type === 'connected');

    const joined = await joinMultiplayerRoom({
      roomIdOrCode: joinCode,
      role: 'wholesaler',
      participant: {
        sessionId: 'session_22222222-2222-4222-8222-222222222222',
        label: 'WholesalerMarko',
      },
      storage: wholesalerStorage,
      baseUrl,
    });
    assert.equal(joined.participant.role, 'wholesaler');
    assert.ok(joined.playerToken);

    await retailerStream.waitFor((e) => e.type === 'player_joined' && e.data.role === 'wholesaler');

    wholesalerStream = await openSseStream(
      `${baseUrl}/api/rooms/${encodeURIComponent(joinCode)}/events?token=${encodeURIComponent(joined.playerToken)}`,
    );
    await wholesalerStream.waitFor((e) => e.type === 'connected');

    // 3. Round 1: Retailer submits secret order 7; Wholesaler must NOT see 7 in SSE or view.
    const r1Retailer = await submitMultiplayerMove({
      roomIdOrCode: joinCode,
      roundNumber: 1,
      role: 'retailer',
      orderQuantity: 7,
      playerToken: created.playerToken,
      baseUrl,
    });
    assert.equal(r1Retailer.roundResolved, false);
    assert.equal(r1Retailer.view.viewer.hasSubmittedCurrentRound, true);
    assert.equal(r1Retailer.view.viewer.currentRoundOrderPlaced, 7);

    const lockedEvent = await wholesalerStream.waitFor(
      (e) => e.type === 'role_locked_move' && e.data.roundNumber === 1 && e.data.role === 'retailer',
    );
    assert.equal('orderQuantity' in lockedEvent.data, false);
    assert.equal('orderPlaced' in lockedEvent.data, false);

    // 4. Browser refresh hydration mid-game restores exact role-scoped state with zero leakage.
    const hydratedRetailer = await hydrateMultiplayerSession(retailerStorage, baseUrl);
    const hydratedWholesaler = await hydrateMultiplayerSession(wholesalerStorage, baseUrl);
    assert.equal(hydratedRetailer.viewer.role, 'retailer');
    assert.equal(hydratedRetailer.viewer.hasSubmittedCurrentRound, true);
    assert.equal(hydratedRetailer.viewer.currentRoundOrderPlaced, 7);
    assert.equal(hydratedRetailer.fullSnapshot, undefined);
    assert.equal(hydratedWholesaler.viewer.role, 'wholesaler');
    assert.equal(hydratedWholesaler.viewer.hasSubmittedCurrentRound, false);
    assert.equal(hydratedWholesaler.fullSnapshot, undefined);
    assert.equal(JSON.stringify(hydratedWholesaler).includes('"orderQuantity":7'), false);

    // Wholesaler submits round 1 order -> barrier completes (2 AI roles already locked or finish async).
    await submitMultiplayerMove({
      roomIdOrCode: joinCode,
      roundNumber: 1,
      role: 'wholesaler',
      orderQuantity: 5,
      playerToken: joined.playerToken,
      baseUrl,
    });

    await retailerStream.waitFor((e) => e.type === 'round_advanced' && e.data.completedRound === 1);
    await wholesalerStream.waitFor((e) => e.type === 'round_advanced' && e.data.completedRound === 1);

    // 5. Complete rounds 2 and 3.
    for (const round of [2, 3]) {
      await waitForRoundOrCompletion(
        baseUrl,
        joinCode,
        created.playerToken,
        (v) => v.game.currentRound === round,
      );
      await submitMultiplayerMove({
        roomIdOrCode: joinCode,
        roundNumber: round,
        role: 'retailer',
        orderQuantity: round === 3 ? 11 : 6,
        playerToken: created.playerToken,
        baseUrl,
      });
      await submitMultiplayerMove({
        roomIdOrCode: joinCode,
        roundNumber: round,
        role: 'wholesaler',
        orderQuantity: round === 3 ? 9 : 4,
        playerToken: joined.playerToken,
        baseUrl,
      });
    }

    // 6. On completion, fullSnapshot reveals all 4 roles and bullwhip + PySpark benchmarks match.
    const completedView = await waitForRoundOrCompletion(
      baseUrl,
      joinCode,
      created.playerToken,
      (v) => v.game.status === 'completed' && Boolean(v.fullSnapshot),
    );
    assert.equal(completedView.fullVisibility, true);
    assert.equal(completedView.fullSnapshot.moves.length, 12);
    assert.equal(completedView.fullSnapshot.roundStates.length, 12);

    const bullwhip = computeSupplyChainBullwhip(
      completedView.fullSnapshot,
      completedView.participants,
    );
    assert.equal(bullwhip.roles.length, 4);
    assert.equal(bullwhip.roundMatrix.length, 3);
    assert.ok(bullwhip.totalSupplyChainCost > 0);
    const retailerMetrics = bullwhip.roles.find((r) => r.role === 'retailer');
    assert.ok(retailerMetrics);
    assert.equal(retailerMetrics.displayLabel, 'RetailerAna');
    assert.ok(retailerMetrics.bullwhipRatio !== null && retailerMetrics.bullwhipRatio > 0);

    const benchmarks = await fetchAnalyticsBenchmarks(baseUrl);
    assert.equal(benchmarks.available, true);
    assert.equal(benchmarks.summary.totalGames, 5);
    const cohort = findMatchingCohort(benchmarks, {
      gameMode: 'multiplayer',
      visibilityMode: 'role_scoped',
      controllerType: 'human',
      role: 'retailer',
    });
    assert.ok(cohort);
    assert.equal(cohort.cost_p50, 28);
  } finally {
    if (retailerStream) await retailerStream.close();
    if (wholesalerStream) await wholesalerStream.close();
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

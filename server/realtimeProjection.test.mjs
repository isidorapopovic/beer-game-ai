import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAgentServer } from './index.mjs';

function createTempDbPath(t) {
  const root = resolve('.local/tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'rt-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, 'realtime.sqlite');
}

function parseSseFrames(raw) {
  const frames = [];
  for (const chunk of raw.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let event = 'message';
    let data = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) {
      frames.push({ event, data: JSON.parse(data) });
    }
  }
  return frames;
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

test('strict role-scoped projection prevents mid-game leakage and unlocks full visibility on completion', async (t) => {
  const dbPath = createTempDbPath(t);
  const landingDir = join(dbPath, '..', 'lakehouse');
  const server = createAgentServer({ env: { GAME_DB_PATH: dbPath, ANALYTICS_LANDING_DIR: landingDir } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 2-round role-scoped room: Retailer, Wholesaler, Distributor human; Manufacturer AI.
    const createRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visibilityMode: 'role_scoped',
        roles: { retailer: 'human', wholesaler: 'human', distributor: 'human', manufacturer: 'ai' },
        demandSequence: [4, 9],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const joinCode = created.game.joinCode;
    assert.equal(created.game.demandSequence, undefined);

    const join = (role, sessionId, displayLabel) => fetch(`${base}/api/rooms/${joinCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, sessionId, displayLabel }),
    }).then((r) => r.json());

    const retailerJoin = await join('retailer', 'session_11111111-1111-4111-8111-111111111111', 'Alice');
    const wholesalerJoin = await join('wholesaler', 'session_22222222-2222-4222-8222-222222222222', 'Bob');
    const distributorJoin = await join('distributor', 'session_33333333-3333-4333-8333-333333333333', 'Carol');

    // Roster never leaks other players' tokens.
    assert.ok(retailerJoin.playerToken.startsWith('ptok_'));
    assert.equal(wholesalerJoin.participants.some((p) => 'playerToken' in p), false);
    assert.equal(wholesalerJoin.participants.some((p) => 'sessionId' in p), false);

    // Unauthenticated view gets ONLY public lobby/barrier metadata.
    const publicRes = await fetch(`${base}/api/rooms/${joinCode}`);
    const publicSummary = await publicRes.json();
    assert.equal(publicSummary.fullVisibility, false);
    assert.equal(publicSummary.moves, undefined);
    assert.equal(publicSummary.roundStates, undefined);
    assert.equal(publicSummary.game.demandSequence, undefined);

    // Missing/invalid token returns 401.
    assert.equal((await fetch(`${base}/api/rooms/${joinCode}/view`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/rooms/${joinCode}/view`, { headers: { 'X-Player-Token': 'ptok_bad' } })).status,
      401,
    );

    // Retailer submits secret order 17 in Round 1.
    const rMoveRes = await fetch(`${base}/api/rooms/${joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': retailerJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'retailer', orderQuantity: 17 }),
    });
    assert.equal(rMoveRes.status, 201);
    const rMove = await rMoveRes.json();
    assert.equal(rMove.roundResolved, false);
    assert.equal(rMove.view.viewer.currentRoundOrderPlaced, 17);
    assert.equal(rMove.view.roleState.immediateDownstreamOrder, 4);

    // Wholesaler cannot submit for Retailer using Wholesaler's token.
    const spoofRes = await fetch(`${base}/api/rooms/${joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': wholesalerJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'retailer', orderQuantity: 99 }),
    });
    assert.equal(spoofRes.status, 403);

    // Wholesaler's mid-game view must NOT expose Retailer's secret order 17, customerDemand, or other roles.
    const wViewRes = await fetch(`${base}/api/rooms/${joinCode}/view`, {
      headers: { 'X-Player-Token': wholesalerJoin.playerToken },
    });
    assert.equal(wViewRes.status, 200);
    const wView = await wViewRes.json();
    assert.equal(wView.fullVisibility, false);
    assert.equal(wView.viewer.role, 'wholesaler');
    assert.equal(wView.roleState.inventory, 12);
    assert.equal(wView.roleState.backlog, 0);
    assert.equal(wView.roleState.immediateDownstreamOrder, null);
    assert.equal(wView.fullSnapshot, undefined);
    assert.equal(wView.game.demandSequence, undefined);
    // Secret order 17 must not appear as any numeric JSON value (avoids false positives on UUIDs/timestamps).
    assert.equal(/:\s*17(?=[,}])/.test(JSON.stringify(wView)), false);
    assert.equal(JSON.stringify(wView).includes(retailerJoin.playerToken), false);

    // Complete Round 1 (Wholesaler=6, Distributor=5; AI Manufacturer runs async).
    await fetch(`${base}/api/rooms/${joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': wholesalerJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'wholesaler', orderQuantity: 6 }),
    });
    await fetch(`${base}/api/rooms/${joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': distributorJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'distributor', orderQuantity: 5 }),
    });

    const wRound2 = await pollUntil(async () => {
      const res = await fetch(`${base}/api/rooms/${joinCode}/view`, {
        headers: { 'X-Player-Token': wholesalerJoin.playerToken },
      });
      const data = await res.json();
      return data.game.currentRound === 2 ? data : null;
    });

    // Wholesaler now sees Round 1 resolved downstream order (=17), NOT customerDemand or Retailer's inventory/costs.
    assert.equal(wRound2.history.length, 1);
    assert.equal(wRound2.history[0].immediateDownstreamOrder, 17);
    assert.equal(wRound2.history[0].customerDemand, undefined);
    assert.equal(wRound2.fullSnapshot, undefined);

    // Complete Round 2 -> status becomes 'completed' -> fullVisibility unlocks!
    for (const [player, role, qty] of [
      [retailerJoin, 'retailer', 9],
      [wholesalerJoin, 'wholesaler', 8],
      [distributorJoin, 'distributor', 7],
    ]) {
      await fetch(`${base}/api/rooms/${joinCode}/moves`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Player-Token': player.playerToken },
        body: JSON.stringify({ roundNumber: 2, role, orderQuantity: qty }),
      });
    }

    const completedView = await pollUntil(async () => {
      const res = await fetch(`${base}/api/rooms/${joinCode}/view`, {
        headers: { 'X-Player-Token': wholesalerJoin.playerToken },
      });
      const data = await res.json();
      return data.game.status === 'completed' ? data : null;
    });

    assert.equal(completedView.fullVisibility, true);
    assert.deepEqual(completedView.game.demandSequence, [4, 9]);
    assert.equal(completedView.fullSnapshot.moves.length, 8);
    assert.equal(completedView.fullSnapshot.roundStates.length, 8);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('SSE broadcasts live room events without leaking secret orders mid-game', async (t) => {
  const dbPath = createTempDbPath(t);
  const aiOrderDecider = async () => {
    // Delay slightly so the SSE client is connected before AI Manufacturer locks its move.
    await new Promise((r) => setTimeout(r, 120));
    return { orderQuantity: 29, aiTrace: { policy: 'delayed_test_ai' } };
  };
  const server = createAgentServer({ env: { GAME_DB_PATH: dbPath, ANALYTICS_LANDING_DIR: join(dbPath, '..', 'lakehouse') }, aiOrderDecider });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const abort = new AbortController();

  try {
    const createRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visibilityMode: 'role_scoped',
        roles: { retailer: 'human', wholesaler: 'human', distributor: 'human', manufacturer: 'ai' },
        demandSequence: [4, 4, 4],
      }),
    });
    const { game } = await createRes.json();

    const rJoin = await fetch(`${base}/api/rooms/${game.joinCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'retailer', sessionId: 'session_11111111-1111-4111-8111-111111111111', displayLabel: 'Alice' }),
    }).then((r) => r.json());
    const wJoin = await fetch(`${base}/api/rooms/${game.joinCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'wholesaler', sessionId: 'session_22222222-2222-4222-8222-222222222222', displayLabel: 'Bob' }),
    }).then((r) => r.json());

    // Open SSE stream as Retailer.
    const sseRes = await fetch(
      `${base}/api/rooms/${game.joinCode}/events?token=${encodeURIComponent(rJoin.playerToken)}`,
      { signal: abort.signal },
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);

    let rawStream = '';
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          rawStream += decoder.decode(value, { stream: true });
        }
      } catch {
        // Expected on abort.
      }
    })();

    // Distributor joins live -> triggers player_joined.
    const dJoin = await fetch(`${base}/api/rooms/${game.joinCode}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'distributor', sessionId: 'session_33333333-3333-4333-8333-333333333333', displayLabel: 'Carol' }),
    }).then((r) => r.json());

    // Submit secret orders including sentinel value 37.
    await fetch(`${base}/api/rooms/${game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': rJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'retailer', orderQuantity: 4 }),
    });
    await fetch(`${base}/api/rooms/${game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': wJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'wholesaler', orderQuantity: 19 }),
    });
    await fetch(`${base}/api/rooms/${game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': dJoin.playerToken },
      body: JSON.stringify({ roundNumber: 1, role: 'distributor', orderQuantity: 37 }),
    });

    await pollUntil(() => {
      const frames = parseSseFrames(rawStream);
      const hasJoined = frames.some((f) => f.event === 'player_joined' && f.data.role === 'distributor');
      const hasAdvanced = frames.some((f) => f.event === 'round_advanced' && f.data.currentRound === 2);
      return hasJoined && hasAdvanced ? frames : null;
    });

    const frames = parseSseFrames(rawStream);
    assert.ok(frames.some((f) => f.event === 'connected' && f.data.role === 'retailer'));
    assert.ok(frames.some((f) => f.event === 'player_joined' && f.data.displayLabel === 'Carol'));
    assert.ok(frames.some((f) => f.event === 'role_locked_move' && f.data.role === 'distributor'));
    assert.ok(frames.some((f) => f.event === 'role_locked_move' && f.data.role === 'factory'));
    assert.ok(frames.some((f) => f.event === 'round_advanced' && f.data.completedRound === 1));

    // Secret order quantities (19, 37, AI's 29) must NEVER appear in SSE payloads.
    for (const frame of frames) {
      const serialized = JSON.stringify(frame.data);
      assert.equal(serialized.includes('orderQuantity'), false);
      assert.equal(serialized.includes('orderPlaced'), false);
      assert.equal(/:\s*(19|29|37)(?=[,}])/.test(serialized), false);
    }

    abort.abort();
    await pump;
  } finally {
    abort.abort();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('reconnect hydration via player token restores exact round state and personal history', async (t) => {
  const dbPath = createTempDbPath(t);
  const landingDir = join(dbPath, '..', 'lakehouse');
  const server = createAgentServer({ env: { GAME_DB_PATH: dbPath, ANALYTICS_LANDING_DIR: landingDir } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const createRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visibilityMode: 'role_scoped',
        roles: { retailer: 'human', wholesaler: 'ai', distributor: 'ai', manufacturer: 'ai' },
        demandSequence: [4, 8, 8],
        host: {
          role: 'retailer',
          sessionId: 'session_99999999-9999-4999-8999-999999999999',
          displayLabel: 'ReconnectTester',
        },
      }),
    });
    const created = await createRes.json();
    const token = created.playerToken;
    assert.ok(token.startsWith('ptok_'));

    // Round 1: Retailer submits 4 -> AI roles resolve Round 1 asynchronously -> Round 2.
    await fetch(`${base}/api/rooms/${created.game.joinCode}/moves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Player-Token': token },
      body: JSON.stringify({ roundNumber: 1, role: 'retailer', orderQuantity: 4 }),
    });

    await pollUntil(async () => {
      const res = await fetch(`${base}/api/rooms/hydrate`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      return data.game.currentRound === 2 ? data : null;
    });

    // Retailer submits Round 2 order = 11 (Wait: AI roles might have already submitted Round 2,
    // so check exact hydrated fields for either Round 2 pending or Round 3 advanced).
    const hydrateBefore = await fetch(`${base}/api/rooms/hydrate`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(hydrateBefore.game.currentRound, 2);
    assert.equal(hydrateBefore.viewer.role, 'retailer');
    assert.equal(hydrateBefore.viewer.displayLabel, 'ReconnectTester');
    assert.equal(hydrateBefore.roleState.inventory, 12);
    assert.equal(hydrateBefore.roleState.backlog, 0);
    assert.equal(hydrateBefore.roleState.immediateDownstreamOrder, 8);
    assert.equal(hydrateBefore.history.length, 1);
    assert.equal(hydrateBefore.totals.totalCost, 6);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

// Rendered-component verification. This is deliberately NOT labelled a browser test.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true }, appType: 'custom' });
try {
  const { default: App } = await vite.ssrLoadModule('/src/App.tsx');
  const { MultiplayerLobby } = await vite.ssrLoadModule('/src/multiplayer/MultiplayerLobby.tsx');
  const { MultiplayerTurnView } = await vite.ssrLoadModule('/src/multiplayer/MultiplayerTurnView.tsx');
  const { AiUsageEvidence } = await vite.ssrLoadModule('/src/agent/AiUsageEvidence.tsx');
  const { AiActivityLogging } = await vite.ssrLoadModule('/src/agent/AiActivityLogging.tsx');
  const html = renderToStaticMarkup(createElement(App));
  assert.match(html, /Beer Distribution Game/); assert.match(html, /AI Decision Coach/);
  assert.match(html, /Submit order/); assert.match(html, /Scenario generator/);
  assert.match(html, /Single-Player/); assert.match(html, /Multiplayer/);
  assert.match(html, /Optional participant label/); assert.match(html, /Anonymous sessions and labels are unverified/);

  const lobbyHtml = renderToStaticMarkup(createElement(MultiplayerLobby, {
    participantLabel: 'Ana',
    onParticipantLabelChange: () => {},
    participantError: '',
    existingSession: null,
    onResumeExisting: () => {},
    onClearExisting: () => {},
    onEnterRoom: () => {},
  }));
  assert.match(lobbyHtml, /Create a Multiplayer Room/);
  assert.match(lobbyHtml, /Join a Room/);
  assert.match(lobbyHtml, /Role-Scoped/);

  const mpSession = { roomId: 'game_mock', joinCode: 'ABC234', role: 'retailer', playerToken: 'ptok_mock' };
  const participants = [
    { id: 'p1', gameId: 'game_mock', role: 'retailer', controllerType: 'human', displayLabel: 'Ana', policyName: 'human_player', claimed: true, createdAt: '' },
    { id: 'p2', gameId: 'game_mock', role: 'wholesaler', controllerType: 'human', displayLabel: 'Marko', policyName: 'human_player', claimed: true, createdAt: '' },
    { id: 'p3', gameId: 'game_mock', role: 'distributor', controllerType: 'ai', displayLabel: 'AI Distributor', policyName: 'base_stock_anchor_v1', claimed: false, createdAt: '' },
    { id: 'p4', gameId: 'game_mock', role: 'factory', controllerType: 'ai', displayLabel: 'AI Factory', policyName: 'base_stock_anchor_v1', claimed: false, createdAt: '' },
  ];
  const activeMpView = {
    fullVisibility: false,
    game: {
      id: 'game_mock',
      joinCode: 'ABC234',
      mode: 'multiplayer',
      status: 'in_progress',
      visibilityMode: 'role_scoped',
      currentRound: 2,
      totalRounds: 10,
      rules: { startingInventory: 12, startingBackorders: 0, holdingCostPerUnit: 0.5, backorderCostPerUnit: 1, shippingDelayWeeks: 2, orderDelayWeeks: 0, productionDelayWeeks: 2, initialPipelineShipment: 4, initialPipelineOrder: 4 },
    },
    viewer: { role: 'retailer', displayLabel: 'Ana', controllerType: 'human', hasSubmittedCurrentRound: true, currentRoundOrderPlaced: 6 },
    roleState: { role: 'retailer', round: 2, inventory: 12, backlog: 0, backorders: 0, incomingShipments: [{ arrivalRound: 3, quantity: 4 }], immediateDownstreamOrder: 4 },
    history: [],
    totals: { totalHoldingCost: 6, totalBackorderCost: 0, totalCost: 6 },
    participants,
    barrier: { roundNumber: 2, submittedCount: 2, requiredCount: 4, submittedRoles: ['retailer', 'distributor'], pendingRoles: ['wholesaler', 'factory'], allSubmitted: false },
  };
  const turnHtml = renderToStaticMarkup(createElement(MultiplayerTurnView, {
    session: mpSession,
    initialView: activeMpView,
    onLeaveRoom: () => {},
  }));
  assert.match(turnHtml, /ABC234/);
  assert.match(turnHtml, /Lockstep turn barrier/);
  assert.match(turnHtml, /Locked in/);
  assert.match(turnHtml, /Waiting on:/);
  assert.match(turnHtml, /Wholesaler, Factory/);

  const completedMpView = {
    ...activeMpView,
    fullVisibility: true,
    game: { ...activeMpView.game, status: 'completed', currentRound: 1, totalRounds: 1 },
    fullSnapshot: {
      currentRoundState: {},
      moves: [],
      roundStates: ['retailer', 'wholesaler', 'distributor', 'factory'].map((role) => ({
        id: `rs_${role}`, gameId: 'game_mock', roundNumber: 1, role,
        customerDemand: 4, openingInventory: 12, openingBackorders: 0, incomingShipment: 4,
        incomingDemand: 4, orderPlaced: role === 'factory' ? 8 : 4, unitsShipped: 4,
        newlyBackorderedUnits: 0, endingInventory: 12, endingBackorders: 0,
        holdingCost: 6, backorderCost: 0, totalCost: 6,
        incomingShipments: [], incomingOrders: [], resolvedAt: '',
      })),
    },
  };
  const completedHtml = renderToStaticMarkup(createElement(MultiplayerTurnView, {
    session: mpSession,
    initialView: completedMpView,
    onLeaveRoom: () => {},
  }));
  assert.match(completedHtml, /Supply-Chain Bullwhip Results/);
  assert.match(completedHtml, /Historical PySpark cohort benchmarks/);
  assert.match(completedHtml, /Orders by round/);
  const base = { status: 'completed', stopReason: 'completed', provider: 'gemini', model: 'gemini-3.1-flash-lite',
    modelCalls: 2, countTokenCalls: 2, providerHttpCalls: 4, toolCallCount: 1, stepCount: 2, priceDate: '2026-10-29',
    usageStatus: 'complete', usage: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 0, totalTokenCount: 120 },
    estimatedUsd: 0.000055, knownEstimatedUsd: 0.000055, accounting: { reservationStatus: 'reserved', chargedEstimateUsd: 0.001408 } };
  const known = renderToStaticMarkup(createElement(AiUsageEvidence, { evidence: base }));
  assert.match(known, /\$0\.000055/); assert.match(known, /gemini-3\.1-flash-lite/);
  assert.match(known, /Token-count requests: 2/); assert.match(known, /Provider requests: 4/);
  const partial = renderToStaticMarkup(createElement(AiUsageEvidence, { evidence: { ...base, usageStatus: 'partial',
    usage: { ...base.usage, thoughtsTokenCount: null }, estimatedUsd: null } }));
  assert.match(partial, /thinking unknown/); assert.match(partial, /Estimated cost: unknown/);
  assert.match(partial, /Known portion: \$0\.000055; remaining usage unknown/);
  const unavailable = renderToStaticMarkup(createElement(AiUsageEvidence, { evidence: { ...base,
    accounting: { reservationStatus: 'retained', ledgerStatus: 'unavailable' } } }));
  assert.match(unavailable, /Usage records are unavailable/);
  const loggingBase = { enabled: true, status: 'recorded', requestId: 'req_mock', sessionId: 'session_mock', eventsRecorded: 18, eventsMissing: 0 };
  assert.match(renderToStaticMarkup(createElement(AiActivityLogging, { logging: loggingBase })), /AI activity record: recorded/);
  assert.match(renderToStaticMarkup(createElement(AiActivityLogging, { logging: { ...loggingBase, status: 'partial', reason: 'storage_full' } })), /Some activity may be missing/);
  assert.match(renderToStaticMarkup(createElement(AiActivityLogging, { logging: { ...loggingBase, enabled: false, status: 'unavailable', reason: 'disabled' } })), /recording is off/);
  console.log('RENDERED UI SMOKE PASS: initial game, multiplayer lobby/turn/bullwhip views, participant label, usage/cost, recorded/partial/disabled logging. Browser interactions not tested.');
} finally { await vite.close(); }

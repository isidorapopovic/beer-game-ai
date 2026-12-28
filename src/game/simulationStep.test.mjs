import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SIMULATION_RULES,
  SUPPLY_CHAIN_ROLES,
  createInitialRoundState,
  fulfillRoleDemand,
  stepBeerGameRound,
  validateSimulationRules,
} from "./simulationStep.ts";

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

test("steady-state equilibrium keeps all 4 roles at 12 inventory, 0 backorders, and $24 total cost", () => {
  let state = createInitialRoundState();
  const orders = { retailer: 4, wholesaler: 4, distributor: 4, factory: 4 };

  for (let expectedRound = 1; expectedRound <= 5; expectedRound += 1) {
    const output = stepBeerGameRound({
      state,
      orders,
      customerDemand: 4,
    });

    assert.equal(output.completedRound, expectedRound);
    assert.equal(output.nextState.round, expectedRound + 1);
    assert.equal(output.costs.totalHoldingCost, 24);
    assert.equal(output.costs.totalBackorderCost, 0);
    assert.equal(output.costs.totalCost, 24);

    for (const role of SUPPLY_CHAIN_ROLES) {
      assert.equal(output.roleOutcomes[role].endingInventory, 12);
      assert.equal(output.roleOutcomes[role].endingBackorders, 0);
      assert.equal(output.roleOutcomes[role].costs.holdingCost, 6);
      assert.equal(output.roleOutcomes[role].costs.backorderCost, 0);
      assert.equal(output.roleOutcomes[role].costs.totalCost, 6);
      assert.equal(output.nextState.roles[role].inventory, 12);
      assert.equal(output.nextState.roles[role].backorders, 0);
    }

    state = output.nextState;
  }
});

test("stepBeerGameRound is pure, non-mutating, and deterministic with deep-frozen inputs", () => {
  const state = deepFreeze(createInitialRoundState());
  const orders = deepFreeze({
    retailer: 6,
    wholesaler: 5,
    distributor: 4,
    factory: 7,
  });

  const first = stepBeerGameRound({ state, orders, customerDemand: 8 });
  const second = stepBeerGameRound({ state, orders, customerDemand: 8 });

  assert.deepStrictEqual(first, second);
  assert.equal(state.round, 1);
  assert.equal(state.roles.retailer.inventory, 12);
  assert.equal(state.roles.retailer.incomingShipments.length, 2);
});

test("cross-echelon shipping delay and upstream shortage propagate and clear backorders first", () => {
  const state = {
    round: 1,
    roles: {
      retailer: { inventory: 10, backorders: 0, incomingShipments: [], incomingOrders: [] },
      wholesaler: { inventory: 3, backorders: 0, incomingShipments: [], incomingOrders: [] },
      distributor: { inventory: 12, backorders: 0, incomingShipments: [], incomingOrders: [] },
      factory: { inventory: 12, backorders: 0, incomingShipments: [], incomingOrders: [] },
    },
  };

  // Round 1: retailer orders 10 from wholesaler, but wholesaler only has 3.
  const round1 = stepBeerGameRound({
    state,
    orders: { retailer: 10, wholesaler: 10, distributor: 0, factory: 0 },
    customerDemand: 4,
  });

  assert.equal(round1.roleOutcomes.wholesaler.unitsShipped, 3);
  assert.equal(round1.roleOutcomes.wholesaler.endingInventory, 0);
  assert.equal(round1.roleOutcomes.wholesaler.endingBackorders, 7);
  assert.equal(round1.roleOutcomes.wholesaler.costs.backorderCost, 7);
  assert.deepEqual(round1.nextState.roles.retailer.incomingShipments, [
    { arrivalRound: 3, quantity: 3 },
  ]);
  // Distributor had 12 and shipped 10 to wholesaler, arriving in round 3.
  assert.deepEqual(round1.nextState.roles.wholesaler.incomingShipments, [
    { arrivalRound: 3, quantity: 10 },
  ]);

  // Round 2: no shipments arrive yet; wholesaler backorder stays 7.
  const round2 = stepBeerGameRound({
    state: round1.nextState,
    orders: { retailer: 0, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 0,
  });
  assert.equal(round2.roleOutcomes.wholesaler.incomingShipment, 0);
  assert.equal(round2.roleOutcomes.wholesaler.endingBackorders, 7);

  // Round 3: 10 units arrive at wholesaler; retailer asks for 4 more.
  // Wholesaler clears 7 backorders first, then ships 3 of the 4 new demand -> 1 backorder left.
  const round3 = stepBeerGameRound({
    state: round2.nextState,
    orders: { retailer: 4, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 0,
  });
  assert.equal(round3.roleOutcomes.retailer.incomingShipment, 3);
  assert.equal(round3.roleOutcomes.wholesaler.incomingShipment, 10);
  assert.equal(round3.roleOutcomes.wholesaler.unitsShipped, 10);
  assert.equal(round3.roleOutcomes.wholesaler.endingInventory, 0);
  assert.equal(round3.roleOutcomes.wholesaler.endingBackorders, 1);
  assert.equal(round3.roleOutcomes.wholesaler.newlyBackorderedUnits, 1);
  assert.deepEqual(round3.nextState.roles.retailer.incomingShipments, [
    { arrivalRound: 5, quantity: 10 },
  ]);
});

test("factory production lead time delivers orders.factory after productionDelayWeeks", () => {
  const rules = {
    ...DEFAULT_SIMULATION_RULES,
    shippingDelayWeeks: 1,
    productionDelayWeeks: 3,
  };
  const state = {
    round: 1,
    roles: {
      retailer: { inventory: 0, backorders: 0, incomingShipments: [], incomingOrders: [] },
      wholesaler: { inventory: 0, backorders: 0, incomingShipments: [], incomingOrders: [] },
      distributor: { inventory: 0, backorders: 0, incomingShipments: [], incomingOrders: [] },
      factory: { inventory: 0, backorders: 0, incomingShipments: [], incomingOrders: [] },
    },
  };

  const r1 = stepBeerGameRound({
    state,
    orders: { retailer: 0, wholesaler: 0, distributor: 0, factory: 9 },
    customerDemand: 0,
    rules,
  });
  assert.deepEqual(r1.nextState.roles.factory.incomingShipments, [
    { arrivalRound: 4, quantity: 9 },
  ]);

  const r2 = stepBeerGameRound({
    state: r1.nextState,
    orders: { retailer: 0, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 0,
    rules,
  });
  assert.equal(r2.roleOutcomes.factory.incomingShipment, 0);

  const r3 = stepBeerGameRound({
    state: r2.nextState,
    orders: { retailer: 0, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 0,
    rules,
  });
  assert.equal(r3.roleOutcomes.factory.incomingShipment, 0);

  const r4 = stepBeerGameRound({
    state: r3.nextState,
    orders: { retailer: 0, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 0,
    rules,
  });
  assert.equal(r4.roleOutcomes.factory.incomingShipment, 9);
  assert.equal(r4.roleOutcomes.factory.endingInventory, 9);
});

test("orderDelayWeeks > 0 queues downstream orders before arriving upstream", () => {
  const rules = { ...DEFAULT_SIMULATION_RULES, orderDelayWeeks: 1 };
  const state = createInitialRoundState({
    initialInventory: 10,
    initialBackorders: 0,
    initialPipelineQuantity: 0,
    rules,
  });

  const round1 = stepBeerGameRound({
    state,
    orders: { retailer: 7, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 2,
    rules,
  });

  // Retailer's order of 7 is delayed 1 round and does not hit wholesaler in round 1.
  assert.equal(round1.roleOutcomes.wholesaler.incomingDemand, 0);
  assert.equal(round1.roleOutcomes.wholesaler.endingInventory, 10);
  assert.deepEqual(round1.nextState.roles.wholesaler.incomingOrders, [
    { arrivalRound: 2, quantity: 7 },
  ]);

  const round2 = stepBeerGameRound({
    state: round1.nextState,
    orders: { retailer: 0, wholesaler: 0, distributor: 0, factory: 0 },
    customerDemand: 0,
    rules,
  });

  assert.equal(round2.roleOutcomes.wholesaler.incomingDemand, 7);
  assert.equal(round2.roleOutcomes.wholesaler.unitsShipped, 7);
  assert.equal(round2.roleOutcomes.wholesaler.endingInventory, 3);
  assert.deepEqual(round2.nextState.roles.wholesaler.incomingOrders, []);
});

test("multi-round pure replay via Array.reduce accumulates costs consistently", () => {
  const initialState = createInitialRoundState();
  const turns = [
    { customerDemand: 4, orders: { retailer: 4, wholesaler: 4, distributor: 4, factory: 4 } },
    { customerDemand: 8, orders: { retailer: 8, wholesaler: 6, distributor: 5, factory: 4 } },
    { customerDemand: 8, orders: { retailer: 8, wholesaler: 10, distributor: 8, factory: 6 } },
    { customerDemand: 8, orders: { retailer: 6, wholesaler: 8, distributor: 10, factory: 8 } },
  ];

  const replay = turns.reduce(
    (acc, turn) => {
      const result = stepBeerGameRound({
        state: acc.state,
        orders: turn.orders,
        customerDemand: turn.customerDemand,
      });
      return {
        state: result.nextState,
        totalCost: acc.totalCost + result.costs.totalCost,
        rounds: [...acc.rounds, result],
      };
    },
    { state: initialState, totalCost: 0, rounds: [] },
  );

  assert.equal(replay.state.round, 5);
  assert.equal(replay.rounds.length, 4);
  const summed = replay.rounds.reduce((sum, round) => sum + round.costs.totalCost, 0);
  assert.equal(replay.totalCost, summed);
  // Retailer: inv 12+4-4=12 (6) | 12+4-8=8 (4) | 8+4-8=4 (2) | 4+8-8=4 (2)
  assert.deepEqual(
    replay.rounds.map((r) => r.roleOutcomes.retailer.endingInventory),
    [12, 8, 4, 4],
  );
  assert.deepEqual(
    replay.rounds.map((r) => r.roleOutcomes.retailer.costs.totalCost),
    [6, 4, 2, 2],
  );
});

test("fulfillRoleDemand computes exact inventory, backorder, and cost breakdown", () => {
  const result = fulfillRoleDemand({
    openingInventory: 2,
    openingBackorders: 3,
    incomingShipment: 4,
    demand: 5,
    inventoryCostPerUnit: 0.5,
    backorderCostPerUnit: 1,
  });

  assert.deepEqual(result, {
    endingInventory: 0,
    endingBackorders: 2,
    unitsFulfilled: 6,
    newlyBackorderedUnits: 2,
    costs: { holdingCost: 0, backorderCost: 2, totalCost: 2 },
  });
});

test("validation rejects invalid rules, orders, demand, roles, rounds, and stale pipeline entries", () => {
  const validState = createInitialRoundState();
  const validOrders = { retailer: 4, wholesaler: 4, distributor: 4, factory: 4 };

  assert.throws(() => validateSimulationRules({ ...DEFAULT_SIMULATION_RULES, shippingDelayWeeks: 0 }));
  assert.throws(() => validateSimulationRules({ ...DEFAULT_SIMULATION_RULES, productionDelayWeeks: 0 }));
  assert.throws(() => validateSimulationRules({ ...DEFAULT_SIMULATION_RULES, orderDelayWeeks: -1 }));
  assert.throws(() => validateSimulationRules({ ...DEFAULT_SIMULATION_RULES, inventoryCostPerUnit: -0.5 }));
  assert.throws(() => validateSimulationRules({ ...DEFAULT_SIMULATION_RULES, backorderCostPerUnit: Number.NaN }));

  assert.throws(() => stepBeerGameRound({ state: validState, orders: validOrders, customerDemand: -1 }));
  assert.throws(() => stepBeerGameRound({ state: validState, orders: validOrders, customerDemand: Number.POSITIVE_INFINITY }));
  assert.throws(() => stepBeerGameRound({ state: validState, orders: { ...validOrders, factory: -1 }, customerDemand: 4 }));
  assert.throws(() => stepBeerGameRound({ state: validState, orders: { ...validOrders, retailer: Number.NaN }, customerDemand: 4 }));
  assert.throws(() =>
    stepBeerGameRound({
      state: validState,
      orders: { retailer: 4, wholesaler: 4, distributor: 4 },
      customerDemand: 4,
    }),
  );
  assert.throws(() =>
    stepBeerGameRound({
      state: { ...validState, round: 0 },
      orders: validOrders,
      customerDemand: 4,
    }),
  );

  const stalePipelineState = {
    ...validState,
    round: 3,
    roles: {
      ...validState.roles,
      retailer: {
        ...validState.roles.retailer,
        incomingShipments: [{ arrivalRound: 2, quantity: 4 }],
      },
    },
  };
  assert.throws(() =>
    stepBeerGameRound({
      state: stalePipelineState,
      orders: validOrders,
      customerDemand: 4,
    }),
  );
});

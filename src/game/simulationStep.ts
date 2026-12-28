export const SUPPLY_CHAIN_ROLES = [
  "retailer",
  "wholesaler",
  "distributor",
  "factory",
] as const;

export type SupplyChainRole = (typeof SUPPLY_CHAIN_ROLES)[number];

export type RoleOrders = Record<SupplyChainRole, number>;

export type PipelineEntry = {
  readonly arrivalRound: number;
  readonly quantity: number;
};

export type RoleState = {
  readonly inventory: number;
  readonly backorders: number;
  readonly incomingShipments: readonly PipelineEntry[];
  readonly incomingOrders: readonly PipelineEntry[];
};

export type RoundState = {
  readonly round: number;
  readonly roles: Readonly<Record<SupplyChainRole, RoleState>>;
};

export type SimulationRules = {
  readonly shippingDelayWeeks: number;
  readonly productionDelayWeeks: number;
  readonly orderDelayWeeks: number;
  readonly inventoryCostPerUnit: number;
  readonly backorderCostPerUnit: number;
};

export const DEFAULT_SIMULATION_RULES: SimulationRules = Object.freeze({
  shippingDelayWeeks: 2,
  productionDelayWeeks: 2,
  orderDelayWeeks: 0,
  inventoryCostPerUnit: 0.5,
  backorderCostPerUnit: 1,
});

export type RoleCostBreakdown = {
  readonly holdingCost: number;
  readonly backorderCost: number;
  readonly totalCost: number;
};

export type RoleRoundOutcome = {
  readonly role: SupplyChainRole;
  readonly openingInventory: number;
  readonly openingBackorders: number;
  readonly incomingShipment: number;
  readonly incomingDemand: number;
  readonly orderPlaced: number;
  readonly unitsShipped: number;
  readonly newlyBackorderedUnits: number;
  readonly endingInventory: number;
  readonly endingBackorders: number;
  readonly costs: RoleCostBreakdown;
};

export type RoundCosts = {
  readonly byRole: Readonly<Record<SupplyChainRole, RoleCostBreakdown>>;
  readonly totalHoldingCost: number;
  readonly totalBackorderCost: number;
  readonly totalCost: number;
};

export type SimulationStepInput = {
  readonly state: RoundState;
  readonly orders: Readonly<RoleOrders>;
  readonly customerDemand: number;
  readonly rules?: SimulationRules;
};

export type SimulationStepOutput = {
  readonly completedRound: number;
  readonly customerDemand: number;
  readonly orders: Readonly<RoleOrders>;
  readonly nextState: RoundState;
  readonly costs: RoundCosts;
  readonly roleOutcomes: Readonly<Record<SupplyChainRole, RoleRoundOutcome>>;
};

export type FulfillRoleDemandInput = {
  readonly openingInventory: number;
  readonly openingBackorders: number;
  readonly incomingShipment: number;
  readonly demand: number;
  readonly inventoryCostPerUnit: number;
  readonly backorderCostPerUnit: number;
};

export type FulfillRoleDemandOutput = {
  readonly endingInventory: number;
  readonly endingBackorders: number;
  readonly unitsFulfilled: number;
  readonly newlyBackorderedUnits: number;
  readonly costs: RoleCostBreakdown;
};

export type CreateInitialRoundStateOptions = {
  readonly initialInventory?: number;
  readonly initialBackorders?: number;
  readonly initialPipelineQuantity?: number;
  readonly rules?: SimulationRules;
};

const DOWNSTREAM_ROLE: Readonly<Record<Exclude<SupplyChainRole, "retailer">, SupplyChainRole>> = {
  wholesaler: "retailer",
  distributor: "wholesaler",
  factory: "distributor",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a finite, non-negative number.`);
  }
  return value;
}

function assertIntegerAtLeast(value: unknown, min: number, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || !Number.isFinite(value) || value < min) {
    throw new Error(`${label} must be a finite integer >= ${min}.`);
  }
  return value;
}

function validatePipeline(
  entries: unknown,
  currentRound: number,
  label: string,
): PipelineEntry[] {
  if (!Array.isArray(entries)) {
    throw new Error(`${label} must be an array.`);
  }

  return entries.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new Error(`${label}[${index}] must be an object.`);
    }
    const arrivalRound = assertIntegerAtLeast(
      entry.arrivalRound,
      currentRound,
      `${label}[${index}].arrivalRound`,
    );
    const quantity = assertNonNegativeFinite(
      entry.quantity,
      `${label}[${index}].quantity`,
    );
    return { arrivalRound, quantity };
  });
}

function partitionPipeline(
  entries: readonly PipelineEntry[],
  currentRound: number,
): { arrivingTotal: number; remaining: PipelineEntry[] } {
  let arrivingTotal = 0;
  const remaining: PipelineEntry[] = [];

  for (const entry of entries) {
    if (entry.arrivalRound === currentRound) {
      arrivingTotal += entry.quantity;
    } else {
      remaining.push({ arrivalRound: entry.arrivalRound, quantity: entry.quantity });
    }
  }

  return { arrivingTotal, remaining };
}

function sortPipeline(entries: readonly PipelineEntry[]): PipelineEntry[] {
  return entries
    .map((entry) => ({ arrivalRound: entry.arrivalRound, quantity: entry.quantity }))
    .sort((first, second) => first.arrivalRound - second.arrivalRound);
}

export function validateSimulationRules(rules: SimulationRules): SimulationRules {
  if (!isPlainObject(rules)) {
    throw new Error("Simulation rules must be an object.");
  }

  const shippingDelayWeeks = assertIntegerAtLeast(
    rules.shippingDelayWeeks,
    1,
    "shippingDelayWeeks",
  );
  const productionDelayWeeks = assertIntegerAtLeast(
    rules.productionDelayWeeks,
    1,
    "productionDelayWeeks",
  );
  const orderDelayWeeks = assertIntegerAtLeast(
    rules.orderDelayWeeks,
    0,
    "orderDelayWeeks",
  );
  const inventoryCostPerUnit = assertNonNegativeFinite(
    rules.inventoryCostPerUnit,
    "inventoryCostPerUnit",
  );
  const backorderCostPerUnit = assertNonNegativeFinite(
    rules.backorderCostPerUnit,
    "backorderCostPerUnit",
  );

  return {
    shippingDelayWeeks,
    productionDelayWeeks,
    orderDelayWeeks,
    inventoryCostPerUnit,
    backorderCostPerUnit,
  };
}

export function fulfillRoleDemand(
  input: FulfillRoleDemandInput,
): FulfillRoleDemandOutput {
  const availableInventory = input.openingInventory + input.incomingShipment;
  const fulfilledBackorders = Math.min(
    input.openingBackorders,
    availableInventory,
  );
  const remainingAfterBackorders = availableInventory - fulfilledBackorders;

  const fulfilledCurrentDemand = Math.min(
    input.demand,
    remainingAfterBackorders,
  );
  const endingInventory = remainingAfterBackorders - fulfilledCurrentDemand;
  const endingBackorders =
    input.openingBackorders -
    fulfilledBackorders +
    input.demand -
    fulfilledCurrentDemand;

  const holdingCost = endingInventory * input.inventoryCostPerUnit;
  const backorderCost = endingBackorders * input.backorderCostPerUnit;

  return {
    endingInventory,
    endingBackorders,
    unitsFulfilled: fulfilledBackorders + fulfilledCurrentDemand,
    newlyBackorderedUnits: input.demand - fulfilledCurrentDemand,
    costs: {
      holdingCost,
      backorderCost,
      totalCost: holdingCost + backorderCost,
    },
  };
}

export function createInitialRoundState(
  options: CreateInitialRoundStateOptions = {},
): RoundState {
  if (!isPlainObject(options)) {
    throw new Error("Initial round state options must be an object.");
  }

  const rules = validateSimulationRules(options.rules ?? DEFAULT_SIMULATION_RULES);
  const initialInventory = assertNonNegativeFinite(
    options.initialInventory ?? 12,
    "initialInventory",
  );
  const initialBackorders = assertNonNegativeFinite(
    options.initialBackorders ?? 0,
    "initialBackorders",
  );
  const initialPipelineQuantity = assertNonNegativeFinite(
    options.initialPipelineQuantity ?? 4,
    "initialPipelineQuantity",
  );

  const buildEntries = (count: number): PipelineEntry[] => {
    if (initialPipelineQuantity <= 0 || count <= 0) {
      return [];
    }
    const entries: PipelineEntry[] = [];
    for (let arrivalRound = 1; arrivalRound <= count; arrivalRound += 1) {
      entries.push({ arrivalRound, quantity: initialPipelineQuantity });
    }
    return entries;
  };

  const roles = {} as Record<SupplyChainRole, RoleState>;

  for (const role of SUPPLY_CHAIN_ROLES) {
    const shipmentDelay =
      role === "factory" ? rules.productionDelayWeeks : rules.shippingDelayWeeks;
    roles[role] = {
      inventory: initialInventory,
      backorders: initialBackorders,
      incomingShipments: buildEntries(shipmentDelay),
      incomingOrders: role === "retailer" ? [] : buildEntries(rules.orderDelayWeeks),
    };
  }

  return {
    round: 1,
    roles,
  };
}

export function stepBeerGameRound(input: SimulationStepInput): SimulationStepOutput {
  if (!isPlainObject(input)) {
    throw new Error("Simulation step input must be an object.");
  }

  const rules = validateSimulationRules(input.rules ?? DEFAULT_SIMULATION_RULES);

  if (!isPlainObject(input.state)) {
    throw new Error("Simulation state must be an object.");
  }
  const round = assertIntegerAtLeast(input.state.round, 1, "state.round");

  if (!isPlainObject(input.state.roles)) {
    throw new Error("Simulation state.roles must be an object.");
  }

  const customerDemand = assertNonNegativeFinite(
    input.customerDemand,
    "customerDemand",
  );

  if (!isPlainObject(input.orders)) {
    throw new Error("Orders must be an object.");
  }

  const orders = {} as RoleOrders;
  const validatedRoles = {} as Record<SupplyChainRole, {
    inventory: number;
    backorders: number;
    incomingShipments: PipelineEntry[];
    incomingOrders: PipelineEntry[];
  }>;

  for (const role of SUPPLY_CHAIN_ROLES) {
    if (!Object.hasOwn(input.orders, role)) {
      throw new Error(`Missing order for role "${role}".`);
    }
    orders[role] = assertNonNegativeFinite(input.orders[role], `orders.${role}`);

    if (!Object.hasOwn(input.state.roles, role)) {
      throw new Error(`Missing state for role "${role}".`);
    }
    const roleState = input.state.roles[role];
    if (!isPlainObject(roleState)) {
      throw new Error(`state.roles.${role} must be an object.`);
    }

    validatedRoles[role] = {
      inventory: assertNonNegativeFinite(
        roleState.inventory,
        `state.roles.${role}.inventory`,
      ),
      backorders: assertNonNegativeFinite(
        roleState.backorders,
        `state.roles.${role}.backorders`,
      ),
      incomingShipments: validatePipeline(
        roleState.incomingShipments,
        round,
        `state.roles.${role}.incomingShipments`,
      ),
      incomingOrders: validatePipeline(
        roleState.incomingOrders,
        round,
        `state.roles.${role}.incomingOrders`,
      ),
    };
  }

  const nextShipmentsByRole = {} as Record<SupplyChainRole, PipelineEntry[]>;
  const nextOrdersByRole = {} as Record<SupplyChainRole, PipelineEntry[]>;
  const roleOutcomes = {} as Record<SupplyChainRole, RoleRoundOutcome>;
  const costsByRole = {} as Record<SupplyChainRole, RoleCostBreakdown>;

  let totalHoldingCost = 0;
  let totalBackorderCost = 0;
  let totalCost = 0;

  for (const role of SUPPLY_CHAIN_ROLES) {
    const current = validatedRoles[role];
    const shipmentPartition = partitionPipeline(current.incomingShipments, round);
    const orderPartition = partitionPipeline(current.incomingOrders, round);

    let incomingDemand: number;
    const nextIncomingOrders = orderPartition.remaining;

    if (role === "retailer") {
      incomingDemand = customerDemand;
    } else {
      const downstreamOrder = orders[DOWNSTREAM_ROLE[role]];
      if (rules.orderDelayWeeks === 0) {
        incomingDemand = orderPartition.arrivingTotal + downstreamOrder;
      } else {
        incomingDemand = orderPartition.arrivingTotal;
        if (downstreamOrder > 0) {
          nextIncomingOrders.push({
            arrivalRound: round + rules.orderDelayWeeks,
            quantity: downstreamOrder,
          });
        }
      }
    }

    const fulfillment = fulfillRoleDemand({
      openingInventory: current.inventory,
      openingBackorders: current.backorders,
      incomingShipment: shipmentPartition.arrivingTotal,
      demand: incomingDemand,
      inventoryCostPerUnit: rules.inventoryCostPerUnit,
      backorderCostPerUnit: rules.backorderCostPerUnit,
    });

    nextShipmentsByRole[role] = shipmentPartition.remaining;
    nextOrdersByRole[role] = sortPipeline(nextIncomingOrders);
    costsByRole[role] = fulfillment.costs;
    totalHoldingCost += fulfillment.costs.holdingCost;
    totalBackorderCost += fulfillment.costs.backorderCost;
    totalCost += fulfillment.costs.totalCost;

    roleOutcomes[role] = {
      role,
      openingInventory: current.inventory,
      openingBackorders: current.backorders,
      incomingShipment: shipmentPartition.arrivingTotal,
      incomingDemand,
      orderPlaced: orders[role],
      unitsShipped: fulfillment.unitsFulfilled,
      newlyBackorderedUnits: fulfillment.newlyBackorderedUnits,
      endingInventory: fulfillment.endingInventory,
      endingBackorders: fulfillment.endingBackorders,
      costs: fulfillment.costs,
    };
  }

  // Dispatch outbound shipments into upstream/downstream pipelines.
  const shipmentArrivalRound = round + rules.shippingDelayWeeks;
  if (roleOutcomes.wholesaler.unitsShipped > 0) {
    nextShipmentsByRole.retailer.push({
      arrivalRound: shipmentArrivalRound,
      quantity: roleOutcomes.wholesaler.unitsShipped,
    });
  }
  if (roleOutcomes.distributor.unitsShipped > 0) {
    nextShipmentsByRole.wholesaler.push({
      arrivalRound: shipmentArrivalRound,
      quantity: roleOutcomes.distributor.unitsShipped,
    });
  }
  if (roleOutcomes.factory.unitsShipped > 0) {
    nextShipmentsByRole.distributor.push({
      arrivalRound: shipmentArrivalRound,
      quantity: roleOutcomes.factory.unitsShipped,
    });
  }
  if (orders.factory > 0) {
    nextShipmentsByRole.factory.push({
      arrivalRound: round + rules.productionDelayWeeks,
      quantity: orders.factory,
    });
  }

  const nextRoles = {} as Record<SupplyChainRole, RoleState>;
  for (const role of SUPPLY_CHAIN_ROLES) {
    nextRoles[role] = {
      inventory: roleOutcomes[role].endingInventory,
      backorders: roleOutcomes[role].endingBackorders,
      incomingShipments: sortPipeline(nextShipmentsByRole[role]),
      incomingOrders: nextOrdersByRole[role],
    };
  }

  return {
    completedRound: round,
    customerDemand,
    orders,
    nextState: {
      round: round + 1,
      roles: nextRoles,
    },
    costs: {
      byRole: costsByRole,
      totalHoldingCost,
      totalBackorderCost,
      totalCost,
    },
    roleOutcomes,
  };
}

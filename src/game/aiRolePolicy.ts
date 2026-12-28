import { DEFAULT_SIMULATION_RULES } from "./simulationStep.ts";
import type {
  RoleState,
  SimulationRules,
  SupplyChainRole,
} from "./simulationStep.ts";

export type AiRoleDecisionTrace = {
  readonly policy: "base_stock_anchor_v1";
  readonly role: SupplyChainRole;
  readonly observedDemand: number;
  readonly openingInventory: number;
  readonly openingBackorders: number;
  readonly pipelineUnits: number;
  readonly inventoryPosition: number;
  readonly targetInventory: number;
  readonly targetPosition: number;
  readonly adjustmentFactor: number;
  readonly orderQuantity: number;
};

export type AiRoleDecision = {
  readonly orderQuantity: number;
  readonly trace: AiRoleDecisionTrace;
};

export type DecideAiRoleOrderInput = {
  readonly role: SupplyChainRole;
  readonly roleState: RoleState;
  readonly observedDemand: number;
  readonly rules?: SimulationRules;
  readonly targetInventory?: number;
  readonly adjustmentFactor?: number;
};

export const DEFAULT_AI_TARGET_INVENTORY = 12;
export const DEFAULT_AI_ADJUSTMENT_FACTOR = 0.5;

function assertNonNegativeFinite(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a finite, non-negative number.`);
  }
  return value;
}

export function decideAiRoleOrder(input: DecideAiRoleOrderInput): AiRoleDecision {
  const rules = input.rules ?? DEFAULT_SIMULATION_RULES;
  const observedDemand = assertNonNegativeFinite(
    input.observedDemand,
    "observedDemand",
  );
  const targetInventory = assertNonNegativeFinite(
    input.targetInventory ?? DEFAULT_AI_TARGET_INVENTORY,
    "targetInventory",
  );
  const adjustmentFactor = assertNonNegativeFinite(
    input.adjustmentFactor ?? DEFAULT_AI_ADJUSTMENT_FACTOR,
    "adjustmentFactor",
  );

  const pipelineUnits = input.roleState.incomingShipments.reduce(
    (sum, entry) => sum + entry.quantity,
    0,
  );
  const inventoryPosition =
    input.roleState.inventory - input.roleState.backorders + pipelineUnits;
  const leadTime =
    input.role === "factory"
      ? rules.productionDelayWeeks
      : rules.shippingDelayWeeks;
  const targetPosition = targetInventory + observedDemand * leadTime;
  const orderQuantity = Math.max(
    0,
    Math.round(
      observedDemand + (targetPosition - inventoryPosition) * adjustmentFactor,
    ),
  );

  return {
    orderQuantity,
    trace: {
      policy: "base_stock_anchor_v1",
      role: input.role,
      observedDemand,
      openingInventory: input.roleState.inventory,
      openingBackorders: input.roleState.backorders,
      pipelineUnits,
      inventoryPosition,
      targetInventory,
      targetPosition,
      adjustmentFactor,
      orderQuantity,
    },
  };
}

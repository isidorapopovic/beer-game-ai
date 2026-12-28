import type {
  AnalyticsBenchmarksResponse,
  CanonicalRole,
  CohortBenchmarkRow,
  ControllerType,
  FullRoomSnapshot,
  RoomParticipant,
} from "../game/multiplayerClient.ts";

export const CANONICAL_ROLES: readonly CanonicalRole[] = [
  "retailer",
  "wholesaler",
  "distributor",
  "factory",
];

export const ROLE_LABELS: Record<CanonicalRole, string> = {
  retailer: "Retailer",
  wholesaler: "Wholesaler",
  distributor: "Distributor",
  factory: "Factory",
};

export type RoleBullwhipMetrics = {
  role: CanonicalRole;
  controllerType: ControllerType;
  displayLabel: string | null;
  roundsPlayed: number;
  totalCost: number;
  totalHoldingCost: number;
  totalBackorderCost: number;
  maxBackorderDepth: number;
  stockoutRounds: number;
  orderVariance: number;
  demandVariance: number;
  bullwhipRatio: number | null;
  avgEndingInventory: number;
};

export type RoundOrderMatrixRow = {
  roundNumber: number;
  customerDemand: number;
  ordersByRole: Partial<Record<CanonicalRole, number>>;
};

export type SupplyChainBullwhipReport = {
  roles: RoleBullwhipMetrics[];
  totalSupplyChainCost: number;
  roundMatrix: RoundOrderMatrixRow[];
};

function populationVariance(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const sqDiffSum = values.reduce((sum, v) => sum + (v - mean) ** 2, 0);
  return sqDiffSum / values.length;
}

export function computeSupplyChainBullwhip(
  fullSnapshot: FullRoomSnapshot,
  participants: readonly RoomParticipant[],
): SupplyChainBullwhipReport {
  const participantByRole = new Map<CanonicalRole, RoomParticipant>();
  for (const participant of participants) {
    participantByRole.set(participant.role, participant);
  }

  const rowsByRole = new Map<CanonicalRole, typeof fullSnapshot.roundStates>();
  for (const role of CANONICAL_ROLES) {
    rowsByRole.set(role, []);
  }
  const matrixMap = new Map<number, RoundOrderMatrixRow>();

  for (const stateRow of fullSnapshot.roundStates) {
    const roleRows = rowsByRole.get(stateRow.role);
    if (roleRows) {
      roleRows.push(stateRow);
    }

    let matrixRow = matrixMap.get(stateRow.roundNumber);
    if (!matrixRow) {
      matrixRow = {
        roundNumber: stateRow.roundNumber,
        customerDemand: stateRow.customerDemand,
        ordersByRole: {},
      };
      matrixMap.set(stateRow.roundNumber, matrixRow);
    }
    matrixRow.ordersByRole[stateRow.role] = stateRow.orderPlaced;
  }

  const roles: RoleBullwhipMetrics[] = CANONICAL_ROLES.map((role) => {
    const roleRows = (rowsByRole.get(role) ?? []).slice().sort((a, b) => a.roundNumber - b.roundNumber);
    const participant = participantByRole.get(role);
    const orders = roleRows.map((row) => row.orderPlaced);
    const demands = roleRows.map((row) => row.incomingDemand);
    const orderVariance = populationVariance(orders);
    const demandVariance = populationVariance(demands);
    const totalHoldingCost = roleRows.reduce((sum, row) => sum + row.holdingCost, 0);
    const totalBackorderCost = roleRows.reduce((sum, row) => sum + row.backorderCost, 0);
    const totalCost = roleRows.reduce((sum, row) => sum + row.totalCost, 0);
    const maxBackorderDepth = roleRows.reduce((max, row) => Math.max(max, row.endingBackorders), 0);
    const stockoutRounds = roleRows.filter((row) => row.endingBackorders > 0).length;
    const avgEndingInventory =
      roleRows.length > 0
        ? roleRows.reduce((sum, row) => sum + row.endingInventory, 0) / roleRows.length
        : 0;

    return {
      role,
      controllerType: participant?.controllerType ?? "human",
      displayLabel: participant?.displayLabel ?? null,
      roundsPlayed: roleRows.length,
      totalCost,
      totalHoldingCost,
      totalBackorderCost,
      maxBackorderDepth,
      stockoutRounds,
      orderVariance,
      demandVariance,
      bullwhipRatio: demandVariance > 0 ? orderVariance / demandVariance : null,
      avgEndingInventory,
    };
  });

  const totalSupplyChainCost = roles.reduce((sum, entry) => sum + entry.totalCost, 0);
  const roundMatrix = [...matrixMap.values()].sort((a, b) => a.roundNumber - b.roundNumber);

  return {
    roles,
    totalSupplyChainCost,
    roundMatrix,
  };
}

export function findMatchingCohort(
  benchmarks: AnalyticsBenchmarksResponse | null,
  criteria: {
    gameMode: string;
    visibilityMode: string;
    controllerType: ControllerType;
    role: CanonicalRole;
  },
): CohortBenchmarkRow | null {
  if (!benchmarks || !benchmarks.available) return null;
  return (
    benchmarks.cohorts.find(
      (row) =>
        row.game_mode === criteria.gameMode &&
        row.visibility_mode === criteria.visibilityMode &&
        row.controller_type === criteria.controllerType &&
        row.role === criteria.role,
    ) ?? null
  );
}

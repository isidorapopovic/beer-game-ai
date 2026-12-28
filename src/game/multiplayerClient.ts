import type { ParticipantContext } from "../agent/participantContext";

const STORAGE_KEY = "beer-game-ai.multiplayer-session.v1";

export type CanonicalRole = "retailer" | "wholesaler" | "distributor" | "factory";
export type MultiplayerRole = CanonicalRole | "manufacturer";
export type VisibilityMode = "role_scoped" | "full_visibility";
export type ControllerType = "human" | "ai";
export type GameStatus = "waiting" | "in_progress" | "completed";

export type StoredPlayerSession = {
  roomId: string;
  joinCode: string | null;
  role: string;
  playerToken: string;
};

export type RoomParticipant = {
  id: string;
  gameId: string;
  role: CanonicalRole;
  controllerType: ControllerType;
  displayLabel: string | null;
  policyName: string | null;
  claimed: boolean;
  createdAt: string;
};

export type RoomBarrier = {
  roundNumber: number;
  submittedCount: number;
  requiredCount: number;
  submittedRoles: CanonicalRole[];
  pendingRoles: CanonicalRole[];
  allSubmitted: boolean;
};

export type RolePipelineEntry = {
  arrivalRound: number;
  quantity: number;
};

export type RoleHistoryEntry = {
  roundNumber: number;
  openingInventory: number;
  openingBackorders: number;
  incomingShipment: number;
  immediateDownstreamOrder: number;
  orderPlaced: number;
  unitsShipped: number;
  newlyBackorderedUnits: number;
  endingInventory: number;
  endingBackorders: number;
  holdingCost: number;
  backorderCost: number;
  totalCost: number;
  incomingShipments: RolePipelineEntry[];
  incomingOrders: RolePipelineEntry[];
  resolvedAt: string;
  customerDemand?: number;
};

export type FullSnapshotMove = {
  id: string;
  gameId: string;
  participantId: string;
  roundNumber: number;
  role: CanonicalRole;
  actorType: ControllerType;
  orderQuantity: number;
  aiTrace: Record<string, unknown> | null;
  createdAt: string;
};

export type FullSnapshotRoundState = {
  id: string;
  gameId: string;
  roundNumber: number;
  role: CanonicalRole;
  customerDemand: number;
  openingInventory: number;
  openingBackorders: number;
  incomingShipment: number;
  incomingDemand: number;
  orderPlaced: number;
  unitsShipped: number;
  newlyBackorderedUnits: number;
  endingInventory: number;
  endingBackorders: number;
  holdingCost: number;
  backorderCost: number;
  totalCost: number;
  incomingShipments: RolePipelineEntry[];
  incomingOrders: RolePipelineEntry[];
  resolvedAt: string;
};

export type FullRoomSnapshot = {
  currentRoundState: Record<string, unknown>;
  roundStates: FullSnapshotRoundState[];
  moves: FullSnapshotMove[];
};

export type RoomGameView = {
  id: string;
  joinCode: string | null;
  mode: string;
  status: GameStatus;
  visibilityMode: VisibilityMode;
  currentRound: number;
  totalRounds: number;
  rules: {
    startingInventory: number;
    startingBackorders: number;
    holdingCostPerUnit: number;
    backorderCostPerUnit: number;
    shippingDelayWeeks: number;
    orderDelayWeeks: number;
    productionDelayWeeks: number;
    initialPipelineShipment: number;
    initialPipelineOrder: number;
  };
  demandSequence?: number[];
};

export type RoleProjectedView = {
  fullVisibility: boolean;
  game: RoomGameView;
  viewer: {
    role: CanonicalRole;
    displayLabel: string | null;
    controllerType: ControllerType;
    hasSubmittedCurrentRound: boolean;
    currentRoundOrderPlaced: number | null;
  };
  roleState: {
    role: CanonicalRole;
    round: number;
    inventory: number;
    backlog: number;
    backorders: number;
    incomingShipments: RolePipelineEntry[];
    immediateDownstreamOrder: number | null;
  };
  history: RoleHistoryEntry[];
  totals: {
    totalHoldingCost: number;
    totalBackorderCost: number;
    totalCost: number;
  };
  participants: RoomParticipant[];
  barrier: RoomBarrier;
  fullSnapshot?: FullRoomSnapshot;
};

export type PublicRoomSummary = {
  fullVisibility: boolean;
  game: RoomGameView;
  participants: RoomParticipant[];
  barrier: RoomBarrier;
};

export type CreateRoomResponse = {
  game: RoomGameView;
  participants: RoomParticipant[];
  playerToken?: string;
  hostRole?: CanonicalRole;
  barrier: RoomBarrier;
};

export type JoinRoomResponse = {
  game: RoomGameView;
  participant: RoomParticipant;
  participants: RoomParticipant[];
  playerToken: string;
  barrier: RoomBarrier;
};

export type SubmitMoveResponse = {
  game: RoomGameView;
  move: FullSnapshotMove;
  roundResolved: boolean;
  barrier: RoomBarrier;
  view?: RoleProjectedView;
  roundStates?: FullSnapshotRoundState[];
};

export type PercentileTriplet = {
  p25: number | null;
  p50: number | null;
  p75: number | null;
};

export type CohortBenchmarkRow = {
  game_mode?: string;
  visibility_mode?: string;
  controller_type?: string;
  role?: string;
  sample_size: number;
  distinct_games: number;
  avg_total_cost: number | null;
  cost_p25: number | null;
  cost_p50: number | null;
  cost_p75: number | null;
  avg_bullwhip_ratio: number | null;
  bullwhip_p25: number | null;
  bullwhip_p50: number | null;
  bullwhip_p75: number | null;
  avg_max_backorder_depth: number | null;
  avg_stockout_rounds: number | null;
  avg_panic_order_rounds: number | null;
};

export type AnalyticsBenchmarksResponse =
  | {
      available: false;
      reason: string;
    }
  | {
      available: true;
      schemaVersion: string;
      generatedAt: string;
      summary: {
        totalGames: number;
        totalRoleRuns: number;
        overallCostPercentiles: PercentileTriplet;
        overallBullwhipPercentiles: PercentileTriplet;
      };
      byMode: CohortBenchmarkRow[];
      byController: CohortBenchmarkRow[];
      byVisibility: CohortBenchmarkRow[];
      cohorts: CohortBenchmarkRow[];
    };

export type RoomEventType = "connected" | "player_joined" | "role_locked_move" | "round_advanced";

export type RoomEvent = {
  type: RoomEventType;
  gameId: string;
  joinCode: string | null;
  role?: string;
  displayLabel?: string | null;
  roundNumber?: number;
  completedRound?: number;
  currentRound?: number;
  status?: string;
  submittedCount?: number;
  requiredCount?: number;
  submittedRoles?: string[];
  pendingRoles?: string[];
  timestamp?: string;
};

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getDefaultStorage(supplied?: StorageLike): StorageLike | null {
  if (supplied) return supplied;
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function apiUrl(baseUrl: string | undefined, path: string): string {
  const normalizedBase = baseUrl ? baseUrl.replace(/\/+$/, "") : "";
  return `${normalizedBase}${path}`;
}

export function savePlayerSession(session: StoredPlayerSession, suppliedStorage?: StorageLike): void {
  const storage = getDefaultStorage(suppliedStorage);
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Disabled browser storage must not break multiplayer gameplay.
  }
}

export function loadPlayerSession(suppliedStorage?: StorageLike): StoredPlayerSession | null {
  const storage = getDefaultStorage(suppliedStorage);
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPlayerSession>;
    if (
      typeof parsed?.roomId === "string" &&
      typeof parsed?.role === "string" &&
      typeof parsed?.playerToken === "string"
    ) {
      return {
        roomId: parsed.roomId,
        joinCode: typeof parsed.joinCode === "string" ? parsed.joinCode : null,
        role: parsed.role,
        playerToken: parsed.playerToken,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearPlayerSession(suppliedStorage?: StorageLike): void {
  const storage = getDefaultStorage(suppliedStorage);
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage cleanup errors.
  }
}

export async function createMultiplayerRoom({
  roles,
  visibilityMode = "role_scoped",
  host,
  demandSequence,
  storage,
  baseUrl,
}: {
  roles: Record<CanonicalRole, ControllerType>;
  visibilityMode?: VisibilityMode;
  host: {
    role: MultiplayerRole;
    participant?: ParticipantContext;
    sessionId?: string;
    displayLabel?: string | null;
  };
  demandSequence?: number[];
  storage?: StorageLike;
  baseUrl?: string;
}): Promise<CreateRoomResponse> {
  const response = await fetch(apiUrl(baseUrl, "/api/rooms"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      roles,
      visibilityMode,
      host,
      ...(demandSequence ? { demandSequence } : {}),
    }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not create multiplayer room.");
  }

  if (body.playerToken && body.hostRole) {
    savePlayerSession(
      {
        roomId: body.game.id,
        joinCode: body.game.joinCode ?? null,
        role: body.hostRole,
        playerToken: body.playerToken,
      },
      storage,
    );
  }
  return body as CreateRoomResponse;
}

export async function fetchRoomSummary(
  roomIdOrCode: string,
  baseUrl?: string,
): Promise<PublicRoomSummary> {
  const response = await fetch(
    apiUrl(baseUrl, `/api/rooms/${encodeURIComponent(roomIdOrCode)}`),
    {
      method: "GET",
      signal: AbortSignal.timeout(5_000),
    },
  );
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not find multiplayer room.");
  }
  return body as PublicRoomSummary;
}

export async function hydrateMultiplayerSession(
  suppliedStorage?: StorageLike,
  baseUrl?: string,
): Promise<RoleProjectedView | null> {
  const session = loadPlayerSession(suppliedStorage);
  if (!session) return null;

  const response = await fetch(apiUrl(baseUrl, "/api/rooms/hydrate"), {
    method: "GET",
    headers: { "X-Player-Token": session.playerToken },
    signal: AbortSignal.timeout(5_000),
  });

  if (response.status === 401) {
    clearPlayerSession(suppliedStorage);
    return null;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "Could not hydrate multiplayer session.");
  }
  return (await response.json()) as RoleProjectedView;
}

export async function fetchRoleView({
  roomIdOrCode,
  playerToken,
  baseUrl,
}: {
  roomIdOrCode: string;
  playerToken: string;
  baseUrl?: string;
}): Promise<RoleProjectedView> {
  const response = await fetch(
    apiUrl(baseUrl, `/api/rooms/${encodeURIComponent(roomIdOrCode)}/view`),
    {
      method: "GET",
      headers: { "X-Player-Token": playerToken },
      signal: AbortSignal.timeout(5_000),
    },
  );
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not load role view.");
  }
  return body as RoleProjectedView;
}

export async function joinMultiplayerRoom({
  roomIdOrCode,
  role,
  participant,
  storage,
  baseUrl,
}: {
  roomIdOrCode: string;
  role: MultiplayerRole;
  participant: ParticipantContext;
  storage?: StorageLike;
  baseUrl?: string;
}): Promise<JoinRoomResponse> {
  const response = await fetch(
    apiUrl(baseUrl, `/api/rooms/${encodeURIComponent(roomIdOrCode)}/join`),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, participant }),
      signal: AbortSignal.timeout(5_000),
    },
  );
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not join multiplayer room.");
  }

  savePlayerSession(
    {
      roomId: body.game.id,
      joinCode: body.game.joinCode ?? null,
      role: body.participant.role,
      playerToken: body.playerToken,
    },
    storage,
  );
  return body as JoinRoomResponse;
}

export async function submitMultiplayerMove({
  roomIdOrCode,
  roundNumber,
  role,
  orderQuantity,
  playerToken,
  aiTrace,
  baseUrl,
}: {
  roomIdOrCode: string;
  roundNumber: number;
  role: MultiplayerRole;
  orderQuantity: number;
  playerToken: string;
  aiTrace?: Record<string, unknown> | null;
  baseUrl?: string;
}): Promise<SubmitMoveResponse> {
  const response = await fetch(
    apiUrl(baseUrl, `/api/rooms/${encodeURIComponent(roomIdOrCode)}/moves`),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": playerToken,
      },
      body: JSON.stringify({
        roundNumber,
        role,
        orderQuantity,
        ...(aiTrace ? { aiTrace } : {}),
      }),
      signal: AbortSignal.timeout(5_000),
    },
  );
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not submit multiplayer move.");
  }
  return body as SubmitMoveResponse;
}

export async function fetchAnalyticsBenchmarks(
  baseUrl?: string,
): Promise<AnalyticsBenchmarksResponse> {
  const response = await fetch(apiUrl(baseUrl, "/api/analytics/benchmarks"), {
    method: "GET",
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not load cohort benchmarks.");
  }
  return body as AnalyticsBenchmarksResponse;
}

export function subscribeToRoomEvents({
  roomIdOrCode,
  playerToken,
  onEvent,
  onError,
  baseUrl,
}: {
  roomIdOrCode: string;
  playerToken: string;
  onEvent: (event: RoomEvent) => void;
  onError?: (error: Event) => void;
  baseUrl?: string;
}): () => void {
  const url = apiUrl(
    baseUrl,
    `/api/rooms/${encodeURIComponent(roomIdOrCode)}/events?token=${encodeURIComponent(playerToken)}`,
  );
  const source = new EventSource(url);

  const eventTypes: RoomEventType[] = [
    "connected",
    "player_joined",
    "role_locked_move",
    "round_advanced",
  ];

  for (const type of eventTypes) {
    source.addEventListener(type, (message) => {
      try {
        const data = JSON.parse((message as MessageEvent<string>).data) as RoomEvent;
        onEvent({ ...data, type });
      } catch {
        // Ignore malformed SSE frames.
      }
    });
  }

  if (onError) {
    source.addEventListener("error", onError);
  }

  return () => {
    source.close();
  };
}

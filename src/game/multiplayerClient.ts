import type { ParticipantContext } from "../agent/participantContext";

const STORAGE_KEY = "beer-game-ai.multiplayer-session.v1";

export type MultiplayerRole = "retailer" | "wholesaler" | "distributor" | "factory" | "manufacturer";

export type StoredPlayerSession = {
  roomId: string;
  joinCode: string | null;
  role: string;
  playerToken: string;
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

export async function hydrateMultiplayerSession(suppliedStorage?: StorageLike): Promise<unknown | null> {
  const session = loadPlayerSession(suppliedStorage);
  if (!session) return null;

  const response = await fetch("/api/rooms/hydrate", {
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
  return response.json();
}

export async function fetchRoleView({
  roomIdOrCode,
  playerToken,
}: {
  roomIdOrCode: string;
  playerToken: string;
}): Promise<unknown> {
  const response = await fetch(`/api/rooms/${encodeURIComponent(roomIdOrCode)}/view`, {
    method: "GET",
    headers: { "X-Player-Token": playerToken },
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not load role view.");
  }
  return body;
}

export async function joinMultiplayerRoom({
  roomIdOrCode,
  role,
  participant,
  storage,
}: {
  roomIdOrCode: string;
  role: MultiplayerRole;
  participant: ParticipantContext;
  storage?: StorageLike;
}): Promise<{
  game: { id: string; joinCode: string | null };
  participant: { role: string };
  playerToken: string;
}> {
  const response = await fetch(`/api/rooms/${encodeURIComponent(roomIdOrCode)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role, participant }),
    signal: AbortSignal.timeout(5_000),
  });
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
  return body;
}

export async function submitMultiplayerMove({
  roomIdOrCode,
  roundNumber,
  role,
  orderQuantity,
  playerToken,
  aiTrace,
}: {
  roomIdOrCode: string;
  roundNumber: number;
  role: MultiplayerRole;
  orderQuantity: number;
  playerToken: string;
  aiTrace?: Record<string, unknown> | null;
}): Promise<unknown> {
  const response = await fetch(`/api/rooms/${encodeURIComponent(roomIdOrCode)}/moves`, {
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
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Could not submit multiplayer move.");
  }
  return body;
}

export function subscribeToRoomEvents({
  roomIdOrCode,
  playerToken,
  onEvent,
  onError,
}: {
  roomIdOrCode: string;
  playerToken: string;
  onEvent: (event: RoomEvent) => void;
  onError?: (error: Event) => void;
}): () => void {
  const url = `/api/rooms/${encodeURIComponent(roomIdOrCode)}/events?token=${encodeURIComponent(playerToken)}`;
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

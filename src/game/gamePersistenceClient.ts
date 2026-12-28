import type { ParticipantContext } from "../agent/participantContext";

export class GamePersistenceError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "GamePersistenceError";
    this.status = status;
    this.code = code;
  }
}

export type PersistedGameRecord = {
  id: string;
  mode: "single_player" | "multiplayer";
  status: "in_progress" | "completed" | "abandoned";
  currentRound: number;
  totalRounds: number;
  demandSequence: number[];
};

export type PersistedTurnResult = {
  game: PersistedGameRecord;
};

export async function createPersistedGame({
  demandSequence,
  participant,
}: {
  demandSequence: readonly number[];
  participant?: ParticipantContext;
}): Promise<{ game: PersistedGameRecord }> {
  const response = await fetch("/api/games", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      demandSequence: [...demandSequence],
      ...(participant ? { participant } : {}),
    }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new GamePersistenceError(
      body.error || "Could not create persisted game.",
      response.status,
      body.code || "PERSISTENCE_FAILED",
    );
  }
  return body;
}

export async function submitPersistedTurn({
  gameId,
  roundNumber,
  orderQuantity,
  aiTrace,
}: {
  gameId: string;
  roundNumber: number;
  orderQuantity: number;
  aiTrace?: Record<string, unknown> | null;
}): Promise<PersistedTurnResult> {
  const response = await fetch(`/api/games/${encodeURIComponent(gameId)}/turns`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      roundNumber,
      orderQuantity,
      ...(aiTrace ? { aiTrace } : {}),
    }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new GamePersistenceError(
      body.error || "Could not persist game turn.",
      response.status,
      body.code || "PERSISTENCE_FAILED",
    );
  }
  return body;
}

export async function fetchPersistedGame(gameId: string): Promise<unknown> {
  const response = await fetch(`/api/games/${encodeURIComponent(gameId)}`, {
    method: "GET",
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  if (!response.ok) {
    throw new GamePersistenceError(
      body.error || "Could not load persisted game.",
      response.status,
      body.code || "PERSISTENCE_FAILED",
    );
  }
  return body;
}

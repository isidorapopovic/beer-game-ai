import { decideAiRoleOrder } from '../../src/game/aiRolePolicy.ts';
import {
  DuplicateMoveError,
  GameNotFoundError,
  InvalidTurnError,
} from '../db/gameRepository.mjs';

async function defaultDecideAiOrder({ game, participant, roleState, observedDemand }) {
  const decision = decideAiRoleOrder({
    role: participant.role,
    roleState,
    observedDemand,
    rules: game.rules,
  });
  return {
    orderQuantity: decision.orderQuantity,
    aiTrace: decision.trace,
  };
}

export function createAiTurnScheduler({
  repository,
  decideAiOrder = defaultDecideAiOrder,
  onMoveSubmitted,
  onError,
} = {}) {
  if (!repository) {
    throw new Error('AI turn scheduler requires a repository.');
  }

  const inFlight = new Map();
  const pendingImmediates = new Set();
  let stopped = false;

  function isBenignError(error) {
    if (
      error instanceof DuplicateMoveError ||
      error instanceof InvalidTurnError ||
      error instanceof GameNotFoundError
    ) {
      return true;
    }
    return stopped;
  }

  function launchRoleTask({ game, participant, roleState, observedDemand, roundNumber }) {
    const key = `${game.id}:${roundNumber}:${participant.role}`;
    if (stopped || inFlight.has(key)) {
      return;
    }

    const task = (async () => {
      try {
        const decision = await decideAiOrder({
          game,
          participant,
          roleState,
          observedDemand,
          roundNumber,
        });
        if (stopped) return;

        const result = repository.submitRoleMove({
          gameIdOrCode: game.id,
          roundNumber,
          role: participant.role,
          orderQuantity: decision.orderQuantity,
          actorType: 'ai',
          aiTrace: decision.aiTrace ?? null,
        });

        try {
          onMoveSubmitted?.(result);
        } catch (callbackError) {
          onError?.(callbackError, { gameId: game.id, roundNumber, role: participant.role });
        }

        if (result.roundResolved && result.game.status === 'in_progress' && !stopped) {
          scheduleRound(game.id, result.game.currentRound);
        }
      } catch (error) {
        if (!isBenignError(error)) {
          onError?.(error, { gameId: game.id, roundNumber, role: participant.role });
        }
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, task);
  }

  function scheduleRound(gameId, roundNumber) {
    if (stopped) return;

    const handle = setImmediate(() => {
      pendingImmediates.delete(handle);
      if (stopped) return;

      try {
        const pending = repository.getPendingAiRolesForRound(gameId, roundNumber);
        for (const entry of pending.pendingAiRoles) {
          launchRoleTask({
            game: pending.game,
            participant: entry.participant,
            roleState: entry.roleState,
            observedDemand: entry.observedDemand,
            roundNumber,
          });
        }
      } catch (error) {
        if (!isBenignError(error)) {
          onError?.(error, { gameId, roundNumber });
        }
      }
    });

    pendingImmediates.add(handle);
  }

  async function whenIdle() {
    while (pendingImmediates.size > 0 || inFlight.size > 0) {
      if (pendingImmediates.size > 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
    }
  }

  function stop() {
    stopped = true;
    for (const handle of pendingImmediates) {
      clearImmediate(handle);
    }
    pendingImmediates.clear();
  }

  return {
    scheduleRound,
    whenIdle,
    stop,
  };
}

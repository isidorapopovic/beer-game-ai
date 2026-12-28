const ALLOWED_EVENT_TYPES = new Set([
  'player_joined',
  'role_locked_move',
  'round_advanced',
]);

function sanitizeEventPayload(eventType, payload, timestamp) {
  switch (eventType) {
    case 'player_joined':
      return {
        type: 'player_joined',
        gameId: payload.gameId,
        joinCode: payload.joinCode ?? null,
        role: payload.role,
        displayLabel: payload.displayLabel ?? null,
        timestamp,
      };
    case 'role_locked_move':
      return {
        type: 'role_locked_move',
        gameId: payload.gameId,
        joinCode: payload.joinCode ?? null,
        roundNumber: payload.roundNumber,
        role: payload.role,
        submittedCount: payload.submittedCount,
        requiredCount: payload.requiredCount,
        submittedRoles: [...payload.submittedRoles],
        pendingRoles: [...payload.pendingRoles],
        timestamp,
      };
    case 'round_advanced':
      return {
        type: 'round_advanced',
        gameId: payload.gameId,
        joinCode: payload.joinCode ?? null,
        completedRound: payload.completedRound,
        currentRound: payload.currentRound,
        status: payload.status,
        timestamp,
      };
    default:
      throw new Error(`Unsupported room event type "${eventType}".`);
  }
}

export function broadcastMoveEvents(roomBroker, result) {
  if (!roomBroker || !result?.game || !result?.move || !result?.barrier) {
    return;
  }

  roomBroker.broadcast(result.game.id, 'role_locked_move', {
    gameId: result.game.id,
    joinCode: result.game.joinCode,
    roundNumber: result.barrier.roundNumber,
    role: result.move.role,
    submittedCount: result.barrier.submittedCount,
    requiredCount: result.barrier.requiredCount,
    submittedRoles: result.barrier.submittedRoles,
    pendingRoles: result.barrier.pendingRoles,
  });

  if (result.roundResolved) {
    roomBroker.broadcast(result.game.id, 'round_advanced', {
      gameId: result.game.id,
      joinCode: result.game.joinCode,
      completedRound: result.barrier.roundNumber,
      currentRound: result.game.currentRound,
      status: result.game.status,
    });
  }
}

export function createRoomEventBroker({
  heartbeatMs = 15_000,
  now = () => new Date().toISOString(),
} = {}) {
  const subscribersByGame = new Map();
  let nextEventId = 1;

  function removeSubscriber(gameId, entry) {
    clearInterval(entry.heartbeat);
    const set = subscribersByGame.get(gameId);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) {
      subscribersByGame.delete(gameId);
    }
  }

  function writeFrame(res, { id, event, data }) {
    if (res.destroyed || res.writableEnded) {
      return false;
    }
    const idLine = id !== undefined ? `id: ${id}\n` : '';
    res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  }

  function subscribe({ gameId, req, res, initialPayload }) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    if (!subscribersByGame.has(gameId)) {
      subscribersByGame.set(gameId, new Set());
    }

    const entry = {
      res,
      heartbeat: null,
      cleanup: null,
    };

    const cleanup = () => {
      removeSubscriber(gameId, entry);
      req.removeListener?.('close', cleanup);
      res.removeListener?.('close', cleanup);
    };
    entry.cleanup = cleanup;

    entry.heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, heartbeatMs);
    entry.heartbeat.unref?.();

    subscribersByGame.get(gameId).add(entry);
    req.on?.('close', cleanup);
    res.on?.('close', cleanup);

    writeFrame(res, {
      id: nextEventId++,
      event: 'connected',
      data: initialPayload,
    });

    return cleanup;
  }

  function broadcast(gameId, eventType, payload) {
    if (!ALLOWED_EVENT_TYPES.has(eventType)) {
      throw new Error(`Unsupported room event type "${eventType}".`);
    }
    const set = subscribersByGame.get(gameId);
    if (!set || set.size === 0) {
      return 0;
    }

    const eventId = nextEventId++;
    const safeData = sanitizeEventPayload(eventType, payload, now());
    let delivered = 0;

    for (const entry of [...set]) {
      try {
        const ok = writeFrame(entry.res, {
          id: eventId,
          event: eventType,
          data: safeData,
        });
        if (ok) {
          delivered += 1;
        } else {
          entry.cleanup?.();
        }
      } catch {
        entry.cleanup?.();
      }
    }

    return delivered;
  }

  function subscriberCount(gameId) {
    return subscribersByGame.get(gameId)?.size ?? 0;
  }

  function closeAll() {
    for (const [gameId, set] of [...subscribersByGame.entries()]) {
      for (const entry of [...set]) {
        removeSubscriber(gameId, entry);
        try {
          if (!entry.res.destroyed && !entry.res.writableEnded) {
            entry.res.end();
          }
        } catch {
          // Ignore stream teardown errors during shutdown.
        }
      }
    }
    subscribersByGame.clear();
  }

  return {
    subscribe,
    broadcast,
    subscriberCount,
    closeAll,
  };
}

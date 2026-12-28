import { HTTP_BODY_BYTES } from './aiPolicy.mjs';
import { validateParticipant } from '../src/agent/participantContext.ts';
import {
  DuplicateMoveError,
  GameNotFoundError,
  InvalidTurnError,
  RoleConflictError,
  RoleForbiddenError,
} from './db/gameRepository.mjs';

const GAME_ID_PATTERN = /^game_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOIN_CODE_PATTERN = /^[A-Z2-9]{6}$/i;
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertGameIdOrJoinCode(value) {
  if (!GAME_ID_PATTERN.test(value) && !JOIN_CODE_PATTERN.test(value)) {
    throw new InvalidTurnError('Invalid room ID or join code.');
  }
  return value;
}

async function readJsonBody(req) {
  if (!JSON_CONTENT_TYPE.test(req.headers['content-type'] ?? '')) {
    const error = new Error('JSON required.');
    error.status = 415;
    error.code = 'JSON_REQUIRED';
    throw error;
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > HTTP_BODY_BYTES) {
      const error = new Error('Request exceeds the 20,000-byte limit.');
      error.status = 413;
      error.code = 'BODY_LIMIT';
      throw error;
    }
    chunks.push(chunk);
  }

  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function sendError(send, error) {
  if (
    error instanceof GameNotFoundError ||
    error instanceof DuplicateMoveError ||
    error instanceof InvalidTurnError ||
    error instanceof RoleConflictError ||
    error instanceof RoleForbiddenError
  ) {
    send(error.status, { error: error.message, code: error.code });
    return;
  }

  if (error?.status === 415 || error?.status === 413) {
    send(error.status, { error: error.message, code: error.code });
    return;
  }

  send(400, { error: error instanceof Error ? error.message : 'Invalid game request.', code: 'INVALID_INPUT' });
}

export async function handleGameRoute({ req, send, getRepository, getAiScheduler }) {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  const isGamesRoute = pathname === '/api/games' || pathname.startsWith('/api/games/');
  const isRoomsRoute = pathname === '/api/rooms' || pathname.startsWith('/api/rooms/');
  if (!isGamesRoute && !isRoomsRoute) {
    return false;
  }

  try {
    // Legacy single-player routes.
    if (pathname === '/api/games' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!isPlainObject(body)) {
        throw new InvalidTurnError('Request body must be a JSON object.');
      }

      const participant = body.participant !== undefined ? validateParticipant(body.participant) : null;
      const created = getRepository().createSinglePlayerGame({
        demandSequence: body.demandSequence,
        rules: body.rules,
        sessionId: participant?.sessionId ?? null,
        displayLabel: participant?.label ?? null,
      });
      send(201, created);
      return true;
    }

    const gameMatch = /^\/api\/games\/([^/]+)$/.exec(pathname);
    if (gameMatch && req.method === 'GET') {
      const gameId = decodeURIComponent(gameMatch[1]);
      if (!GAME_ID_PATTERN.test(gameId)) {
        throw new InvalidTurnError('Invalid game ID.');
      }
      send(200, getRepository().getGameSnapshot(gameId));
      return true;
    }

    const turnsMatch = /^\/api\/games\/([^/]+)\/turns$/.exec(pathname);
    if (turnsMatch && req.method === 'POST') {
      const gameId = decodeURIComponent(turnsMatch[1]);
      if (!GAME_ID_PATTERN.test(gameId)) {
        throw new InvalidTurnError('Invalid game ID.');
      }

      const body = await readJsonBody(req);
      if (!isPlainObject(body)) {
        throw new InvalidTurnError('Request body must be a JSON object.');
      }
      if (body.aiTrace !== undefined && body.aiTrace !== null && !isPlainObject(body.aiTrace)) {
        throw new InvalidTurnError('aiTrace must be an object or null.');
      }

      const result = getRepository().submitSinglePlayerTurn({
        gameId,
        roundNumber: body.roundNumber,
        retailerOrder: body.orderQuantity,
        retailerAiTrace: body.aiTrace ?? null,
      });
      send(201, result);
      return true;
    }

    // Multiplayer room routes with transactional lockstep barrier & async AI scheduling.
    if (pathname === '/api/rooms' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!isPlainObject(body)) {
        throw new InvalidTurnError('Request body must be a JSON object.');
      }

      let host = null;
      if (body.host !== undefined && body.host !== null) {
        if (!isPlainObject(body.host)) {
          throw new InvalidTurnError('host must be an object.');
        }
        const participant = body.host.participant !== undefined ? validateParticipant(body.host.participant) : null;
        host = {
          role: body.host.role,
          sessionId: participant?.sessionId ?? body.host.sessionId ?? null,
          displayLabel: participant?.label ?? body.host.displayLabel ?? null,
        };
      }

      const created = getRepository().createMultiplayerRoom({
        roles: body.roles,
        demandSequence: body.demandSequence,
        rules: body.rules,
        host,
      });

      // Fire-and-forget so LLM/AI latency never blocks room creation HTTP response.
      getAiScheduler?.().scheduleRound(created.game.id, 1);

      send(201, created);
      return true;
    }

    const roomMatch = /^\/api\/rooms\/([^/]+)$/.exec(pathname);
    if (roomMatch && req.method === 'GET') {
      const idOrCode = assertGameIdOrJoinCode(decodeURIComponent(roomMatch[1]));
      send(200, getRepository().getRoomSnapshot(idOrCode));
      return true;
    }

    const joinMatch = /^\/api\/rooms\/([^/]+)\/join$/.exec(pathname);
    if (joinMatch && req.method === 'POST') {
      const idOrCode = assertGameIdOrJoinCode(decodeURIComponent(joinMatch[1]));
      const body = await readJsonBody(req);
      if (!isPlainObject(body)) {
        throw new InvalidTurnError('Request body must be a JSON object.');
      }
      const participant = body.participant !== undefined ? validateParticipant(body.participant) : null;
      const sessionId = participant?.sessionId ?? body.sessionId;
      const displayLabel = participant?.label ?? body.displayLabel ?? null;

      const joined = getRepository().joinRoom({
        gameIdOrCode: idOrCode,
        role: body.role,
        sessionId,
        displayLabel,
      });
      send(200, joined);
      return true;
    }

    const movesMatch = /^\/api\/rooms\/([^/]+)\/moves$/.exec(pathname);
    if (movesMatch && req.method === 'POST') {
      const idOrCode = assertGameIdOrJoinCode(decodeURIComponent(movesMatch[1]));
      const body = await readJsonBody(req);
      if (!isPlainObject(body)) {
        throw new InvalidTurnError('Request body must be a JSON object.');
      }
      if (body.aiTrace !== undefined && body.aiTrace !== null && !isPlainObject(body.aiTrace)) {
        throw new InvalidTurnError('aiTrace must be an object or null.');
      }

      const result = getRepository().submitRoleMove({
        gameIdOrCode: idOrCode,
        roundNumber: body.roundNumber,
        role: body.role,
        orderQuantity: body.orderQuantity,
        actorType: 'human',
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
        aiTrace: body.aiTrace ?? null,
      });

      // Trigger AI roles asynchronously (non-blocking) for the active round.
      if (result.game.status === 'in_progress') {
        getAiScheduler?.().scheduleRound(result.game.id, result.game.currentRound);
      }

      send(201, result);
      return true;
    }

    send(404, { error: 'Not found.', code: 'NOT_FOUND' });
    return true;
  } catch (error) {
    sendError(send, error);
    return true;
  }
}

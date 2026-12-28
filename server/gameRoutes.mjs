import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HTTP_BODY_BYTES } from './aiPolicy.mjs';
import { validateParticipant } from '../src/agent/participantContext.ts';
import {
  DuplicateMoveError,
  GameNotFoundError,
  InvalidTurnError,
  RoleConflictError,
  RoleForbiddenError,
  UnauthorizedTokenError,
  normalizeRole,
} from './db/gameRepository.mjs';
import { broadcastMoveEvents } from './multiplayer/roomEventBroker.mjs';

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

function extractPlayerToken(req, parsedUrl, { allowQuery = false } = {}) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  const headerToken = req.headers['x-player-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  if (allowQuery && parsedUrl) {
    const queryToken = parsedUrl.searchParams.get('token');
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
  }
  return null;
}

function stripSecretGameFields(game) {
  if (!game) return game;
  if (game.status === 'completed' || game.visibilityMode === 'full_visibility') {
    return game;
  }
  const { demandSequence: _hidden, ...safeGame } = game;
  return safeGame;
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
    error instanceof RoleForbiddenError ||
    error instanceof UnauthorizedTokenError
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

export async function handleGameRoute({
  req,
  res,
  send,
  getRepository,
  getAiScheduler,
  roomBroker,
  benchmarksPath = '.local/lakehouse/serving/cohort_benchmarks.json',
}) {
  const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
  const pathname = parsedUrl.pathname;
  const isGamesRoute = pathname === '/api/games' || pathname.startsWith('/api/games/');
  const isRoomsRoute = pathname === '/api/rooms' || pathname.startsWith('/api/rooms/');
  const isAnalyticsRoute = pathname === '/api/analytics/benchmarks';
  if (!isGamesRoute && !isRoomsRoute && !isAnalyticsRoute) {
    return false;
  }

  try {
    // Read-only Gold serving endpoint (never spins up Spark on HTTP GET).
    if (isAnalyticsRoute) {
      if (req.method !== 'GET') {
        send(405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        return true;
      }
      const target = resolve(benchmarksPath);
      if (!existsSync(target)) {
        send(200, {
          available: false,
          reason: 'Benchmarks have not been generated yet. Run npm run analytics:run after completing at least one game.',
        });
        return true;
      }
      try {
        const parsed = JSON.parse(readFileSync(target, 'utf8'));
        if (!isPlainObject(parsed)) {
          throw new Error('Invalid benchmarks payload.');
        }
        send(200, { available: true, ...parsed });
      } catch {
        send(200, {
          available: false,
          reason: 'Benchmarks snapshot could not be read.',
        });
      }
      return true;
    }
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

    // Reconnect hydration via player token (must be matched before /api/rooms/:idOrCode).
    if (pathname === '/api/rooms/hydrate' && req.method === 'GET') {
      const token = extractPlayerToken(req, parsedUrl, { allowQuery: false });
      const hydrated = getRepository().hydrateByPlayerToken(token);
      send(200, hydrated);
      return true;
    }

    // Multiplayer room routes with transactional lockstep barrier, role-scoped projection, and SSE.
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
        visibilityMode: body.visibilityMode,
      });

      // Fire-and-forget so LLM/AI latency never blocks room creation HTTP response.
      getAiScheduler?.().scheduleRound(created.game.id, 1);

      const safeGame = stripSecretGameFields(created.game);
      send(201, {
        ...created,
        game: safeGame,
        ...(created.game.visibilityMode === 'role_scoped' ? { currentRoundState: undefined } : {}),
      });
      return true;
    }

    const viewMatch = /^\/api\/rooms\/([^/]+)\/view$/.exec(pathname);
    if (viewMatch && req.method === 'GET') {
      const idOrCode = assertGameIdOrJoinCode(decodeURIComponent(viewMatch[1]));
      const token = extractPlayerToken(req, parsedUrl, { allowQuery: true });
      const repo = getRepository();
      const auth = repo.authenticatePlayerToken(token, idOrCode);
      send(200, repo.projectRoomForViewer(auth.game.id, auth.participant.role));
      return true;
    }

    const eventsMatch = /^\/api\/rooms\/([^/]+)\/events$/.exec(pathname);
    if (eventsMatch && req.method === 'GET') {
      const idOrCode = assertGameIdOrJoinCode(decodeURIComponent(eventsMatch[1]));
      const token = extractPlayerToken(req, parsedUrl, { allowQuery: true });
      const repo = getRepository();
      const auth = repo.authenticatePlayerToken(token, idOrCode);
      const summary = repo.getPublicRoomSummary(auth.game.id);
      roomBroker.subscribe({
        gameId: auth.game.id,
        req,
        res,
        initialPayload: {
          type: 'connected',
          gameId: auth.game.id,
          joinCode: auth.game.joinCode,
          role: auth.participant.role,
          currentRound: auth.game.currentRound,
          status: auth.game.status,
          barrier: summary.barrier,
        },
      });
      return true;
    }

    const roomMatch = /^\/api\/rooms\/([^/]+)$/.exec(pathname);
    if (roomMatch && req.method === 'GET') {
      const idOrCode = assertGameIdOrJoinCode(decodeURIComponent(roomMatch[1]));
      const token = extractPlayerToken(req, parsedUrl, { allowQuery: false });
      const repo = getRepository();
      if (token) {
        const auth = repo.authenticatePlayerToken(token, idOrCode);
        send(200, repo.projectRoomForViewer(auth.game.id, auth.participant.role));
      } else {
        send(200, repo.getPublicRoomSummary(idOrCode));
      }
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

      roomBroker?.broadcast(joined.game.id, 'player_joined', {
        gameId: joined.game.id,
        joinCode: joined.game.joinCode,
        role: joined.participant.role,
        displayLabel: joined.participant.displayLabel,
      });

      send(200, {
        ...joined,
        game: stripSecretGameFields(joined.game),
      });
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

      const repo = getRepository();
      const token = extractPlayerToken(req, parsedUrl, { allowQuery: false });
      let sessionId = typeof body.sessionId === 'string' ? body.sessionId : null;
      if (token) {
        const auth = repo.authenticatePlayerToken(token, idOrCode);
        const requestedRole = normalizeRole(body.role);
        if (requestedRole !== auth.participant.role) {
          throw new RoleForbiddenError('Player token does not match the requested role.');
        }
        sessionId = auth.participant.sessionId ?? sessionId;
      }

      const result = repo.submitRoleMove({
        gameIdOrCode: idOrCode,
        roundNumber: body.roundNumber,
        role: body.role,
        orderQuantity: body.orderQuantity,
        actorType: 'human',
        sessionId,
        aiTrace: body.aiTrace ?? null,
      });

      broadcastMoveEvents(roomBroker, result);

      // Trigger AI roles asynchronously (non-blocking) for the active round.
      if (result.game.status === 'in_progress') {
        getAiScheduler?.().scheduleRound(result.game.id, result.game.currentRound);
      }

      const fullVisibility =
        result.game.status === 'completed' || result.game.visibilityMode === 'full_visibility';
      if (fullVisibility) {
        send(201, result);
      } else {
        send(201, {
          game: stripSecretGameFields(result.game),
          move: result.move,
          roundResolved: result.roundResolved,
          barrier: result.barrier,
          view: repo.projectRoomForViewer(result.game.id, result.move.role),
        });
      }
      return true;
    }

    send(404, { error: 'Not found.', code: 'NOT_FOUND' });
    return true;
  } catch (error) {
    sendError(send, error);
    return true;
  }
}

import { HTTP_BODY_BYTES } from './aiPolicy.mjs';
import { validateParticipant } from '../src/agent/participantContext.ts';
import {
  DuplicateMoveError,
  GameNotFoundError,
  InvalidTurnError,
} from './db/gameRepository.mjs';

const GAME_ID_PATTERN = /^game_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    error instanceof InvalidTurnError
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

export async function handleGameRoute({ req, send, getRepository }) {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (pathname !== '/api/games' && !pathname.startsWith('/api/games/')) {
    return false;
  }

  try {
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

    send(404, { error: 'Not found.', code: 'NOT_FOUND' });
    return true;
  } catch (error) {
    sendError(send, error);
    return true;
  }
}

import { randomBytes, randomUUID } from 'node:crypto';
import { CUSTOMER_DEMAND } from '../../src/game/gameConfig.ts';
import {
  DEFAULT_SIMULATION_RULES,
  SUPPLY_CHAIN_ROLES,
  createInitialRoundState,
  stepBeerGameRound,
  validateSimulationRules,
} from '../../src/game/simulationStep.ts';
import { decideAiRoleOrder } from '../../src/game/aiRolePolicy.ts';
import { runMigrations } from './migrator.mjs';
import { isUniqueConstraintError } from './sqliteAdapter.mjs';

export const ROLE_ALIASES = Object.freeze({
  manufacturer: 'factory',
});

const AI_ROLE_LABELS = {
  retailer: 'AI Retailer',
  wholesaler: 'AI Wholesaler',
  distributor: 'AI Distributor',
  factory: 'AI Manufacturer',
};

const JOIN_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PLAYER_TOKEN_PATTERN = /^ptok_[A-Za-z0-9_-]{43}$/;
const ROLE_ORDER = new Map(SUPPLY_CHAIN_ROLES.map((role, index) => [role, index]));
const GAME_ID_PREFIX_PATTERN = /^game_/i;

export class GameNotFoundError extends Error {
  constructor(message = 'Game not found.') {
    super(message);
    this.name = 'GameNotFoundError';
    this.status = 404;
    this.code = 'GAME_NOT_FOUND';
  }
}

export class DuplicateMoveError extends Error {
  constructor(message = 'A move for this game, round, and role already exists.') {
    super(message);
    this.name = 'DuplicateMoveError';
    this.status = 409;
    this.code = 'DUPLICATE_MOVE';
  }
}

export class InvalidTurnError extends Error {
  constructor(message = 'Invalid turn submission.') {
    super(message);
    this.name = 'InvalidTurnError';
    this.status = 400;
    this.code = 'INVALID_TURN';
  }
}

export class RoleConflictError extends Error {
  constructor(message = 'Role is already claimed by another player.') {
    super(message);
    this.name = 'RoleConflictError';
    this.status = 409;
    this.code = 'ROLE_TAKEN';
  }
}

export class RoleForbiddenError extends Error {
  constructor(message = 'Action is not allowed for this role.') {
    super(message);
    this.name = 'RoleForbiddenError';
    this.status = 403;
    this.code = 'ROLE_FORBIDDEN';
  }
}

export class UnauthorizedTokenError extends Error {
  constructor(message = 'Valid player token required.') {
    super(message);
    this.name = 'UnauthorizedTokenError';
    this.status = 401;
    this.code = 'UNAUTHORIZED';
  }
}

function generatePlayerToken() {
  return `ptok_${randomBytes(32).toString('base64url')}`;
}

function sanitizeParticipant(participant) {
  return {
    id: participant.id,
    gameId: participant.gameId,
    role: participant.role,
    controllerType: participant.controllerType,
    displayLabel: participant.displayLabel ?? null,
    policyName: participant.policyName ?? null,
    claimed: Boolean(participant.sessionId || participant.playerToken),
    createdAt: participant.createdAt,
  };
}

function validateVisibilityMode(input) {
  const mode = input ?? 'role_scoped';
  if (mode !== 'role_scoped' && mode !== 'full_visibility') {
    throw new InvalidTurnError('visibilityMode must be "role_scoped" or "full_visibility".');
  }
  return mode;
}

export function normalizeRole(role) {
  if (typeof role !== 'string') {
    throw new InvalidTurnError('Role must be a string.');
  }
  const lowered = role.trim().toLowerCase();
  const canonical = Object.hasOwn(ROLE_ALIASES, lowered) ? ROLE_ALIASES[lowered] : lowered;
  if (!SUPPLY_CHAIN_ROLES.includes(canonical)) {
    throw new InvalidTurnError(`Unknown supply-chain role "${role}".`);
  }
  return canonical;
}

function generateJoinCode() {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += JOIN_CODE_ALPHABET[bytes[i] & 31];
  }
  return code;
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function validateDemandSequence(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 52) {
    throw new InvalidTurnError('Demand sequence must contain between 1 and 52 rounds.');
  }
  return input.map((value) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value) || value < 0 || value > 100) {
      throw new InvalidTurnError('Demand sequence values must be integers between 0 and 100.');
    }
    return value;
  });
}

function validateRoleAssignments(input) {
  const assignments = {
    retailer: 'human',
    wholesaler: 'human',
    distributor: 'human',
    factory: 'human',
  };

  if (input === undefined || input === null) {
    return assignments;
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidTurnError('Role assignments must be an object.');
  }

  let factoryExplicit;
  let manufacturerExplicit;
  for (const [rawRole, rawController] of Object.entries(input)) {
    const canonical = normalizeRole(rawRole);
    if (rawController !== 'human' && rawController !== 'ai') {
      throw new InvalidTurnError(`Controller for role "${rawRole}" must be "human" or "ai".`);
    }
    if (rawRole.trim().toLowerCase() === 'factory') factoryExplicit = rawController;
    if (rawRole.trim().toLowerCase() === 'manufacturer') manufacturerExplicit = rawController;
    assignments[canonical] = rawController;
  }

  if (factoryExplicit !== undefined && manufacturerExplicit !== undefined && factoryExplicit !== manufacturerExplicit) {
    throw new InvalidTurnError('Conflicting controller assignments for "factory" and "manufacturer".');
  }

  return assignments;
}

function mapGameRow(row) {
  return {
    id: row.id,
    joinCode: row.join_code ?? null,
    mode: row.mode,
    status: row.status,
    visibilityMode: row.visibility_mode ?? 'role_scoped',
    currentRound: Number(row.current_round),
    totalRounds: Number(row.total_rounds),
    rules: parseJson(row.rules_json),
    demandSequence: parseJson(row.demand_sequence_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapParticipantRow(row) {
  return {
    id: row.id,
    gameId: row.game_id,
    role: row.role,
    controllerType: row.controller_type,
    sessionId: row.session_id ?? null,
    playerToken: row.player_token ?? null,
    displayLabel: row.display_label ?? null,
    policyName: row.policy_name ?? null,
    createdAt: row.created_at,
  };
}

function mapMoveRow(row) {
  return {
    id: row.id,
    gameId: row.game_id,
    participantId: row.participant_id,
    roundNumber: Number(row.round_number),
    role: row.role,
    actorType: row.actor_type,
    orderQuantity: Number(row.order_quantity),
    aiTrace: parseJson(row.ai_trace_json),
    createdAt: row.created_at,
  };
}

function mapRoundStateRow(row) {
  return {
    id: row.id,
    gameId: row.game_id,
    roundNumber: Number(row.round_number),
    role: row.role,
    customerDemand: Number(row.customer_demand),
    openingInventory: Number(row.opening_inventory),
    openingBackorders: Number(row.opening_backorders),
    incomingShipment: Number(row.incoming_shipment),
    incomingDemand: Number(row.incoming_demand),
    orderPlaced: Number(row.order_placed),
    unitsShipped: Number(row.units_shipped),
    newlyBackorderedUnits: Number(row.newly_backordered_units),
    endingInventory: Number(row.ending_inventory),
    endingBackorders: Number(row.ending_backorders),
    holdingCost: Number(row.holding_cost),
    backorderCost: Number(row.backorder_cost),
    totalCost: Number(row.total_cost),
    incomingShipments: parseJson(row.incoming_shipments_json),
    incomingOrders: parseJson(row.incoming_orders_json),
    resolvedAt: row.resolved_at,
  };
}

function reconstructRoundState(game, previousRoundRows) {
  if (!previousRoundRows || previousRoundRows.length === 0) {
    return createInitialRoundState({ rules: game.rules });
  }

  const byRole = Object.fromEntries(previousRoundRows.map((row) => [row.role, row]));
  const roles = {};
  for (const role of SUPPLY_CHAIN_ROLES) {
    const entry = byRole[role];
    if (!entry) {
      throw new Error(`Missing persisted round_states row for role "${role}".`);
    }
    roles[role] = {
      inventory: entry.endingInventory,
      backorders: entry.endingBackorders,
      incomingShipments: entry.incomingShipments,
      incomingOrders: entry.incomingOrders,
    };
  }

  return {
    round: previousRoundRows[0].roundNumber + 1,
    roles,
  };
}

function sortByRole(rows) {
  return rows.slice().sort((first, second) => (ROLE_ORDER.get(first.role) ?? 0) - (ROLE_ORDER.get(second.role) ?? 0));
}

export function createGameRepository(db, { now = () => new Date().toISOString(), onGameCompleted } = {}) {
  runMigrations(db);
  const forUpdateClause = db.forUpdateClause ?? '';

  function resolveGameId(tx, gameIdOrCode) {
    if (typeof gameIdOrCode !== 'string' || !gameIdOrCode.trim()) {
      throw new GameNotFoundError('Game identifier is required.');
    }
    const trimmed = gameIdOrCode.trim();
    const row = GAME_ID_PREFIX_PATTERN.test(trimmed)
      ? tx.get('SELECT id FROM games WHERE id = $1', [trimmed])
      : tx.get('SELECT id FROM games WHERE join_code = $1', [trimmed.toUpperCase()]);
    if (!row) {
      throw new GameNotFoundError(`Game "${trimmed}" was not found.`);
    }
    return row.id;
  }

  function loadGame(tx, gameId) {
    const row = tx.get('SELECT * FROM games WHERE id = $1', [gameId]);
    if (!row) throw new GameNotFoundError(`Game "${gameId}" was not found.`);
    return mapGameRow(row);
  }

  function loadGameForUpdate(tx, gameId) {
    const row = tx.get(`SELECT * FROM games WHERE id = $1${forUpdateClause}`, [gameId]);
    if (!row) throw new GameNotFoundError(`Game "${gameId}" was not found.`);
    return mapGameRow(row);
  }

  function loadParticipants(tx, gameId) {
    return sortByRole(
      tx.all('SELECT * FROM game_participants WHERE game_id = $1', [gameId]).map(mapParticipantRow),
    );
  }

  function buildBarrierSummary(tx, gameId, roundNumber) {
    const moves = tx
      .all('SELECT * FROM moves WHERE game_id = $1 AND round_number = $2', [gameId, roundNumber])
      .map(mapMoveRow);
    const submittedSet = new Set(moves.map((move) => move.role));
    const submittedRoles = SUPPLY_CHAIN_ROLES.filter((role) => submittedSet.has(role));
    const pendingRoles = SUPPLY_CHAIN_ROLES.filter((role) => !submittedSet.has(role));
    return {
      roundNumber,
      submittedCount: submittedRoles.length,
      requiredCount: SUPPLY_CHAIN_ROLES.length,
      submittedRoles,
      pendingRoles,
      moves,
    };
  }

  function insertMove(tx, { gameId, participantId, roundNumber, role, actorType, orderQuantity, aiTrace, timestamp }) {
    const id = `move_${randomUUID()}`;
    try {
      tx.run(
        `INSERT INTO moves (
          id, game_id, participant_id, round_number, role, actor_type, order_quantity, ai_trace_json, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          gameId,
          participantId,
          roundNumber,
          role,
          actorType,
          orderQuantity,
          aiTrace === null || aiTrace === undefined ? null : JSON.stringify(aiTrace),
          timestamp,
        ],
      );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new DuplicateMoveError(
          `A move already exists for game "${gameId}", round ${roundNumber}, role "${role}".`,
        );
      }
      throw error;
    }

    return mapMoveRow(tx.get('SELECT * FROM moves WHERE id = $1', [id]));
  }

  function persistRoundResolution(tx, { game, roundNumber, orders, currentRoundState, timestamp }) {
    const customerDemand = game.demandSequence[roundNumber - 1];
    const stepOutput = stepBeerGameRound({
      state: currentRoundState,
      orders,
      customerDemand,
      rules: game.rules,
    });

    const roundStates = [];
    for (const role of SUPPLY_CHAIN_ROLES) {
      const outcome = stepOutput.roleOutcomes[role];
      const nextRoleState = stepOutput.nextState.roles[role];
      const stateRowId = `rstate_${randomUUID()}`;
      tx.run(
        `INSERT INTO round_states (
          id, game_id, round_number, role, customer_demand,
          opening_inventory, opening_backorders, incoming_shipment, incoming_demand,
          order_placed, units_shipped, newly_backordered_units,
          ending_inventory, ending_backorders,
          holding_cost, backorder_cost, total_cost,
          incoming_shipments_json, incoming_orders_json, resolved_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9,
          $10, $11, $12,
          $13, $14,
          $15, $16, $17,
          $18, $19, $20
        )`,
        [
          stateRowId,
          game.id,
          roundNumber,
          role,
          customerDemand,
          outcome.openingInventory,
          outcome.openingBackorders,
          outcome.incomingShipment,
          outcome.incomingDemand,
          outcome.orderPlaced,
          outcome.unitsShipped,
          outcome.newlyBackorderedUnits,
          outcome.endingInventory,
          outcome.endingBackorders,
          outcome.costs.holdingCost,
          outcome.costs.backorderCost,
          outcome.costs.totalCost,
          JSON.stringify(nextRoleState.incomingShipments),
          JSON.stringify(nextRoleState.incomingOrders),
          timestamp,
        ],
      );
      roundStates.push(
        mapRoundStateRow(tx.get('SELECT * FROM round_states WHERE id = $1', [stateRowId])),
      );
    }

    // Compare-and-swap update prevents double-advancing even under concurrent transactions.
    const updateResult = roundNumber === game.totalRounds
      ? tx.run(
          "UPDATE games SET status = $1, updated_at = $2 WHERE id = $3 AND current_round = $4 AND status = 'in_progress'",
          ['completed', timestamp, game.id, roundNumber],
        )
      : tx.run(
          "UPDATE games SET current_round = $1, updated_at = $2 WHERE id = $3 AND current_round = $4 AND status = 'in_progress'",
          [roundNumber + 1, timestamp, game.id, roundNumber],
        );

    if (Number(updateResult?.changes) !== 1) {
      throw new InvalidTurnError(`Round ${roundNumber} was already advanced.`);
    }

    const updatedGame = loadGame(tx, game.id);
    return { updatedGame, roundStates, stepOutput };
  }

  function loadPreviousRoundRows(tx, gameId, roundNumber) {
    if (roundNumber <= 1) return [];
    return tx
      .all('SELECT * FROM round_states WHERE game_id = $1 AND round_number = $2', [gameId, roundNumber - 1])
      .map(mapRoundStateRow);
  }

  let repository;

  function notifyIfCompleted(game) {
    if (game?.status === 'completed' && typeof onGameCompleted === 'function') {
      try {
        onGameCompleted(game.id, repository);
      } catch {
        // Post-game analytics export failures must never break committed gameplay.
      }
    }
  }

  repository = {
    createSinglePlayerGame({ demandSequence, rules, sessionId = null, displayLabel = null } = {}) {
      const validatedRules = validateSimulationRules(rules ?? DEFAULT_SIMULATION_RULES);
      const validatedDemand = validateDemandSequence(demandSequence ?? [...CUSTOMER_DEMAND]);
      const timestamp = now();
      const gameId = `game_${randomUUID()}`;

      return db.transaction((tx) => {
        tx.run(
          `INSERT INTO games (
            id, join_code, mode, status, current_round, total_rounds, rules_json, demand_sequence_json, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            gameId,
            null,
            'single_player',
            'in_progress',
            1,
            validatedDemand.length,
            JSON.stringify(validatedRules),
            JSON.stringify(validatedDemand),
            timestamp,
            timestamp,
          ],
        );

        for (const role of SUPPLY_CHAIN_ROLES) {
          const isHuman = role === 'retailer';
          tx.run(
            `INSERT INTO game_participants (
              id, game_id, role, controller_type, session_id, display_label, policy_name, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              `part_${randomUUID()}`,
              gameId,
              role,
              isHuman ? 'human' : 'ai',
              isHuman ? sessionId : null,
              isHuman ? displayLabel : AI_ROLE_LABELS[role],
              isHuman ? 'human_player' : 'base_stock_anchor_v1',
              timestamp,
            ],
          );
        }

        const game = loadGame(tx, gameId);
        const participants = loadParticipants(tx, gameId);
        return {
          game,
          participants,
          currentRoundState: createInitialRoundState({ rules: validatedRules }),
        };
      });
    },

    createMultiplayerRoom({ roles, demandSequence, rules, host, visibilityMode = 'role_scoped' } = {}) {
      const validatedRules = validateSimulationRules(rules ?? DEFAULT_SIMULATION_RULES);
      const validatedDemand = validateDemandSequence(demandSequence ?? [...CUSTOMER_DEMAND]);
      const validatedVisibility = validateVisibilityMode(visibilityMode);
      const assignments = validateRoleAssignments(roles);

      let hostRole = null;
      if (host !== undefined && host !== null) {
        if (typeof host !== 'object' || Array.isArray(host)) {
          throw new InvalidTurnError('Host details must be an object.');
        }
        hostRole = normalizeRole(host.role);
        if (assignments[hostRole] !== 'human') {
          throw new RoleForbiddenError(`Host role "${hostRole}" must be assigned to a human controller.`);
        }
      }

      const timestamp = now();
      const gameId = `game_${randomUUID()}`;
      const hostPlayerToken = hostRole ? generatePlayerToken() : null;

      return db.transaction((tx) => {
        let insertedJoinCode = null;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const candidateCode = generateJoinCode();
          try {
            tx.run(
              `INSERT INTO games (
                id, join_code, mode, status, visibility_mode, current_round, total_rounds, rules_json, demand_sequence_json, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
              [
                gameId,
                candidateCode,
                'multiplayer',
                'in_progress',
                validatedVisibility,
                1,
                validatedDemand.length,
                JSON.stringify(validatedRules),
                JSON.stringify(validatedDemand),
                timestamp,
                timestamp,
              ],
            );
            insertedJoinCode = candidateCode;
            break;
          } catch (error) {
            if (!isUniqueConstraintError(error) || attempt === 4) {
              throw error;
            }
          }
        }

        if (!insertedJoinCode) {
          throw new Error('Could not generate a unique room join code.');
        }

        for (const role of SUPPLY_CHAIN_ROLES) {
          const controllerType = assignments[role];
          const isHost = hostRole === role;
          tx.run(
            `INSERT INTO game_participants (
              id, game_id, role, controller_type, session_id, player_token, display_label, policy_name, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              `part_${randomUUID()}`,
              gameId,
              role,
              controllerType,
              isHost ? (host.sessionId ?? null) : null,
              isHost ? hostPlayerToken : null,
              controllerType === 'ai'
                ? AI_ROLE_LABELS[role]
                : (isHost ? (host.displayLabel ?? null) : null),
              controllerType === 'ai' ? 'base_stock_anchor_v1' : 'human_player',
              timestamp,
            ],
          );
        }

        const game = loadGame(tx, gameId);
        const participants = loadParticipants(tx, gameId);
        const { moves: _moves, ...barrier } = buildBarrierSummary(tx, gameId, 1);
        return {
          game,
          participants: participants.map(sanitizeParticipant),
          ...(hostPlayerToken ? { playerToken: hostPlayerToken, hostRole } : {}),
          currentRoundState: createInitialRoundState({ rules: validatedRules }),
          barrier,
        };
      });
    },

    joinRoom({ gameIdOrCode, role, sessionId, displayLabel = null }) {
      const canonicalRole = normalizeRole(role);
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw new InvalidTurnError('A valid sessionId is required to join a role.');
      }

      return db.transaction((tx) => {
        const gameId = resolveGameId(tx, gameIdOrCode);
        const game = loadGameForUpdate(tx, gameId);
        if (game.mode !== 'multiplayer') {
          throw new InvalidTurnError('Only multiplayer rooms can be joined.');
        }

        const participants = loadParticipants(tx, gameId);
        const participant = participants.find((entry) => entry.role === canonicalRole);
        if (!participant) {
          throw new GameNotFoundError(`Role "${canonicalRole}" was not found in room "${gameId}".`);
        }
        if (participant.controllerType !== 'human') {
          throw new RoleForbiddenError(`Role "${canonicalRole}" is controlled by AI.`);
        }
        if (participant.sessionId && participant.sessionId !== sessionId) {
          throw new RoleConflictError(`Role "${canonicalRole}" is already claimed by another player.`);
        }

        const playerToken = participant.playerToken ?? generatePlayerToken();
        tx.run(
          'UPDATE game_participants SET session_id = $1, display_label = $2, player_token = $3 WHERE id = $4',
          [sessionId, displayLabel ?? participant.displayLabel ?? null, playerToken, participant.id],
        );

        const updatedParticipants = loadParticipants(tx, gameId);
        const updatedParticipant = updatedParticipants.find((entry) => entry.role === canonicalRole);
        const { moves: _moves, ...barrier } = buildBarrierSummary(tx, gameId, game.currentRound);
        return {
          game,
          playerToken,
          participant: sanitizeParticipant(updatedParticipant),
          participants: updatedParticipants.map(sanitizeParticipant),
          barrier,
        };
      });
    },

    authenticatePlayerToken(playerToken, expectedGameIdOrCode = null) {
      if (typeof playerToken !== 'string' || !PLAYER_TOKEN_PATTERN.test(playerToken)) {
        throw new UnauthorizedTokenError('Valid player token required.');
      }

      const row = db.get('SELECT * FROM game_participants WHERE player_token = $1', [playerToken]);
      if (!row) {
        throw new UnauthorizedTokenError('Player token was not recognized.');
      }

      const participant = mapParticipantRow(row);
      if (expectedGameIdOrCode !== null && expectedGameIdOrCode !== undefined) {
        const expectedGameId = resolveGameId(db, expectedGameIdOrCode);
        if (participant.gameId !== expectedGameId) {
          throw new RoleForbiddenError('Player token does not belong to this room.');
        }
      }

      const game = loadGame(db, participant.gameId);
      return { participant, game };
    },

    projectRoomForViewer(gameIdOrCode, viewerRole) {
      const canonicalRole = normalizeRole(viewerRole);
      const gameId = resolveGameId(db, gameIdOrCode);
      const game = loadGame(db, gameId);
      const participants = loadParticipants(db, gameId);
      const viewerParticipant = participants.find((entry) => entry.role === canonicalRole);
      if (!viewerParticipant) {
        throw new GameNotFoundError(`Role "${canonicalRole}" was not found in room "${gameId}".`);
      }

      const fullVisibility = game.status === 'completed' || game.visibilityMode === 'full_visibility';
      const { moves: _barrierMoves, ...barrier } = buildBarrierSummary(db, gameId, game.currentRound);

      // Query ONLY this role's persisted rows at the SQL boundary when role-scoped.
      const viewerStateRows = db
        .all(
          'SELECT * FROM round_states WHERE game_id = $1 AND role = $2 ORDER BY round_number ASC',
          [gameId, canonicalRole],
        )
        .map(mapRoundStateRow);

      const currentRoundMoveRow = db.get(
        'SELECT order_quantity, created_at FROM moves WHERE game_id = $1 AND round_number = $2 AND role = $3',
        [gameId, game.currentRound, canonicalRole],
      );

      const initialRoleState = createInitialRoundState({ rules: game.rules }).roles[canonicalRole];
      const latestRow = viewerStateRows.length > 0 ? viewerStateRows[viewerStateRows.length - 1] : null;
      const inventory = latestRow ? latestRow.endingInventory : initialRoleState.inventory;
      const backorders = latestRow ? latestRow.endingBackorders : initialRoleState.backorders;
      const incomingShipments = latestRow ? latestRow.incomingShipments : initialRoleState.incomingShipments;
      const incomingOrders = latestRow ? latestRow.incomingOrders : initialRoleState.incomingOrders;

      let immediateDownstreamOrder = null;
      if (canonicalRole === 'retailer') {
        immediateDownstreamOrder = game.status === 'completed'
          ? (latestRow ? latestRow.incomingDemand : null)
          : game.demandSequence[game.currentRound - 1];
      } else if (game.rules.orderDelayWeeks > 0) {
        immediateDownstreamOrder = incomingOrders
          .filter((entry) => entry.arrivalRound === game.currentRound)
          .reduce((sum, entry) => sum + entry.quantity, 0);
      } else {
        // Only reveal the downstream order already resolved in the previous round, never a live mid-round order.
        immediateDownstreamOrder = latestRow ? latestRow.incomingDemand : null;
      }

      const history = viewerStateRows.map((row) => ({
        roundNumber: row.roundNumber,
        openingInventory: row.openingInventory,
        openingBackorders: row.openingBackorders,
        incomingShipment: row.incomingShipment,
        immediateDownstreamOrder: row.incomingDemand,
        orderPlaced: row.orderPlaced,
        unitsShipped: row.unitsShipped,
        newlyBackorderedUnits: row.newlyBackorderedUnits,
        endingInventory: row.endingInventory,
        endingBackorders: row.endingBackorders,
        holdingCost: row.holdingCost,
        backorderCost: row.backorderCost,
        totalCost: row.totalCost,
        incomingShipments: row.incomingShipments,
        incomingOrders: row.incomingOrders,
        resolvedAt: row.resolvedAt,
        ...(canonicalRole === 'retailer' || fullVisibility ? { customerDemand: row.customerDemand } : {}),
      }));

      const totals = viewerStateRows.reduce(
        (acc, row) => ({
          totalHoldingCost: acc.totalHoldingCost + row.holdingCost,
          totalBackorderCost: acc.totalBackorderCost + row.backorderCost,
          totalCost: acc.totalCost + row.totalCost,
        }),
        { totalHoldingCost: 0, totalBackorderCost: 0, totalCost: 0 },
      );

      const gameView = {
        id: game.id,
        joinCode: game.joinCode,
        mode: game.mode,
        status: game.status,
        visibilityMode: game.visibilityMode,
        currentRound: game.currentRound,
        totalRounds: game.totalRounds,
        rules: game.rules,
        ...(fullVisibility ? { demandSequence: game.demandSequence } : {}),
      };

      const result = {
        fullVisibility,
        game: gameView,
        viewer: {
          role: canonicalRole,
          displayLabel: viewerParticipant.displayLabel,
          controllerType: viewerParticipant.controllerType,
          hasSubmittedCurrentRound: Boolean(currentRoundMoveRow),
          currentRoundOrderPlaced: currentRoundMoveRow ? Number(currentRoundMoveRow.order_quantity) : null,
        },
        roleState: {
          role: canonicalRole,
          round: game.currentRound,
          inventory,
          backlog: backorders,
          backorders,
          incomingShipments,
          immediateDownstreamOrder,
        },
        history,
        totals,
        participants: participants.map(sanitizeParticipant),
        barrier,
      };

      if (fullVisibility) {
        const snapshot = this.getGameSnapshot(gameId);
        result.fullSnapshot = {
          currentRoundState: snapshot.currentRoundState,
          roundStates: snapshot.roundStates,
          moves: snapshot.moves,
        };
      }

      return result;
    },

    hydrateByPlayerToken(playerToken) {
      const { participant } = this.authenticatePlayerToken(playerToken);
      return this.projectRoomForViewer(participant.gameId, participant.role);
    },

    getPublicRoomSummary(gameIdOrCode) {
      const gameId = resolveGameId(db, gameIdOrCode);
      const game = loadGame(db, gameId);
      const fullVisibility = game.status === 'completed' || game.visibilityMode === 'full_visibility';
      if (fullVisibility) {
        const snapshot = this.getRoomSnapshot(gameId);
        return {
          ...snapshot,
          participants: snapshot.participants.map(sanitizeParticipant),
          fullVisibility: true,
        };
      }

      const participants = loadParticipants(db, gameId);
      const { moves: _moves, ...barrier } = buildBarrierSummary(db, gameId, game.currentRound);
      return {
        fullVisibility: false,
        game: {
          id: game.id,
          joinCode: game.joinCode,
          mode: game.mode,
          status: game.status,
          visibilityMode: game.visibilityMode,
          currentRound: game.currentRound,
          totalRounds: game.totalRounds,
          rules: game.rules,
        },
        participants: participants.map(sanitizeParticipant),
        barrier,
      };
    },

    submitRoleMove({
      gameIdOrCode,
      roundNumber,
      role,
      orderQuantity,
      actorType = 'human',
      sessionId = null,
      aiTrace = null,
    }) {
      const canonicalRole = normalizeRole(role);
      if (!Number.isInteger(roundNumber) || !Number.isFinite(roundNumber) || roundNumber < 1) {
        throw new InvalidTurnError('Round number must be a positive integer.');
      }
      if (typeof orderQuantity !== 'number' || !Number.isFinite(orderQuantity) || orderQuantity < 0) {
        throw new InvalidTurnError('Order quantity must be a finite, non-negative number.');
      }
      if (actorType !== 'human' && actorType !== 'ai') {
        throw new InvalidTurnError('actorType must be "human" or "ai".');
      }

      const timestamp = now();

      const result = db.transaction((tx) => {
        const gameId = resolveGameId(tx, gameIdOrCode);
        const game = loadGameForUpdate(tx, gameId);

        if (roundNumber > game.totalRounds || roundNumber > game.currentRound) {
          throw new InvalidTurnError(
            `Round ${roundNumber} is not active (current round: ${game.currentRound}, total rounds: ${game.totalRounds}).`,
          );
        }

        const participants = loadParticipants(tx, gameId);
        const participant = participants.find((entry) => entry.role === canonicalRole);
        if (!participant) {
          throw new GameNotFoundError(`Participant for role "${canonicalRole}" in game "${gameId}" was not found.`);
        }
        if (participant.controllerType !== actorType) {
          throw new RoleForbiddenError(
            `Role "${canonicalRole}" is controlled by "${participant.controllerType}", not "${actorType}".`,
          );
        }
        if (actorType === 'human' && participant.sessionId && sessionId && participant.sessionId !== sessionId) {
          throw new RoleForbiddenError(`Role "${canonicalRole}" belongs to a different player session.`);
        }

        // Insert move first so UNIQUE (game_id, round_number, role) atomically blocks duplicates/races.
        const move = insertMove(tx, {
          gameId,
          participantId: participant.id,
          roundNumber,
          role: canonicalRole,
          actorType,
          orderQuantity,
          aiTrace,
          timestamp,
        });

        if (game.status !== 'in_progress' || roundNumber !== game.currentRound) {
          throw new InvalidTurnError(`Game "${gameId}" is not accepting moves for round ${roundNumber}.`);
        }

        const barrierWithMoves = buildBarrierSummary(tx, gameId, roundNumber);
        const { moves: roundMoves, ...barrier } = barrierWithMoves;

        if (roundMoves.length < SUPPLY_CHAIN_ROLES.length) {
          return {
            game,
            move,
            roundResolved: false,
            barrier,
            roundStates: [],
            stepOutput: null,
          };
        }

        const prevRows = loadPreviousRoundRows(tx, gameId, roundNumber);
        const currentRoundState = reconstructRoundState(game, prevRows);
        const orders = {};
        for (const entry of roundMoves) {
          orders[entry.role] = entry.orderQuantity;
        }

        const { updatedGame, roundStates, stepOutput } = persistRoundResolution(tx, {
          game,
          roundNumber,
          orders,
          currentRoundState,
          timestamp,
        });

        return {
          game: updatedGame,
          move,
          roundResolved: true,
          barrier,
          roundStates,
          stepOutput,
        };
      });

      notifyIfCompleted(result.game);
      return result;
    },

    getPendingAiRolesForRound(gameId, roundNumber) {
      const game = loadGame(db, gameId);
      if (game.status !== 'in_progress' || game.currentRound !== roundNumber) {
        return { game, currentRoundState: null, pendingAiRoles: [] };
      }

      const participants = loadParticipants(db, gameId);
      const { moves } = buildBarrierSummary(db, gameId, roundNumber);
      const submittedSet = new Set(moves.map((move) => move.role));
      const pendingParticipants = participants.filter(
        (participant) => participant.controllerType === 'ai' && !submittedSet.has(participant.role),
      );

      if (pendingParticipants.length === 0) {
        return { game, currentRoundState: null, pendingAiRoles: [] };
      }

      const prevRows = loadPreviousRoundRows(db, gameId, roundNumber);
      const prevRowByRole = Object.fromEntries(prevRows.map((row) => [row.role, row]));
      const currentRoundState = reconstructRoundState(game, prevRows);

      return {
        game,
        currentRoundState,
        pendingAiRoles: pendingParticipants.map((participant) => ({
          participant,
          roleState: currentRoundState.roles[participant.role],
          observedDemand: prevRowByRole[participant.role]?.incomingDemand ?? 4,
        })),
      };
    },

    getRoomSnapshot(gameIdOrCode) {
      const gameId = resolveGameId(db, gameIdOrCode);
      const snapshot = this.getGameSnapshot(gameId);
      const { moves: _moves, ...barrier } = buildBarrierSummary(db, gameId, snapshot.game.currentRound);
      return { ...snapshot, barrier };
    },

    recordMove({ gameId, roundNumber, role, orderQuantity, aiTrace = null }) {
      const canonicalRole = normalizeRole(role);
      if (!Number.isInteger(roundNumber) || !Number.isFinite(roundNumber) || roundNumber < 1) {
        throw new InvalidTurnError('Round number must be a positive integer.');
      }
      if (typeof orderQuantity !== 'number' || !Number.isFinite(orderQuantity) || orderQuantity < 0) {
        throw new InvalidTurnError('Order quantity must be a finite, non-negative number.');
      }

      return db.transaction((tx) => {
        loadGame(tx, gameId);
        const participantRow = tx.get(
          'SELECT * FROM game_participants WHERE game_id = $1 AND role = $2',
          [gameId, canonicalRole],
        );
        if (!participantRow) {
          throw new GameNotFoundError(`Participant for role "${canonicalRole}" in game "${gameId}" was not found.`);
        }

        return insertMove(tx, {
          gameId,
          participantId: participantRow.id,
          roundNumber,
          role: canonicalRole,
          actorType: participantRow.controller_type,
          orderQuantity,
          aiTrace,
          timestamp: now(),
        });
      });
    },

    submitSinglePlayerTurn({ gameId, roundNumber, retailerOrder, retailerAiTrace = null }) {
      if (!Number.isInteger(roundNumber) || !Number.isFinite(roundNumber) || roundNumber < 1) {
        throw new InvalidTurnError('Round number must be a positive integer.');
      }
      if (typeof retailerOrder !== 'number' || !Number.isFinite(retailerOrder) || retailerOrder < 0) {
        throw new InvalidTurnError('Order quantity must be a finite, non-negative number.');
      }

      const timestamp = now();

      const result = db.transaction((tx) => {
        const game = loadGameForUpdate(tx, gameId);
        if (roundNumber > game.totalRounds || roundNumber > game.currentRound) {
          throw new InvalidTurnError(
            `Round ${roundNumber} is not active (current round: ${game.currentRound}, total rounds: ${game.totalRounds}).`,
          );
        }

        const participants = loadParticipants(tx, gameId);
        const participantByRole = Object.fromEntries(participants.map((p) => [p.role, p]));

        const retailerMove = insertMove(tx, {
          gameId,
          participantId: participantByRole.retailer.id,
          roundNumber,
          role: 'retailer',
          actorType: 'human',
          orderQuantity: retailerOrder,
          aiTrace: retailerAiTrace,
          timestamp,
        });

        if (game.status !== 'in_progress' || roundNumber !== game.currentRound) {
          throw new InvalidTurnError(`Game "${gameId}" is not accepting turns for round ${roundNumber}.`);
        }

        const prevRows = loadPreviousRoundRows(tx, gameId, roundNumber);
        const prevRowByRole = Object.fromEntries(prevRows.map((row) => [row.role, row]));

        const currentRoundState = reconstructRoundState(game, prevRows);
        const orders = { retailer: retailerOrder };
        const roundMoves = [retailerMove];

        for (const role of SUPPLY_CHAIN_ROLES) {
          if (role === 'retailer') continue;
          const observedDemand = prevRowByRole[role]?.incomingDemand ?? 4;
          const decision = decideAiRoleOrder({
            role,
            roleState: currentRoundState.roles[role],
            observedDemand,
            rules: game.rules,
          });
          orders[role] = decision.orderQuantity;

          const aiMove = insertMove(tx, {
            gameId,
            participantId: participantByRole[role].id,
            roundNumber,
            role,
            actorType: 'ai',
            orderQuantity: decision.orderQuantity,
            aiTrace: decision.trace,
            timestamp,
          });
          roundMoves.push(aiMove);
        }

        const { updatedGame, roundStates, stepOutput } = persistRoundResolution(tx, {
          game,
          roundNumber,
          orders,
          currentRoundState,
          timestamp,
        });

        return {
          game: updatedGame,
          moves: roundMoves,
          roundStates,
          stepOutput,
        };
      });

      notifyIfCompleted(result.game);
      return result;
    },

    getGameSnapshot(gameId) {
      const game = loadGame(db, gameId);
      const participants = loadParticipants(db, gameId);
      const moves = db
        .all('SELECT * FROM moves WHERE game_id = $1 ORDER BY round_number ASC, created_at ASC', [gameId])
        .map(mapMoveRow);
      const roundStates = db
        .all('SELECT * FROM round_states WHERE game_id = $1 ORDER BY round_number ASC, role ASC', [gameId])
        .map(mapRoundStateRow);

      let latestRoundRows = [];
      if (roundStates.length > 0) {
        const maxRound = roundStates[roundStates.length - 1].roundNumber;
        latestRoundRows = roundStates.filter((row) => row.roundNumber === maxRound);
      }

      return {
        game,
        participants,
        moves,
        roundStates,
        currentRoundState: reconstructRoundState(game, latestRoundRows),
      };
    },

    replayGameFromMoves(gameId) {
      const game = loadGame(db, gameId);
      const moves = db
        .all('SELECT * FROM moves WHERE game_id = $1 ORDER BY round_number ASC, created_at ASC', [gameId])
        .map(mapMoveRow);

      const movesByRound = new Map();
      for (const move of moves) {
        if (!movesByRound.has(move.roundNumber)) {
          movesByRound.set(move.roundNumber, {});
        }
        movesByRound.get(move.roundNumber)[move.role] = move.orderQuantity;
      }

      let currentRoundState = createInitialRoundState({ rules: game.rules });
      const replayedRounds = [];
      const roundNumbers = [...movesByRound.keys()].sort((a, b) => a - b);

      for (const roundNumber of roundNumbers) {
        const orders = movesByRound.get(roundNumber);
        const hasAllRoles = SUPPLY_CHAIN_ROLES.every((role) => Object.hasOwn(orders, role));
        if (!hasAllRoles) break;

        const stepOutput = stepBeerGameRound({
          state: currentRoundState,
          orders,
          customerDemand: game.demandSequence[roundNumber - 1],
          rules: game.rules,
        });
        replayedRounds.push(stepOutput);
        currentRoundState = stepOutput.nextState;
      }

      return {
        gameId,
        rules: game.rules,
        replayedRounds,
        currentRoundState,
      };
    },

    listCompletedGameIds() {
      return db
        .all("SELECT id FROM games WHERE status = 'completed' ORDER BY updated_at ASC")
        .map((row) => row.id);
    },
  };

  return repository;
}

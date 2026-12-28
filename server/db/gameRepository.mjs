import { randomUUID } from 'node:crypto';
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

const AI_ROLE_LABELS = {
  wholesaler: 'AI Wholesaler',
  distributor: 'AI Distributor',
  factory: 'AI Factory',
};

const ROLE_ORDER = new Map(SUPPLY_CHAIN_ROLES.map((role, index) => [role, index]));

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

function mapGameRow(row) {
  return {
    id: row.id,
    mode: row.mode,
    status: row.status,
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

export function createGameRepository(db, { now = () => new Date().toISOString() } = {}) {
  runMigrations(db);

  function loadGame(tx, gameId) {
    const row = tx.get('SELECT * FROM games WHERE id = $1', [gameId]);
    if (!row) throw new GameNotFoundError(`Game "${gameId}" was not found.`);
    return mapGameRow(row);
  }

  function loadParticipants(tx, gameId) {
    return sortByRole(
      tx.all('SELECT * FROM game_participants WHERE game_id = $1', [gameId]).map(mapParticipantRow),
    );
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

  return {
    createSinglePlayerGame({ demandSequence, rules, sessionId = null, displayLabel = null } = {}) {
      const validatedRules = validateSimulationRules(rules ?? DEFAULT_SIMULATION_RULES);
      const validatedDemand = validateDemandSequence(demandSequence ?? [...CUSTOMER_DEMAND]);
      const timestamp = now();
      const gameId = `game_${randomUUID()}`;

      return db.transaction((tx) => {
        tx.run(
          `INSERT INTO games (
            id, mode, status, current_round, total_rounds, rules_json, demand_sequence_json, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            gameId,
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

    recordMove({ gameId, roundNumber, role, orderQuantity, aiTrace = null }) {
      if (!SUPPLY_CHAIN_ROLES.includes(role)) {
        throw new InvalidTurnError(`Unknown supply-chain role "${role}".`);
      }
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
          [gameId, role],
        );
        if (!participantRow) {
          throw new GameNotFoundError(`Participant for role "${role}" in game "${gameId}" was not found.`);
        }

        return insertMove(tx, {
          gameId,
          participantId: participantRow.id,
          roundNumber,
          role,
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

      return db.transaction((tx) => {
        const game = loadGame(tx, gameId);
        if (roundNumber > game.totalRounds || roundNumber > game.currentRound) {
          throw new InvalidTurnError(
            `Round ${roundNumber} is not active (current round: ${game.currentRound}, total rounds: ${game.totalRounds}).`,
          );
        }

        const participants = loadParticipants(tx, gameId);
        const participantByRole = Object.fromEntries(participants.map((p) => [p.role, p]));

        // Insert the human move first so the UNIQUE (game_id, round_number, role) constraint
        // immediately rejects duplicate submissions or race conditions with HTTP 409.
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

        const prevRows = roundNumber === 1
          ? []
          : tx.all(
              'SELECT * FROM round_states WHERE game_id = $1 AND round_number = $2',
              [gameId, roundNumber - 1],
            ).map(mapRoundStateRow);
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

        const customerDemand = game.demandSequence[roundNumber - 1];
        const stepOutput = stepBeerGameRound({
          state: currentRoundState,
          orders,
          customerDemand,
          rules: game.rules,
        });

        const insertedRoundStates = [];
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
              gameId,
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
          insertedRoundStates.push(
            mapRoundStateRow(tx.get('SELECT * FROM round_states WHERE id = $1', [stateRowId])),
          );
        }

        if (roundNumber === game.totalRounds) {
          tx.run(
            'UPDATE games SET status = $1, updated_at = $2 WHERE id = $3',
            ['completed', timestamp, gameId],
          );
        } else {
          tx.run(
            'UPDATE games SET current_round = $1, updated_at = $2 WHERE id = $3',
            [roundNumber + 1, timestamp, gameId],
          );
        }

        const updatedGame = loadGame(tx, gameId);
        return {
          game: updatedGame,
          moves: roundMoves,
          roundStates: insertedRoundStates,
          stepOutput,
        };
      });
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
  };
}

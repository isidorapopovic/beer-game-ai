-- PostgreSQL-compatible initial schema (also executes cleanly on SQLite via node:sqlite).
-- Tables: games, game_participants, moves, round_states.

CREATE TABLE IF NOT EXISTS games (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('single_player', 'multiplayer')),
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  current_round INTEGER NOT NULL CHECK (current_round >= 1),
  total_rounds INTEGER NOT NULL CHECK (total_rounds >= 1),
  rules_json JSON NOT NULL,
  demand_sequence_json JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS game_participants (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('retailer', 'wholesaler', 'distributor', 'factory')),
  controller_type TEXT NOT NULL CHECK (controller_type IN ('human', 'ai')),
  session_id TEXT,
  display_label TEXT,
  policy_name TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_game_participants_game_role UNIQUE (game_id, role)
);

CREATE TABLE IF NOT EXISTS moves (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES game_participants(id) ON DELETE RESTRICT,
  round_number INTEGER NOT NULL CHECK (round_number >= 1),
  role TEXT NOT NULL CHECK (role IN ('retailer', 'wholesaler', 'distributor', 'factory')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'ai')),
  order_quantity DOUBLE PRECISION NOT NULL CHECK (order_quantity >= 0),
  ai_trace_json JSON,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_moves_game_round_role UNIQUE (game_id, round_number, role)
);

CREATE TABLE IF NOT EXISTS round_states (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  round_number INTEGER NOT NULL CHECK (round_number >= 1),
  role TEXT NOT NULL CHECK (role IN ('retailer', 'wholesaler', 'distributor', 'factory')),
  customer_demand DOUBLE PRECISION NOT NULL CHECK (customer_demand >= 0),
  opening_inventory DOUBLE PRECISION NOT NULL CHECK (opening_inventory >= 0),
  opening_backorders DOUBLE PRECISION NOT NULL CHECK (opening_backorders >= 0),
  incoming_shipment DOUBLE PRECISION NOT NULL CHECK (incoming_shipment >= 0),
  incoming_demand DOUBLE PRECISION NOT NULL CHECK (incoming_demand >= 0),
  order_placed DOUBLE PRECISION NOT NULL CHECK (order_placed >= 0),
  units_shipped DOUBLE PRECISION NOT NULL CHECK (units_shipped >= 0),
  newly_backordered_units DOUBLE PRECISION NOT NULL CHECK (newly_backordered_units >= 0),
  ending_inventory DOUBLE PRECISION NOT NULL CHECK (ending_inventory >= 0),
  ending_backorders DOUBLE PRECISION NOT NULL CHECK (ending_backorders >= 0),
  holding_cost DOUBLE PRECISION NOT NULL CHECK (holding_cost >= 0),
  backorder_cost DOUBLE PRECISION NOT NULL CHECK (backorder_cost >= 0),
  total_cost DOUBLE PRECISION NOT NULL CHECK (total_cost >= 0),
  incoming_shipments_json JSON NOT NULL,
  incoming_orders_json JSON NOT NULL,
  resolved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_round_states_game_round_role UNIQUE (game_id, round_number, role)
);

CREATE INDEX IF NOT EXISTS idx_game_participants_game ON game_participants (game_id);
CREATE INDEX IF NOT EXISTS idx_moves_game_round ON moves (game_id, round_number);
CREATE INDEX IF NOT EXISTS idx_round_states_game_round ON round_states (game_id, round_number);

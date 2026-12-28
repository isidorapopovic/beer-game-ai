-- Add unique room join_code for multiplayer games (PostgreSQL & SQLite compatible).
ALTER TABLE games ADD COLUMN join_code TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_games_join_code
  ON games (join_code)
  WHERE join_code IS NOT NULL;

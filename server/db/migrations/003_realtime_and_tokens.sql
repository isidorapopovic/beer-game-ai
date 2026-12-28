-- Add visibility mode on games and player reconnect token on game_participants.
ALTER TABLE games ADD COLUMN visibility_mode TEXT NOT NULL DEFAULT 'role_scoped'
  CHECK (visibility_mode IN ('role_scoped', 'full_visibility'));

ALTER TABLE game_participants ADD COLUMN player_token TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_game_participants_player_token
  ON game_participants (player_token)
  WHERE player_token IS NOT NULL;

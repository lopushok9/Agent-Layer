CREATE TABLE invites (
  id uuid PRIMARY KEY,
  code_hash text UNIQUE NOT NULL,
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  max_uses integer NOT NULL CHECK (max_uses > 0),
  uses integer NOT NULL DEFAULT 0 CHECK (uses BETWEEN 0 AND max_uses),
  revoked_at timestamptz
);
CREATE TABLE user_access (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  invite_id uuid REFERENCES invites(id),
  granted_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO user_access(user_id) SELECT id FROM users;
CREATE TABLE browser_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL
);
CREATE INDEX browser_sessions_expiry ON browser_sessions(expires_at);
CREATE TABLE browser_logins (
  state_hash text PRIMARY KEY,
  binding_hash text NOT NULL,
  provider text NOT NULL,
  invite_hash text,
  login_id uuid REFERENCES oauth_login_states(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);
CREATE INDEX browser_logins_expiry ON browser_logins(expires_at);

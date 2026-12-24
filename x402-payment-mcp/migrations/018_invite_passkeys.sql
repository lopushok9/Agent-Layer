ALTER TABLE browser_logins ADD COLUMN link_session text REFERENCES browser_sessions(token_hash) ON DELETE CASCADE;
CREATE TABLE account_key_flows (
  id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('signup','login','verify','add','link')),
  challenge text NOT NULL,
  binding_hash text NOT NULL,
  session_hash text REFERENCES browser_sessions(token_hash) ON DELETE CASCADE,
  invite_hash text,
  provider text,
  subject text,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
  CHECK ((purpose IN ('verify','add','link')) = (session_hash IS NOT NULL)),
  CHECK ((purpose='signup') = (invite_hash IS NOT NULL)),
  CHECK ((purpose='link') = (provider IS NOT NULL AND subject IS NOT NULL))
);
CREATE INDEX account_key_expiry ON account_key_flows(expires_at);

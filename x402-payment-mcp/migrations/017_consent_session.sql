-- Public logins and fresh passkey challenges do not rely on browser SSO.
ALTER TABLE oauth_pending_consents ADD COLUMN browser_session_hash text
  REFERENCES browser_sessions(token_hash) ON DELETE CASCADE;
CREATE INDEX oauth_consent_browser ON oauth_pending_consents(browser_session_hash)
  WHERE browser_session_hash IS NOT NULL;

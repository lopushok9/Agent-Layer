# Hosted wallet private beta

## Access contract

Keep one public MCP URL, discovery, dynamic client registration and both
provider callback URLs. A client registration never grants wallet access.
ACCESS_MODE defaults to public for a safe rollout. In invite_only a new
identity must redeem a valid code. In closed only previously admitted users
can connect. Existing users at migration time keep access, including those
without a provisioned wallet. Provider + subject identifies the user. Never
merge by email. A provider login may create an identity before admission.

## Journeys

1. Open /invite#CODE or enter a code on the landing page. Fragment codes
   stay out of request URLs. Opening a link consumes nothing. Create a passkey or choose Google
   or GitHub, verify a single-use browser-bound state, then redeem atomically.
   Return the shared MCP URL and a copy button.
2. On /oauth/authorize validate the original client, redirect, resource,
   PKCE and scopes. A valid browser session skips provider login only.
   Display the account and require explicit consent for every new grant.
   Allow switching accounts. Without a session, sign in and allow manual
   redemption while preserving the original short-lived MCP login request.
3. On another device repeat provider login with the same identity. Access
   survives cookie expiry. Logout deletes the browser session only. Token
   management and Stripe Link retain independent identity checks.

## Invariants and acceptance

Store hashes of codes and opaque cookies. Secure HttpOnly SameSite=Lax
sessions expire after 30 days. Reject cross-origin form submissions.
Expired, exhausted and revoked invitations cannot grant access. One user
consumes at most one seat even under concurrent requests. Revoking a code
stops future redemptions only. Deny missing membership on OAuth grants,
refresh, personal tokens, authenticated MCP and Link entry. No changes to
signing, wallet provisioning, tool scopes or transaction approvals.

Test public compatibility, restricted mode, expiry, races, callback replay,
SSO consent and logout. Run checks and build before rollout. Review existing
users and wallets before migration. Pause new registrations at cutover or
reconcile users created during a rolling release before enabling invite_only.
Rollback by setting public, retaining all tables and grants.

## Release checklist

- Count users and wallets before applying 016. The backfill includes every
  user record. Review this scope before deploying. Public-mode logins also
  record membership, so switching to public opens enrollment.
- Set ACCESS_MODE explicitly on all replicas for the cutover. Confirm new
  identities without invitations cannot access tools. Identity rows alone
  do not imply admission. Check user_access for membership.
- Test one link through each actual OAuth provider, then connect a fresh
  MCP client in the same browser and verify the consent screen and scope.
  Starting another provider login in the same browser replaces the pending
  binding cookie. Restart the first flow if needed.
- Recheck existing OAuth refresh, personal tokens and Link reconfirmation.
  The account session never substitutes for the Link identity check.
- For local integration tests set TEST_DATABASE_URL to an isolated PostgreSQL
  database, then run npm run check, npm test and npm run build.

Migration 017 binds pending SSO consent to the originating browser session.
Expiry, logout or replacement of that session invalidates outstanding approval
forms. Already issued MCP credentials retain their normal expiry and revocation
rules. Fresh passkey authentication and public mode do not require SSO cookies.

## Passkey signup and optional backup (018)

The landing page accepts a discoverable WebAuthn credential with user verification
in invite_only. The final transaction claims a seat and writes the new user,
identity and public credential together. A lost race may leave an unusable key
in the device manager, but no partial account. Closed mode rejects new signups.
Existing OAuth, MCP, PKCE, wallet creation and signing paths are unchanged.

Account ceremonies use single-use five-minute challenges, same-origin POSTs
and a secure browser binding. Only an authenticated passkey owner can add a
backup. Adding a key requires verifying an existing one first. Provider linking
uses the existing callback, a session-bound state and explicit passkey approval
of the returned identity. No linking by email or merging of existing accounts.
A provider already used to sign in separately cannot be linked. Link it from
the account page before using it as an alternative login.

Before release, apply migrations through 018 and test the intended RP domain
with real devices. Browser enrollment and SSO are distinct from wallet signing.

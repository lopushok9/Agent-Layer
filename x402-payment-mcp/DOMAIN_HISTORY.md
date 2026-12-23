# Hosted wallet production domain history

All times are UTC. Entries distinguish DNS changes from application releases.

## 2026-12-21 — DNS migration from x402.agent-layer.tech to wallet.agent-layer.tech

- 17:33:45 — Added `wallet.agent-layer.tech` alongside `x402.agent-layer.tech`
  on the same Railway production service (`x402-payment-mcp`, port 8080).
- 17:37 — Observed the new CNAME `wallet → x3g0ko3g.up.railway.app`
  and TXT record at `_railway-verify.wallet`. Railway confirmed ownership.
  Some resolvers still returned the previous A record `92.53.96.223`
  (TTL 600 seconds). HTTPS checks saw a hostname mismatch during issuance.
- 17:38 — Railway reported the CNAME as propagated.
- 17:41 — Cloudflare and Google DNS returned the Railway target. Railway
  briefly showed `REQUIRES_UPDATE` again during polling. TLS was still issuing.
- The existing `https://x402.agent-layer.tech/healthz` returned HTTP 200.
  OAuth discovery still advertised `https://x402.agent-layer.tech/mcp`.
  This DNS change left `PUBLIC_BASE_URL` and provider callbacks unchanged.

### Troubleshooting

1. Compare DNS answers and the certificate for the requested hostname before
   investigating HTTP errors. Check Railway's domain and certificate status.
2. Compare `/healthz` and `/.well-known/oauth-protected-resource/mcp` on both
   hosts. At this stage, `src/app.ts` derives the allowed production host from
   `PUBLIC_BASE_URL`. A valid certificate alone cannot enable the new MCP URL.
3. For login or token failures, compare the issuer and resource in
   `src/config.ts` with the client's configured MCP URL. Check Google, GitHub
   and Link callback registrations before switching hosts.

Record the application cutover and any retirement of the old hostname as
separate dated entries, including the deployed revision and verification results.

## 2026-12-22 — TLS recovery and OAuth checks

- 13:34 UTC — Railway reported an internal certificate issuance failure.
  Retried issuance after confirming the CNAME and domain ownership.
- 13:35 UTC — Verified HTTPS for `wallet.agent-layer.tech`. The app on
  revision `86b68a5` returned HTTP 403 (Invalid Host) for the new host
  and HTTP 200 on the existing host at `/healthz`.
- Google returned `redirect_uri_mismatch` and live Stripe Link returned
  `invalid_redirect_uri` for the new callbacks. The same authorization
  requests using the old host reached sign-in. GitHub required login
  before its callback could be verified. No PUBLIC_BASE_URL change.

## 2026-12-23 — Production switched to wallet.agent-layer.tech

- 10:38 UTC — Set `PUBLIC_BASE_URL=https://wallet.agent-layer.tech` on
  Railway production, revision `b82e5bfe`, deployment
  `422537ae-17dd-4f0b-b9d9-f4cf21ca510d`. The old domain remains attached
  for rollback. It returned 403 (Invalid Host) and does not redirect MCP.
- Verified HTTP 200 on the home page, health, Muse and OAuth discovery.
  The issuer is the new origin. The MCP resource and client URL are
  `https://wallet.agent-layer.tech/mcp`. An unauthenticated POST returned
  401 with the new metadata URL. Reconnect existing OAuth clients.
- Google accepted the new callback. GitHub reached sign-in. Neither login
  was completed in this check. Live Stripe Link rejected the new callback
  with `invalid_redirect_uri`. Check the registered URI before connecting Link.
- To roll back, confirm the old callbacks are still registered, restore
  `PUBLIC_BASE_URL=https://x402.agent-layer.tech`, redeploy and recheck OAuth
  discovery. Database and wallet keys were unchanged.

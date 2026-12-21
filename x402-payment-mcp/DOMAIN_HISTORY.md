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

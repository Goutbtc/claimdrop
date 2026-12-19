# ClaimDrop

Pay people who have no wallet and no XLM. Upload a CSV, send each person a
claim link, and they claim on Stellar into a brand-new 0-XLM account.
Unclaimed funds are reclaimable by the sender after expiry.

**Live demo:** https://claimdrop-production.up.railway.app ·
**Demo video:** https://youtu.be/3pE7so7Uu5A

**Stellar Hacks: Full Orbit entry. Testnet only — no mainnet, no real funds.**
The network passphrase is hardcoded to Stellar testnet in `src/stellar.mjs`,
so this code cannot move mainnet funds even if given a mainnet secret.

## Who it's for

Teams, DAOs and community admins paying a group (payroll, airdrop, rewards)
where recipients have a phone but no Stellar wallet. A normal payment fails
for them three ways: the account may not exist, there's no trustline for a
non-native asset, and they have no XLM for fees or reserves. ClaimDrop
removes all three.

## How it works

1. Sender uploads a CSV (`name,contact,amount`), picks an expiry, reviews a
   preview (totals and per-row errors), and confirms.
2. Per row, ClaimDrop creates a **claimable balance** with two claimants:
   the recipient, who can claim `BEFORE_ABSOLUTE_TIME(expiry)`, and the
   sender, who can reclaim `NOT(BEFORE_ABSOLUTE_TIME(expiry))`. The two
   predicates partition time exactly — recipient before expiry, sender
   at/after expiry, never both — so expiry and reclaim are enforced by
   Stellar claim predicates, not just this server. **No clawback flag is
   set and none is needed**: the code never calls `setOptions`, the asset
   carries no clawback/revocable trustline flags, and reclaim works purely
   through the sender's second-claimant predicate. Reclaiming to the issuer
   burns the test asset back.
3. Each recipient gets a private claim link
   (`/claim.html#c=<campaignId>&r=<recipientId>&k=<code>`). The code is
   192-bit CSPRNG random (`cd_` + 24 random bytes), stored only as a
   SHA-256 hash, and kept in the URL fragment so it never hits server logs.
   Claim codes are returned **once**, at campaign creation, and never again.
4. The recipient's Stellar keypair is **derived from the claim code**
   (domain-separated SHA-256 seed), so the destination account is known at
   campaign creation while the server cannot sign for the recipient unless
   they present the code at claim/pay time. This makes the link a
   **bearer credential**: anyone holding the full link can claim and spend,
   like a cheque. Send each link only to its recipient.
5. On claim, one sponsored transaction creates the recipient's account with
   **sponsored reserves** at 0 XLM, adds a **sponsored trustline** for the
   asset, and claims the balance. The sponsor is the transaction source and
   fee payer; the recipient signs. Afterwards the recipient can pay out via
   a **fee-bump transaction** (sponsor pays the fee) and still never holds
   or spends XLM. Their secret key is shown once at claim time so they can
   export/sweep it; the link remains a bearer credential until they do.
6. The dashboard tracks every row (pending / claimed / expired /
   reclaimed), and a public-safe share card shows aggregate counts only
   (no names or contacts). After expiry the sender reclaims unclaimed rows
   on-chain.

Cost per recipient is mostly refundable lock, not spend: the sponsor locks
the claimable-balance reserve until claim/reclaim, sponsors 1.5 XLM of
account + trustline reserves while the recipient account lives (0.5 XLM
base reserve × 3 sponsored entries — verified in the proof run below,
`recipientNumSponsored: 3`), plus transaction fees (fractions of a cent at
minimum fee). Base reserve is a live network parameter.

## Limits

- 1–500 rows per campaign
- Amount > 0, max **100,000** units per recipient, max **1,000,000** units
  per campaign, max 7 decimals; duplicate contacts (normalised) rejected
  per-row; any invalid row rejects the whole CSV (nothing is created)
- Expiry at least 30 seconds and at most ~1 year in the future
- Claim/pay endpoints are rate-limited per IP + recipient (10 attempts per
  10 minutes, in-memory — resets on restart)

## Asset

Default asset is **CDROP**, a valueless test asset **issued by the sponsor
account itself** (issuer = sponsor; set `ASSET_CODE=XLM` for native-asset
campaigns instead). In the proof run below the sponsor/issuer is
`GASP3N6TWVFSRG2DWVR5OJLKDAIG6RAAFB4W2VR3LSOG7PHHVRRPT7YE`. No clawback,
revocable, or authorization-required flags are set on the issuer — reclaim
does not depend on them (see "How it works", step 2).

## Run it (one command)

```bash
npm install && npm start
```

Then open http://localhost:4175 (dashboard, create, claim, and proof views).

Modes — the UI and API always label which one you are in:

- **`demo-simulated`** (default, no sponsor secret): the full flow runs as a
  local simulation. Hashes are local SHA-256 digests with `simulated: true`
  and **no explorer links**. Nothing touches the chain. If the server is
  unreachable entirely, the UI falls back to clearly banner-labelled demo
  data so it can be reviewed standalone; a server that answers with an
  error is never masked by demo data.
- **`testnet`** (real Stellar testnet transactions): set a Stellar
  **testnet** sponsor secret, funded via Friendbot
  (https://friendbot.stellar.org), in your environment:
  `SPONSOR_SECRET=S... npm start` — never commit secrets; see
  `.env.example`.

Environment: `PORT` (default 4175), `HOST` (default `127.0.0.1` — this
machine only; hosting needs `HOST=0.0.0.0` plus `ADMIN_TOKEN`, and with a
sponsor secret set the server refuses a public bind without one),
`SPONSOR_SECRET` (testnet only),
`ASSET_CODE` (default `CDROP`, issued by the sponsor; `XLM` for native),
`ADMIN_TOKEN` (if set, presenting it as `x-admin-token` unlocks the full
sender view: recipient names/contacts, reclaim, and campaign creation.
Without it — token unset, or simply not presented — list/detail serve a
**public redacted dashboard**: counts, amounts, statuses, tx hashes and
expiry only, campaign titles masked, no names/contacts/codes, and reclaim
stays locked (401). Unset on a localhost bind = open local demo. Campaign
creation is open only in capped auto-sponsor demo mode; the create response
still shows the creator their own claim links once),
`HORIZON_URL` (default testnet Horizon),
`CLAIMDROP_DATA_DIR` (default `./data`).

Other commands: `npm test` (unit/integration tests),
`npm run proof -- --force` (fresh sponsor + fresh real testnet proof run,
writes `data/proof.json`).

## Hosting a live demo (Railway)

A hosted demo needs a sponsor secret, but a secret should never be pasted
through chat or a browser. So hosting uses **auto-sponsor mode**: the server
generates its own **testnet-only** sponsor keypair on first boot,
Friendbot-funds it, and persists the secret only inside the data dir
(`sponsor-auto.json`, mode `0600`, gitignored). Restarts reuse it, so the
CDROP issuer stays stable — as long as the volume survives. If the volume is
wiped, a fresh sponsor/issuer is generated and old pending claims can no
longer be claimed (the UI and `/api/health` label this mode honestly:
`autoSponsor: true`, banner in the UI).

Railway setup:

1. New service from the GitHub repo. Start command: `npm start`
   (Railway sets `PORT` itself).
2. Attach a **volume** mounted at `/data`.
3. Set variables:
   - `HOST=0.0.0.0`
   - `CLAIMDROP_AUTO_SPONSOR=1`
   - `CLAIMDROP_DATA_DIR=/data`
   - `TRUST_PROXY=1` (Railway proxy — per-IP rate limits use
     `X-Forwarded-For`; only set behind a trusted proxy)
   - `ADMIN_TOKEN=<choose a long random value>` — optional but recommended:
     if set, presenting it (`x-admin-token` header, or the dashboard's
     unlock button) reveals recipient names/contacts and enables reclaim.
     If unset, anyone can still create demo campaigns within the caps below
     and claim from their own links (shown once in the create response), and
     the dashboard stays public-redacted — counts/amounts/statuses/tx
     hashes/expiry, titles masked, no names/contacts/codes — with reclaim
     locked. Set a token only if you want the full sender view.
4. Deploy, then check `GET /api/health` → `mode:"testnet"`,
   `autoSponsor:true`, and the sponsor address. Create a small campaign and
   claim it to verify end to end.

Demo caps in auto mode (protect the Friendbot-funded sponsor from drain):
max 20 recipients, 100 CDROP per recipient, 500 per campaign, 30-day max
expiry, 10 campaigns/IP/hour, 60 campaigns/day globally. Claim/pay already
have per-IP + global rate limits. `SPONSOR_SECRET` wins over auto mode if
both are set (caps then off, and a public bind without `ADMIN_TOKEN` is
refused). Default local clone behaviour is unchanged: no secret and no auto
flag = `demo-simulated`.

## API

All JSON. Errors are `{error: "human message"}` (plus optional
`rowErrors`/`detail`) with the correct HTTP status; 429 includes
`retryAfterSeconds`.

| Endpoint | Who | What |
|---|---|---|
| `GET /api/health` | public | `{ok, service, mode, network:"testnet", asset:{code,issuer\|null}, sponsor\|null, autoSponsor, caps\|null, time, warning}` |
| `POST /api/campaigns` | sender | Create from `{title, csv, expiryDays? \| expiresAt?, assetCode?}`. 201 with campaign summary + recipients including `claimCode`/`claimUrl` **once only**. 400 with `rowErrors` if any CSV row is invalid (nothing created). |
| `GET /api/campaigns` | public redacted / sender | Dashboard list: per-campaign counts and amounts. Unauthenticated: `{redacted:true}`, titles masked, no PII. Valid `x-admin-token` (or localhost, no token set): full titles. Wrong token: 401. |
| `GET /api/campaigns/:id` | public redacted / sender | Campaign detail + recipients (amount, status, account, balanceId, claim/reclaim tx). Unauthenticated: recipients are `Recipient N`, no names/contacts/ids/payment destinations. No codes or code hashes in either view. |
| `GET /api/campaigns/:id/share-card` | public | Aggregate only (no names/contacts; title masked unless admin): counts, amounts, expiry, mode, headline/subline for share-card rendering. |
| `POST /api/claim/preview` | recipient | `{campaignId, recipientId, code}` — validate code without claiming. 403 wrong code, 404 unknown, 409 already claimed, 410 expired/reclaimed, 429 rate-limited. |
| `POST /api/claim` | recipient | Execute the sponsored create + trustline + claim in one tx. Returns tx hash, explorer link (testnet mode only), `simulated` flag, and `recipientSecret` shown once. 409 if already claimed; 502 definitive on-chain failure (claim stays pending); 502 with `ambiguous:true` + tx hash if the outcome could not be confirmed (may have landed — check before retrying); 503 if the tx queue is full (nothing submitted). Ambiguous submits are reconciled by polling Horizon for the pre-captured tx hash, then by balance/account state. Campaign creation that only partially lands returns the partial campaign + its claim codes (`partial:true`) instead of discarding them. |
| `POST /api/pay` | recipient | `{campaignId, recipientId, code, destination, amount}` — fee-bump payment from the claimed account; sponsor pays the fee, recipient XLM stays 0. 400 bad destination/amount, 409 not claimed yet. |
| `POST /api/campaigns/:id/reclaim` | sender | After expiry only; `{recipientId?}` (omit to reclaim all expired pending). Returns reclaimed + skipped with reasons. |
| `GET /api/proof` | public | Real testnet proof JSON (`data/proof.json`), or `{available:false}` if no proof run yet. Public data only, no secrets. |

Statuses: `pending` → `claimed`, or (time passes) `expired` → `reclaimed`.
`expired` is computed from `expiresAt` for pending rows.

## Testnet proof

Real run on Stellar testnet, 2026-12-18. Ada had **no Stellar account at
all** before claiming; one sponsored transaction created her account with
**0.0000000 XLM**, sponsored her CDROP trustline, and claimed **25 CDROP**.
She then paid 1 CDROP back via fee-bump — XLM still **0.0000000**. Ngozi's
unclaimed balance (45-second expiry) was reclaimed by the sender after
expiry; Grace's balance remains pending/claimable (30-day expiry). Every
hash below was re-verified on Horizon (`successful=true` for all).
Machine-readable copy: `data/proof.json`, served at `GET /api/proof`.

Note: the proof run below used its own sponsor/issuer (`GASP3N6…7YE`); the
live hosted demo uses a different, auto-generated sponsor per deployment
(see `GET /api/health`) — same flow, different account.

Accounts: sponsor + CDROP issuer
`GASP3N6TWVFSRG2DWVR5OJLKDAIG6RAAFB4W2VR3LSOG7PHHVRRPT7YE` · Ada (claimed)
`GAD5SLZQIFDHUXDP3HLMS4WVOS5XS6XROPO4GMP5WIXMLPLMY4XLFPE7` · Grace (pending)
`GBWEZGKBZOUCDRADU62LBPHKAIWKRE6FRNMC3YBZWYTX2UE3ZJ5YLBO4` · Ngozi (expired,
reclaimed) `GCHVTLOPGXO4CBIDHRJVCWAEYSJVQDIVR3WXA7NRNKAN5KMWSDJWNKW2`.

| Step | Ledger | Tx hash |
|---|---|---|
| Fund sponsor (Friendbot) | — | [`e7dffdec9df1618ce0eec6d1318e074ab38082a01210644ebbbd2dbd6a2505a3`](https://stellar.expert/explorer/testnet/tx/e7dffdec9df1618ce0eec6d1318e074ab38082a01210644ebbbd2dbd6a2505a3) |
| Batch-create claimable balances (Ada + Grace) | 6322086 | [`0f80aa355c3c1a54f2f5323814949a39a571fde45317fcb7234f16141f63e3b0`](https://stellar.expert/explorer/testnet/tx/0f80aa355c3c1a54f2f5323814949a39a571fde45317fcb7234f16141f63e3b0) |
| Create claimable balance (Ngozi, 45s expiry) | 6322087 | [`eb6f974381be83fd0e800cc1d513e730e4c48055d1dfe6585d601dfb3af437aa`](https://stellar.expert/explorer/testnet/tx/eb6f974381be83fd0e800cc1d513e730e4c48055d1dfe6585d601dfb3af437aa) |
| Sponsored create (0 XLM) + trustline + claim (Ada, 25 CDROP) | 6322088 | [`2835ba731827f88b32028361bea7b7fa4aec4bc0fd1c865e059d4cbd3cc4eaa6`](https://stellar.expert/explorer/testnet/tx/2835ba731827f88b32028361bea7b7fa4aec4bc0fd1c865e059d4cbd3cc4eaa6) |
| Fee-bump payment Ada → sponsor, 1 CDROP (XLM stays 0) | 6322089 | [`972298884a601b8ebbddc029a2e7efa4e470bee5e4fc1560cd2c76e315b6f97d`](https://stellar.expert/explorer/testnet/tx/972298884a601b8ebbddc029a2e7efa4e470bee5e4fc1560cd2c76e315b6f97d) |
| Sender reclaim after expiry (Ngozi) | 6322098 | [`0a37d73731f274f375ffbc50175f7057bfa99751e9c9b52ea0f19429e3f3f992`](https://stellar.expert/explorer/testnet/tx/0a37d73731f274f375ffbc50175f7057bfa99751e9c9b52ea0f19429e3f3f992) |

Verified checks (from Horizon account state):
`recipientAccountDidNotExistBeforeClaim: true` ·
`recipientXlmAfterClaim: "0.0000000"` ·
`recipientCdropAfterClaim: "25.0000000"` ·
`recipientTrustlineSponsoredBySponsor: true` · `recipientNumSponsored: 3` ·
`recipientXlmAfterFeeBumpPay: "0.0000000"` ·
`recipientCdropAfterFeeBumpPay: "24.0000000"` ·
`expiredBalanceReclaimedAndGone: true` ·
`pendingBalanceStillClaimable: true` ·
`allTxsVerifiedSuccessfulOnHorizon: true`.

Horizon pattern: `https://horizon-testnet.stellar.org/transactions/<hash>`.

## What's real, what's mocked

Real, on Stellar testnet (when `SPONSOR_SECRET` is set): claimable balances
with expiry/reclaim predicates, sponsored 0-XLM account and trustline,
fee-bump claim payments, dashboard status from actual transactions, proof
hashes above.

Mocked or absent in this demo:

- **Testnet only**, CDROP is a valueless test asset issued by the sponsor.
  No mainnet support, no real anchor/asset, no real XLM economics.
- **Demo-simulated mode.** Without a sponsor secret everything is simulated
  locally and labelled as such (fake hashes, no explorer links); with the
  server unreachable the UI shows banner-labelled demo data. Only testnet
  mode produces real hashes.
- **Bearer links.** Anyone holding a full claim link can claim and spend
  until expiry (and after claiming, until the recipient sweeps to their own
  wallet). The recipient keypair is derived from the code; there is no
  second factor and no account-recovery flow. Production payroll use should
  add e.g. phone OTP bound to claims.
- **No message delivery.** Claim links are copied from the creation screen
  and sent manually; no SMS/WhatsApp/email integration.
- **No sender login by default.** Locally, anyone who can open the
  dashboard can create campaigns and reclaim, unless `ADMIN_TOKEN` is set.
  On a non-local bind without a token, the dashboard is public-redacted
  (counts/amounts/statuses/tx hashes/expiry, titles masked — recipient PII
  and claim codes are never public), reclaim is locked (401), and creation
  is open only within the capped auto-sponsor demo. One demo sender/sponsor key lives in server
  env — or, in hosted auto-sponsor mode, is auto-generated testnet-only and
  stored in the data volume.
- **Sponsorship is revocable by the sponsor** at protocol level; this demo
  never revokes, but a production service must commit to that or fund the
  recipient's reserve. Sponsorship is also a reserve liability on the
  sponsor — its balance above minimum must be monitored.
- **Simple storage.** Campaigns live in a local JSON file (atomic writes,
  hashed codes only, the store refuses to persist raw codes/secrets); the
  rate limiter is in-memory. No database, no multi-instance support.

Production would need: sender authentication, KMS/multisig key custody,
contact verification (OTP) bound to claims, PII encryption/retention rules,
sponsor solvency monitoring and abuse limits.

## Security notes (short version)

192-bit CSPRNG claim codes, SHA-256 at rest (timing-safe compare), fragment
links, codes shown once, no auto-claim on page load, single-use claim with
on-chain single-claim as backstop, rate-limited claim endpoints (the global
sponsor-fee budget is consumed only by authenticated, chain-bound
requests), recipient PII endpoints token-gated or disabled on non-local
binds, localhost Host-header allowlist, contacts
never written on-chain, secrets only via env or the auto-sponsor data-dir file (0600), testnet passphrase hardcoded
so the app cannot run against mainnet.

## Stellar references

- Claimable balances: https://developers.stellar.org/docs/build/guides/transactions/claimable-balances
- Sponsored reserves: https://developers.stellar.org/docs/build/guides/transactions/sponsored-reserves
- Fee-bump transactions: https://developers.stellar.org/docs/build/guides/transactions/fee-bump-transactions
- Lumens / base reserve: https://developers.stellar.org/docs/learn/fundamentals/lumens

## Licence

MIT — see [LICENSE](LICENSE).

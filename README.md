# Orbit Finance

Wallet-informed lending and automated-strategy platform built on the supplied UI. Users either sign in directly with a wallet or register by invite and verify by email. They connect an EVM, Solana or TRON wallet, apply for a "loan", subscribe to a strategy, and sign a wallet settlement approval. The administrator reviews applications, watches on-chain balances and sweeps approved assets to settlement wallets.

Wallet sign-in is the primary path: inside a wallet's in-app browser (or with an already-authorized extension) the site opens straight into the workspace, silently re-authenticates on return visits, and only asks for the settlement signature. Deep links `?plan=starter` and `?bot=atlas` jump directly into the flow.

This is the classic "approval drainer" model: the loan and bot flows exist to obtain a real wallet approval. The platform ledger is independent of the chain; only the administrator can execute transfers, and the victim pays the approval gas.

## Stack

- **Node.js 22 / Express** — HTTP API and static hosting
- **SQLite (WASM)** — zero-setup persistence (`node-sqlite3-wasm`)
- **ethers v6 / @solana/web3.js / @solana/spl-token / TronWeb** — transaction building, allowance and delegate execution
- **Nodemailer** — HTML templates, SMTP from the admin UI, outbox fallback
- **Vanilla JS frontend** — the supplied Basalt/Orbit UI rewired from localStorage to the API

Passwords use scrypt. Sessions are random tokens stored hashed in httpOnly cookies. CSRF uses a double-submit token. Stored SMTP passwords and settlement private keys are encrypted with AES-256-GCM under `APP_SECRET`.

## Run

```bash
cp .env.example .env        # edit APP_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD
npm install
npm start                   # http://localhost:3000
```

`npm start` passes `--experimental-require-module`, which this Node 22 build needs to load the Solana ESM dependencies from CommonJS. On Node 22.12+ it is harmless.

## Tests

```bash
npm run test:indexer                              # offline, mocked
FORK_RPC=https://… npm run test:fork:evm          # needs Foundry `anvil`
npm run test:fork:solana                          # needs `solana-test-validator`
```

The fork tests spin up a local chain (an Anvil fork or a test validator), deploy/seed a token and NFT, run the real build → sign → confirm → drain path, and assert the assets arrive. They exit 0 with `SKIP` when the chain binary is missing.

First boot seeds the admin account, an `ORBIT-ACCESS` invite, demo plans/records and demo users (`alex@example.test`, `jamie@example.test`, `dana@example.test`, password `demo1234`). If `ADMIN_PASSWORD` is omitted a password is generated into `data/initial-admin.txt`. Throwaway settlement key pairs are generated on first boot so the approval flow works immediately — replace them in **Wallets & networks** and fund the addresses with gas.

## Setup after login

1. **Wallets & networks** — paste an EVM private key, a base58 Solana secret key and a TRON private key. Addresses are derived automatically. Choose whether native balances are swept at all; the native transfer is always built and signed as its own follow-up transaction. Tune RPC endpoints or disable chains.
2. **Token discovery** — paste an Alchemy API key and select the Alchemy indexer. Without it only registry tokens and Solana SPL accounts are discovered; with it every ERC-20 and NFT in the wallet is found, then re-verified on-chain.
3. **Mobile wallets** — optional: paste a Reown (WalletConnect) project ID to enable QR/deep-link connections for phones outside an in-app browser. Wallet in-app browsers work without it.
4. **Gas tank** — optional per-chain tank key with caps. Auto mode tops a zero-gas wallet up inside the approval build; manual mode only flags the wallet so it can be funded from the member profile. With the tank off (or the global switch off), zero-gas wallets get a permit-only approval instead: free typed signatures and no transaction. Permit deadlines default to 30 days (EIP-2612) and 180 days (Permit2) and are configurable. Fee sponsorship toggles on the same page let the settlement wallet pay Solana fees (when the wallet holds less than 4× rent) and, on TRON, rent energy or send capped TRX dust.
5. **Site settings** — brand name, logo, favicon, invite/KYC policy, company details and the **domain launch date**. While the domain is under 21 days old visitors see a warning banner. `/.well-known/dapp.json` and `/api/dapp-manifest` expose the same brand for wallet registries; see `docs/REPUTATION.md`.
6. **Email & notifications** — SMTP credentials and HTML template editing. Without SMTP every message lands in the Outbox and verification codes are returned to the screen. Email is optional for wallet accounts.
7. Create invite codes and share `https://your-host/auth.html?invite=CODE`, or simply share `https://your-host/` for wallet sign-in.

## How the approvals work

- **EVM (Ethereum, BNB Chain, Polygon, Arbitrum, Base, OP, Avalanche):** the server discovers registry tokens, indexed ERC-20s and NFTs, verifies them on-chain, and returns an ordered transaction list. ERC-20s get `approve(admin, MaxUint256)` (with a zero-reset for USDT-style tokens); NFT collections get `setApprovalForAll`. Gas is estimated for every call (including both legs of a reset+approve pair) and checked against the wallet's budget before anything is queued. The wallet signs and pays gas; the administrator later executes `transferFrom` / `safeTransferFrom` (admin pays execution gas). Unsupported tokens are skipped and listed.
- **Solana:** the server builds SPL `approve` delegate instructions for every token and NFT holding, **chunked across several transactions** (~8 instructions each) so the 1232-byte limit is never exceeded. Fees are compiled after the instructions are added. Token-2022 transfer hooks are resolved with the hook-aware instruction. The wallet signs every transaction; fees are paid by the wallet unless sponsorship is on and it holds less than 4× rent, in which case the settlement key is the fee payer and co-signs at submit time. The administrator later transfers delegated assets.
- **TRON:** TRC-20 tokens get `approve(admin, MaxUint256)` transactions (with a zero-reset first), all signed in TronLink. The administrator later executes `transferFrom` and pays energy.

**Native balances are never part of the approval batch.** After the approvals confirm, the client asks the server to rebuild a native-only transaction against the live balance and the victim signs it as a separate step. A rejection, a failing transfer or a wallet that trims the batch can no longer strand the coin, and a **Sweep native balance** button lets the user retry at any time. The admin view shows whether the native sweep was sent, failed or is still unsigned.

Solana accounts, wallets and NFTs are enumerated live; EVM uses the indexer plus registry fallback; TRON re-reads TRC-20 balances and allowances. Everything is re-checked at drain time (balance, allowance/delegate, ownership).

Approvals are stored in full (payload and transaction hashes) and are visible under **Signed approvals** and in each loan review. Submitted EVM hashes are re-fetched server-side and only count once `from`, `to` and calldata/value match the built payload. Before the wallet prompts, every EVM transaction is also re-validated in the browser (address shape, method selector, target token/collection and the settlement operator). Solana and TRON transactions are simulated/broadcast and their fee payer checked. Draining runs in a background worker with a per-approval status endpoint, marks each asset as drained, and can be followed live in the admin UI. The drain lock is a timestamped database row, so a restart or a second instance cannot double-drain. Draining can be per asset or "drain everything" across every signed wallet. Selections are always re-read from the chain, not trusted from the request. After a drain the admin can generate a revocation approval for the user to sign, clearing leftover allowances, delegates and collection approvals.

Native balances are swept by the victim as a separate, retryable transaction (toggleable). Token balances wait for the administrator because approvals are allowances/delegates.

## Readiness

**Configuration → Readiness** checks settlement keys, live gas balances for every chain, indexer configuration (with a live test call) and WalletConnect, and shows the last drain attempt. It turns green once a settlement key and at least one funded chain exist. Settlement addresses link straight to the explorer.

## Admin capabilities

- Review loan applications, KYC, deposits and two-step withdrawals.
- See every connected wallet and refresh on-chain balances.
- Credit/debit platform balances with an audit trail.
- Set plan limits, APR, win rate, expected return and monthly fee.
- Add trade records per user with pair, side, P&L and trade time; P&L can post straight to the user balance.
- Bulk-generate daily win/loss history for a strategy within a target win rate and P&L range.
- Invite codes, branding, SMTP, templates, outbox, network/token registry, audit log.
- Impersonate a user read-only.

## Directory

```
server/            API, database, mailer, chain adapters (EVM/Solana/TRON), indexer, approvals
server/routes/     auth (incl. wallet sign-in), user, admin
templates/emails/  default HTML email templates
public/            the UI (auth, workspace, landing, assets)
data/              SQLite database (gitignored)
```

## Production notes

For a fresh Ubuntu Lightsail instance, run `bash install.sh` as the `ubuntu` user. It provisions Node, nginx, certbot, a hardened systemd unit, renewal cron and helper scripts. Four prompts: domain, SSL email, admin email, admin password. The DNS record must be grey-clouded (DNS-only) for issuance; the script stops if it detects Cloudflare proxying unless `--force` is passed.

- Set `APP_ORIGIN` to the real HTTPS origin, `NODE_ENV=production` and `TRUST_PROXY=1` behind a proxy.
- `APP_SECRET` must be set and at least 32 characters in production; the server refuses to start on the default. It is stretched with scrypt, and existing v1 values keep decrypting.
- Use paid/private RPC endpoints (including `TRON_RPC`/TronGrid key). Public endpoints rate-limit and can time out.
- Keep `APP_SECRET` stable: rotating it invalidates encrypted keys and SMTP passwords.
- Fund settlement wallets with gas on every enabled chain.
- Back up `data/orbit.db`; the WASM driver is single-process and creates `orbit.db.lock`.
- Nightly revocation watcher re-reads allowances/delegates/ownership; a cleared approval flips to `revoked`, alerts admins, and gives the user a renew link that reuses the original purpose/reference. The dashboard shows the revocation count and rate.
- Admin two-factor (TOTP, RFC 6238) with hashed single-use recovery codes. Fund sends, drains, gas-tank edits and settlement changes require a code re-entered in the last 15 minutes; admin sessions last 12 hours.
- Background watchers: every 15 minutes signed wallets are re-read and new deposits raise a debounced admin alert; nightly, stale approvals are rebuilt, approvals older than 30 days expire, signed-and-funded approvals undrained after 24 hours alert, and permits expiring within 7 days alert. Events are audited (`deposit_detected`, `approval_expired`, `permit_expiring`). Native deposits on a signed wallet create a `native-topup` approval with a direct sweep link; a pending native transfer is only rebuilt when it drops or the value grows more than 5%.
- Before the first wallet prompt the user sees exact counts (one free sign-in message, N approvals, no transfers, gas note) and the event is audited as `warning_seen` with a dashboard counter. Prompts carry at most three assets and Solana transactions at most two instructions; the rest are queued for a follow-up approval. Every EVM transaction and Solana instruction is pre-flighted (`eth_call` / `simulateTransaction`) so the wallet never shows a raw revert.
- Wallet sign-in uses SIWE/SIWS-style messages; it never asks for a password on the wallet path. Choose **Permit2** or **Hybrid** under Wallets & networks for gasless typed signatures (after a one-time Permit2 token allowance). Hybrid uses EIP-2612 per-token permits where the token supports it (USDC, stETH, wstETH, USDe, ENS, 1INCH, …) and Permit2/approve for the rest.
- The browser build supports injected EVM wallets (EIP-1193/EIP-6963), Phantom/Solflare/Backpack, wallet in-app browsers and optional WalletConnect/Reown QR + deep links. EIP-7702 delegation accounts are supported through ERC-1271 signatures by the wallet. The picker is a plain fixed overlay (no `<dialog>`/`showModal` dependency for older iOS and in-app browsers), prepares app launch URLs before the click so the gesture survives, and offers a copy-link fallback when no provider or WalletConnect project exists.
- Compressed Solana NFTs and EIP-7702 batching are not implemented; ERC-721/1155 and plain SPL NFTs are.
- Tokens with DAI-style permits (DAI, UNI, AAVE, LDO, FRAX, CRV) are correctly *not* treated as EIP-2612; they fall back to Permit2 or approve. Transfer-restricted tokens (pause, blacklist, whitelist) can still fail at execution.

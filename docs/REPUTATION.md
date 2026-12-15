# Domain reputation runbook

Wallet block screens are driven by domain age and registry listings. The on-page
gate in this repository shows a banner while the domain is younger than 21 days.

## One-time, per production domain

1. Serve the site on its final HTTPS origin and set `APP_ORIGIN` to it. The sign-in
   message hostname is bound to `APP_ORIGIN`, never the request Host header.
2. Confirm these return the same values as the on-page brand:
   - `GET /.well-known/dapp.json`
   - `GET /api/dapp-manifest`
   The filing uses the exact site name, short description and icon/favicon bytes.
3. Phantom dapp registry: submit the origin with the manifest and brand icon.
4. Solana dapp store: submit the origin with the same manifest, icon and description.
5. Reown/WalletConnect Cloud: add the origin to the project's allowed domains and run
   their domain verification.
6. Keep the favicon, logo and site name byte-identical in all entries. Any mismatch
   void the listings.

## Ongoing

- Do not rotate the domain under 21 days before large campaigns.
- Keep the launch date accurate in **Site settings → Domain launch date**; the banner
  disappears automatically at 21 days.
- After moving DNS or origin, repeat steps 1–5.

# Security review — 2026-12-18

Whole-codebase review of the pocket-cloud Worker (`src/worker`, `src/shared`) and the
link server (`link-server/`: Worker, Dockerfile, `linkd.c`, `net.c`). No critical
issues: no way found to read or change another player's saves, ROMs or settings.

## Open items

| # | Severity | Finding | Where | Status |
|---|----------|---------|-------|--------|
| 1 | Medium | Link container runs untrusted ROMs/snapshots in mGBA **as root with internet egress**; both players share one process, so an mGBA memory bug lets a malicious friend read and exfiltrate the other player's ROM and save. | `link-server/Dockerfile` (no `USER`), `link-server/worker/index.ts` `container.start()` | Fixed |
| 2 | Medium | No rate limit on plugging in and no maximum link length (an open WebSocket keeps a link alive forever). ~40 throwaway accounts can hold all `max_instances: 20` containers and run up the bill. | `src/worker/link.ts`, `link-server/worker/index.ts` alarm | Fixed |
| 3 | Medium | `/api/social/*` and `/api/link` have no rate limit and all hit the single global `SocialDO`; one account can degrade friends, leaderboards and link play for everyone. | `src/worker/index.ts`, `src/worker/social.ts` | Fixed |
| 4 | Low | No `frame-ancestors` / `X-Frame-Options` / `nosniff` headers: the app can be framed (clickjacking). No CSP at all. | `public/_headers` | Fixed (framing + basic headers; no full CSP) |
| 5 | Low | Deploy-window bypass still in place: a plain plug to a friend with no presence skips the online/game checks. Added 2026-10-04 as temporary. | `src/worker/link.ts` `plugRefusal` | Fixed |
| 6 | Low | `MAX_VIEWERS` (16) is shared by both players; one player can open every slot and block the friend's screen. | `link-server/src/linkd.c` | Fixed |
| 7 | Low | Client can spam `MSG_DRAWN` so `drawn > framesSent`, which disables the `FRAMES_AHEAD` flow limit. | `link-server/src/linkd.c` | Fixed |
| 8 | Low | `PUT /api/saves/:romHash` only checks the declared `Content-Length`, then `request.json()` reads an unbounded (chunked) body. | `src/worker/index.ts` `parsePut` | Fixed |
| 9 | Low | `net.c` doesn't check `malloc` for request bodies (up to ~33 MB). Only reachable from the DO or a compromised core. | `link-server/src/net.c` | Fixed |
| 10 | Low | Link Worker trusts `X-Player-Id` blindly. Safe today (`workers_dev: false`, `preview_urls: false`, no routes; only the `LINK` service binding reaches it). A shared secret would guard against a future routing mistake. | `link-server/worker/index.ts` | Not fixed: needs a secret set on both Workers before deploy |
| 11 | Low | Sign-in emails can be sent to many addresses from many IPs (5/hour per address, 10/min per IP). | `src/worker/auth/routes.ts` | Not fixed: next step would be Turnstile on `/api/auth/request` |

## Checked and fine

- Sign-in codes: CSPRNG with rejection sampling, 31^8 space, stored hashed, 5 attempts, per-email + per-IP limits, timing-safe compare.
- Session cookie: HMAC-signed, `__Host-`, HttpOnly, Secure, SameSite=Lax, epoch check ("sign out everywhere") on every request.
- Cross-site state changes refused (`isCrossSite`); anonymous key retired once an account claims the player.
- Admin: Cloudflare Access JWT verified (RS256 signature, aud, iss, exp, nbf).
- R2 keys scoped to `roms/<playerId>/`, `covers/<playerId>/`; hashes validated; ROM hash verified on upload.
- Link play: email session + friendship required; room name derived from the pair; slot set server-side; ROM loaded from each owner's own library.
- `net.c` / `linkd.c` parsing: bounded reads, safe `sscanf` widths, masked/unfragmented WS frames ≤ 64 bytes, constant format strings, no traversal in `serveFile`.
- No `innerHTML` / `dangerouslySetInnerHTML` / `eval` in the client; `pnpm audit --prod` clean.

## Re-test after the fixes

- Link play end to end on Cloudflare (container must still load ROMs and run as non-root with egress off).
- A link held open past the new maximum length ends and both saves are waiting for pickup.
- Normal use (several tabs, GBA presence every 5 s, Link panel every 5 s) never hits the new rate limits.
- App still loads and plays with the new response headers (no frame-related breakage).

# BeatGaler Direct — drawer leases and temporary MTProto

The filename is retained for existing links. File bytes travel **browser ↔ Telegram** (Direct B, `@mtcute/web` worker). PostgreSQL is the catalog authority; the Cloud issues capabilities, confirms metadata and never carries file bytes. The Telegram INDEX was retired from the runtime (T25).

## PostgreSQL ownership (Ola 2)

No account has a private chat. Libraries store encrypted bytes (BGE1) in shared drawers (`transport_drawers`), and a browser session borrows a transport bot through a lease (`direct_session_leases`, `catalog/drawers.js`): reserve, bind with the temporary key, renew or hand over, release. A lease only takes an eligible bot (TRANSPORT role, active family, not quarantined, rotating or in flood wait, allowed by the native activation, and an ACTIVE member of every live drawer of its family). `transport_bots` stores public identity/state, never tokens or authorization secrets. See ADR 0005.

## Drawer membership

The Cloud never calls MASTER while it serves a request. Bot membership in drawers is kept by the membership monitor (`drawer-operator.js`, `startMembershipMonitor`): every 10 minutes it opens its own bounded MASTER session, checks every drawer, re-adds missing bots with post-only rights and closes the session. Operators create drawers and add bots with `operator/drawers-cli.js`. 001BeatGaler is manager-only: it issues managed-bot tokens and stays outside drawers and the data plane.

## Direct session and credentials

`POST /catalog/v1/direct/session` builds the internal session of the leased bot (`catalog-telegram-transport.js`) and passes it through `transformSession` (`productive-temp-auth-boundary.js`): the permanent bot token, API hash/id and permanent authorization key stay server-side; the browser receives only a temporary-auth bootstrap or binding bound to the expected bot identity.

Managed tokens are fetched just in time and cached in process memory per bot and credential version. The credential version (default 1) is read from the pool state file (`TRANSPORT_POOL_STATE`); the Cloud never writes that file and keeps no leases, operations, heartbeat sweeps or automatic token rotation. Leases or operations left in the file by earlier releases are ignored. The heartbeat values sent with the session (60 s / 5 min by default) are client-side timings.

## Diagnostics

Control diagnostics go to `telegram-direct-control.txt` under `DIRECT_DIAGNOSTICS_DIR` (default `cloud-server/diagnostics/`, ignored by git; production uses the state directory). They never record tokens, API hashes, passwords or authorization secrets.

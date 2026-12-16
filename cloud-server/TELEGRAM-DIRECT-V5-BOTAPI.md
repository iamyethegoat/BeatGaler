# BeatGaler Direct — persistent bot assignment and temporary MTProto

The filename is retained for existing links. File bytes travel **browser ↔ Telegram** (Direct B, `@mtcute/web` worker). PostgreSQL is the catalog authority; the Cloud issues capabilities, confirms metadata and never carries file bytes. The Telegram INDEX was retired from the runtime (T25).

## PostgreSQL ownership

PostgreSQL owns `vaults.transport_bot_id` (`direct-vault-assignment.js`). Migration `0010_persistent_transport_assignment.sql` keeps it nullable and performs no bulk assignment. The first access of a vault assigns only that vault, choosing the fewest persistent vaults per eligible bot with a deterministic bot-ID tie, under the two-integer assignment lock `(3, 0)`. Existing ownership never changes automatically, including when its bot is missing, quarantined or rotating: those cases fail on the assigned bot without fallback. `transport_bots` stores public identity/state, never tokens or authorization secrets.

## Membership lifecycle

- `pending`: the assignment exists but provisioning has not completed. MASTER invites/promotes that same bot (`inviteAndPromote`: no pin, edit or delete rights) and verifies participant state; the bot must then observe the exact vault through Bot API `getChat` before `ready` is published.
- `ready`: the catalog uses the assigned bot without MASTER.
- `repair`: provisioning of the same assigned bot is retried; it returns to `ready` only after successful verification.

Provisioning holds a PostgreSQL session advisory lock per vault (`postgres-external-wait.js`), never an open SQL transaction around Telegram calls. USER_ALREADY_PARTICIPANT continues into promotion; other failures are not swallowed. Vault decommission (kick/unban) does not exist. 001BeatGaler is manager-only: it issues managed-bot tokens and stays outside user vaults and the data plane.

## Direct session and credentials

`POST /catalog/v1/direct/session` builds the internal session of the assigned bot (`catalog-telegram-transport.js`) and passes it through `transformSession` (`productive-temp-auth-boundary.js`): the permanent bot token, API hash/id and permanent authorization key stay server-side; the browser receives only a temporary-auth bootstrap or binding bound to the expected bot identity.

Managed tokens are fetched just in time and cached in process memory per bot and credential version. The credential version (default 1) is read from the pool state file (`TRANSPORT_POOL_STATE`); the Cloud never writes that file and keeps no leases, operations, heartbeat sweeps or automatic token rotation. Leases or operations left in the file by earlier releases are ignored. The heartbeat values sent with the session (60 s / 5 min by default) are client-side timings.

## Diagnostics

Control diagnostics go to `telegram-direct-control.txt` under `DIRECT_DIAGNOSTICS_DIR` (default `cloud-server/diagnostics/`, ignored by git; production uses the state directory). They never record tokens, API hashes, passwords or authorization secrets.

# Server Auto-Kick (GitHub Actions)

Runs P Manager's auto-kick on GitHub's servers — no phone needed,
no battery drain, no background-service kills.

## How it works

1. **Schedule** — GitHub Actions cron `7,22,37,52 * * * *`
   (every 15 minutes). Each run installs Playwright/Chromium fresh,
   so the server start is delayed several minutes; real spacing
   between finished runs is about 11 minutes. A 10-minute exact
   interval is not possible on GitHub Actions — an 8-minute cron
   spacing would land near 10–11 minutes real, with a concurrency
   guard to stop runs overlapping.
2. **Login** — Playwright opens the Ruijie CAS login page and logs
   in fresh every run (no session reuse), capturing SSO cookies.
3. **Multi-account** — accounts PrayThein and HtunNaing run
   separately in the same workflow (secrets `RUIJIE_ACCOUNTS`).
4. **Voucher check** — Cloud Open API fetches all vouchers.
   Spent = `status == "2"` AND (`usedQuota >= quota` OR
   `usedTime >= timePeriod`).
5. **Kick** — for each spent voucher, its portal session is
   disconnected via `/samTransfer/kick/user/offline` (the same
   disconnect as the Clients page in the app).
   **Limitation: one session per code is kicked** — if a code has
   duplicate/old sessions, the extras can remain.
6. **Foreign codes** — logic exists to kick sessions whose code is
   not in the voucher list, but `kick_foreign: false` in
   `config.json` keeps it OFF.
7. **On/off** — `config.json` `enabled` flag controls the whole
   job. The app reads this real flag; ON is only shown when the
   server config truly says enabled.
8. **Last run** — results are written to `last-run.json` and
   committed; the app reads that file for status.

## Duplicate sessions (idle cleanup enabled 27/12/2026)

The run logs `duplicate_candidates_dryrun` (codes with sessions on
2+ MACs — rotating one code between devices leaves old sessions
behind). After dry-run candidates were cross-checked against PC
logger traffic (old sessions idle, newest active), Sir approved
enabling cleanup: `kick_duplicate_idle: true` in `config.json`
(set it false to disable; master `enabled` still controls all).

Exact rule: an older duplicate is kicked only when provably old —
session start >=30 minutes before the newest session start, or
(auth records expose no time fields) the same older session id has
been observed as a duplicate, with a newer session present, across
runs spanning >=30 minutes (state in `last-run.json`
`duplicate_state`). Results log in `duplicate_kicked` /
`total_duplicate_kicked`. Kick failure is logged only, never blocked.

Safety rules:

- Never kick the newest/active session, never kick a code's only
  session, and never kick Unlimited codes (incl. 6388830) — a
  1Month unlimited card must stay online the whole month; forcing
  code re-entry is not acceptable.
- Only an old, idle duplicate may be cleared, and only when a
  newer device is actively using the same code.
- Seamless Online is set to **Always**, so a cleared old device
  reconnects automatically without re-typing the code.
- Some devices cannot be kicked (only blocked). Those are left
  alone and logged — auto-blocking is not used.

## Setup (one time)

### 1. Files in the repo

```
autokick-server/autokick.py
autokick-server/config.json
.github/workflows/autokick.yml
```

### 2. Secrets

Repo → **Settings → Secrets and variables → Actions**:

| Name | Value |
|------|-------|
| `RUIJIE_EMAIL` | Ruijie Cloud login email |
| `RUIJIE_PASSWORD` | Ruijie Cloud login password |
| `RUIJIE_APPID` | Cloud Open API App ID |
| `RUIJIE_SECRET` | Cloud Open API App Secret |
| `RUIJIE_GROUP_ID` | Project/Group ID |
| `RUIJIE_ACCOUNTS` | Multi-account list (PrayThein + HtunNaing) |

### 3. Test

Repo → **Actions** → **Server Auto-Kick** → **Run workflow**.
Check the log for `SSO session alive`, voucher count, `KICKED`.

## Notes

- Public repos get unlimited Actions minutes free.
- If SSO login fails (captcha etc.), the run exits with an
  error — check the Actions log.
- The phone app's auto-kick can stay on as backup, or be off.

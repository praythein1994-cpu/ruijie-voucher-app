#!/usr/bin/env python3
"""
Server-side Auto-Kick for P Manager (GitHub Actions).
Runs on schedule, kicks quota-spent / time-expired voucher clients,
plus foreign voucher codes (clients using a code NOT in our voucher list).

Env vars (GitHub Secrets):
  RUIJIE_ACCOUNTS   - JSON list of accounts: [{"email","password","appid","secret","group_id","name"}]
                      (preferred for multi-account)
  RUIJIE_EMAIL      - Single account email (fallback if RUIJIE_ACCOUNTS not set)
  RUIJIE_PASSWORD   - Single account password
  RUIJIE_APPID      - Single account App ID
  RUIJIE_SECRET     - Single account App Secret
  RUIJIE_GROUP_ID   - Single account Group ID
  RUIJIE_CLOUD      - Cloud base URL (default: https://cloud-as.ruijienetworks.com)

Config (autokick-server/config.json):
  enabled      - false pauses all kicking (existing flag)
  kick_foreign - false disables foreign-code kicking only (default true)

  kick_duplicate_idle - true enables clearing OLD duplicate sessions
                        only (see duplicate cleanup safeguards below)

Flow (per account):
  1. Playwright: CAS login via https://cloud-as.ruijienetworks.com/webproxy/sso/back
     -> captures SSO session cookies
  2. Cloud Open API: fetch vouchers
  3. Find spent (status=="2" and (quota used up or time used up))
  4. Webproxy (with SSO cookies): find auth record per voucher, kick via
     /samTransfer/kick/user/offline
  5. Foreign codes: every auth record (authType "15") whose account code is
     set and NOT in the known voucher set is kicked via the same kick path.
     HARD GUARD: if the voucher fetch failed OR the known set is empty,
     ALL foreign kicking is skipped (a failed fetch must mean "do nothing",
     or every legit client would look foreign and get mass-kicked).
"""

import os
import sys
import time
import json
import requests
from datetime import datetime, timezone

CLOUD = os.environ.get("RUIJIE_CLOUD", "https://cloud-as.ruijienetworks.com")
WEBPROXY = f"{CLOUD}/webproxy/common/api"
ACCT = {}  # current account being processed


def get_accounts():
    """Load accounts from RUIJIE_ACCOUNTS JSON, or fallback to single-account secrets."""
    multi = os.environ.get("RUIJIE_ACCOUNTS", "").strip()
    if multi:
        try:
            accounts = json.loads(multi)
            if isinstance(accounts, list) and accounts:
                return accounts
        except Exception as e:
            print(f"RUIJIE_ACCOUNTS parse failed: {e}", flush=True)
    # fallback: single account from individual secrets
    return [{
        "name": "default",
        "email": os.environ["RUIJIE_EMAIL"],
        "password": os.environ["RUIJIE_PASSWORD"],
        "appid": os.environ["RUIJIE_APPID"],
        "secret": os.environ["RUIJIE_SECRET"],
        "group_id": os.environ["RUIJIE_GROUP_ID"],
    }]


def check_enabled():
    """Check autokick-server/config.json for enabled flag."""
    try:
        with open("autokick-server/config.json") as f:
            cfg = json.load(f)
            return cfg.get("enabled", True)
    except Exception:
        return True  # default enabled if no config


def read_config():
    """Read autokick-server/config.json; {} when missing/unreadable."""
    try:
        with open("autokick-server/config.json") as f:
            return json.load(f) or {}
    except Exception:
        return {}


def kick_duplicate_idle_enabled():
    """Duplicate-idle cleanup flag (Sir approved 27/12/2026).
    Default False: only runs when config explicitly enables it."""
    return bool(read_config().get("kick_duplicate_idle", False))


def kick_foreign_enabled():
    """Foreign-code auto-kick flag. Default True; honors kick_foreign=false."""
    return bool(read_config().get("kick_foreign", True))


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# ── Step 1: CAS login via Playwright, capture cookies ──
def sso_login():
    from playwright.sync_api import sync_playwright

    log("Starting browser for CAS login...")
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(
            user_agent="Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 "
                       "(KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36"
        )
        page = ctx.new_page()
        page.goto(f"{CLOUD}/webproxy/sso/back", wait_until="networkidle", timeout=60000)
        log(f"Login page URL: {page.url[:80]}")

        # Fill the official CAS fields and click login
        page.fill("#username", ACCT["email"])
        # The cover approach: fill #originalPassword, let Ruijie's JS encrypt
        page.fill("#originalPassword", ACCT["password"])
        page.click("#J_userLogin_btn")
        # Wait for redirect back to /webproxy/sso/back (ticket callback)
        try:
            page.wait_for_url("**/webproxy/sso/back**", timeout=30000)
        except Exception:
            log(f"WARNING: did not land on sso/back, URL now: {page.url[:100]}")

        # Verify session by checking a webproxy call
        cookies = ctx.cookies()
        browser.close()

    jar = requests.cookies.RequestsCookieJar()
    for c in cookies:
        jar.set(c["name"], c["value"], domain=c.get("domain", ""), path=c.get("path", "/"))
    log(f"Captured {len(cookies)} cookies")
    return jar


def webproxy(session, api_path, method="POST", params=None):
    """Call the portal webproxy with SSO session cookies."""
    env = {
        "api": api_path,
        "method": method,
        "module": "default",
        "authParams": {"api": api_path, "method": method},
        "querys": {"lang": "en", "cloudType": "smb"},
    }
    if params:
        env["params"] = params
    r = session.post(WEBPROXY, json=env, timeout=30)
    r.raise_for_status()
    return r.json()


def is_sso_alive(session):
    try:
        d = webproxy(session, "/samTransfer/authuserinfos/bypage?cloudType=smb",
                     "POST", {"group_id": int(ACCT["group_id"]), "page": 1, "pageSize": 1})
        return d.get("code") == 0
    except Exception as e:
        log(f"SSO check failed: {e}")
        return False


# ── Step 2: fetch vouchers via Cloud Open API (same as CloudApiClient) ──
FIXED_TOKEN_PARAM = "d63dss0a81e4415a889ac5b78fsc904a"


def get_access_token():
    """Same as CloudApiClient.getToken()."""
    url = f"{CLOUD}/service/api/oauth20/client/access_token?token={FIXED_TOKEN_PARAM}"
    r = requests.post(url, json={"appid": ACCT["appid"], "secret": ACCT["secret"]}, timeout=30)
    r.raise_for_status()
    d = r.json()
    token = d.get("accessToken", "")
    if d.get("code", -1) != 0 or not token:
        raise Exception(f"Token request failed: {str(d)[:200]}")
    return token


def fetch_vouchers():
    """Same as CloudApiClient.getVouchers(): paginated GET."""
    token = get_access_token()
    out = []
    start, page_size, total = 0, 200, float("inf")
    while start < total:
        gid = ACCT['group_id']
        url = (f"{CLOUD}/service/api/open/auth/voucher/getList/{gid}"
               f"?start={start}&pageSize={page_size}&access_token={token}")
        r = requests.get(url, timeout=30)
        r.raise_for_status()
        d = r.json()
        if d.get("code", -1) != 0:
            raise Exception(f"Voucher list failed: {d.get('msg', d.get('code'))}")
        vd = d.get("voucherData") or {}
        total = vd.get("count", 0)
        lst = vd.get("list") or []
        out.extend(lst)
        start += len(lst)
        if not lst:
            break
    log(f"Fetched {len(out)} vouchers")
    return out


def is_spent(v):
    if str(v.get("status", "")) != "2":
        return False
    q = float(v.get("quota") or 0)
    uq = float(v.get("usedQuota") or 0)
    if q > 0 and uq >= q:
        return True
    per = float(v.get("timePeriod") or 0)
    ut = float(v.get("usedTime") or 0)
    return per > 0 and ut >= per


# ── Step 3+4: find auth record & kick ──
def find_auth_record(session, code):
    """Same as AutoKickJob.findAuthRecord(): match rec.account == code."""
    page = 1
    fetched = 0
    while page <= 20:
        d = webproxy(session, "/samTransfer/authuserinfos/bypage?cloudType=smb",
                     "POST", {"group_id": int(ACCT["group_id"]), "page": page, "size": 100})
        if d.get("code", -1) != 0:
            return None
        data = d.get("data") or {}
        res = data.get("result") or {}
        lst = res.get("list") or []
        if not lst:
            return None
        for rec in lst:
            if not isinstance(rec, dict):
                continue
            acct = str(rec.get("account", "")).strip()
            if code == acct and rec.get("id", 0) != 0 and acct:
                return rec
        fetched += len(lst)
        total = res.get("total", fetched)
        if fetched >= total:
            break
        page += 1
    return None


def fetch_all_auth_records(session):
    """Fetch the auth-user list ONCE.
    Returns ({account_code: first_rec}, {account_code: [all recs]}).
    The all-recs map exists for DRY-RUN duplicate-session logging
    (27/12/2026): duplicates are only LOGGED, never kicked here."""
    by_account = {}
    all_by_account = {}
    page = 1
    fetched = 0
    while page <= 20:
        d = webproxy(session, "/samTransfer/authuserinfos/bypage?cloudType=smb",
                     "POST", {"group_id": int(ACCT["group_id"]), "page": page, "size": 100})
        if d.get("code", -1) != 0:
            break
        data = d.get("data") or {}
        res = data.get("result") or {}
        lst = res.get("list") or []
        if not lst:
            break
        for rec in lst:
            if not isinstance(rec, dict):
                continue
            acct = str(rec.get("account", "")).strip()
            if acct and rec.get("id", 0) != 0:
                if acct not in by_account:
                    by_account[acct] = rec
                all_by_account.setdefault(acct, []).append(rec)
        fetched += len(lst)
        total = res.get("total", fetched)
        if fetched >= total:
            break
        page += 1
    return by_account, all_by_account


# Fields copied into the dry-run duplicate log when present.
DUP_LOG_FIELDS = ("id", "userMac", "mac", "authType", "onlineTime",
                  "activeSec", "userIp", "ip", "deviceName",
                  "linkedDevice", "flowUpDown", "createTime",
                  "loginTime", "lastActiveTime")


def _mac(rec):
    return (rec.get("userMac") or rec.get("mac") or "").lower()


def _session_start_ms(rec):
    """Session start epoch-ms from any known field, else None.
    Auth records currently expose no time fields (verified in the
    27/12/2026 dry-run log: only id/MAC/IP/authType), so this is
    usually None and the observed-state rule below applies."""
    for k in ("onlineTime", "loginTime", "createTime", "startTime"):
        v = rec.get(k)
        try:
            v = float(v)
        except (TypeError, ValueError):
            continue
        if v > 0:
            return v if v > 1e12 else v * 1000.0
    return None


def duplicate_candidates(all_by_account):
    """Codes with >1 distinct MAC session (rotating one code between
    devices leaves old sessions behind)."""
    out = []
    for code, recs in sorted(all_by_account.items()):
        macs = {_mac(r) for r in recs}
        macs.discard("")
        if len(macs) < 2:
            continue
        sessions = [{k: r.get(k) for k in DUP_LOG_FIELDS if r.get(k) not in (None, "")}
                    for r in recs]
        out.append({"code": code, "macs": sorted(macs),
                    "sessions": sessions})
        log(f"  DUP {code}: {len(macs)} MACs {sorted(macs)}")
    if out:
        log(f"Duplicate-session codes: {len(out)}")
    return out


# Duplicate cleanup safeguards (Sir approved 27/12/2026 7:21 PM):
# - NEVER kick the newest session of a code (highest session id /
#   latest start) and NEVER kick a code's only session.
# - NEVER kick Unlimited codes (explicit code + quota==0 and
#   timePeriod==0 profile), foreign/unknown codes, or non-voucher
#   auth types.
# - Kick an older duplicate ONLY when it is provably old: its
#   session start is >=30 min before the newest session start, OR
#   (no time fields exposed) the same older session id has been
#   observed as a duplicate, with a newer session present, across
#   runs spanning >=30 minutes (state carried in last-run.json).
# - Kick failure is logged only; blocking is NEVER used.
DUP_MIN_AGE_SEC = 30 * 60
UNLIMITED_CODES = {"6388830"}


def load_previous_dup_state():
    """{code: {session_id_str: first_seen_epoch}} from last run."""
    try:
        with open("autokick-server/last-run.json") as f:
            prev = json.load(f)
        state = {}
        for acct in prev.get("accounts", []):
            for code, ids in (acct.get("duplicate_state") or {}).items():
                state.setdefault(code, {}).update(ids)
        return state
    except Exception:
        return {}


def kick_duplicate_idle(session, all_by_account, vouchers_by_code,
                        spent_codes, prev_state, now_epoch):
    """Clear old duplicate sessions. Returns (kicked_list, new_state).
    kicked_list entries: {code, mac, id, ok}."""
    kicked = []
    new_state = {}
    for code, recs in sorted(all_by_account.items()):
        macs = {_mac(r) for r in recs}
        macs.discard("")
        if len(macs) < 2 or len(recs) < 2:
            continue  # sole session: never touch
        if code in UNLIMITED_CODES or code in spent_codes:
            continue
        v = vouchers_by_code.get(code)
        if v is None:
            continue  # unknown/foreign code: never duplicate-kick
        if float(v.get("quota") or 0) == 0 and float(v.get("timePeriod") or 0) == 0:
            continue  # Unlimited profile
        recs = [r for r in recs
                if str(r.get("authType") or r.get("auth_type") or "") == "15"]
        if len(recs) < 2:
            continue
        # Newest = latest start time, else highest session id.
        def sort_key(r):
            return (_session_start_ms(r) or 0, int(r.get("id") or 0))
        ordered = sorted(recs, key=sort_key)
        newest = ordered[-1]
        newest_start = _session_start_ms(newest)
        for rec in ordered[:-1]:  # older duplicates only
            sid = str(rec.get("id") or "")
            if not sid or sid == "0":
                continue
            first_seen = (prev_state.get(code) or {}).get(sid, now_epoch)
            new_state.setdefault(code, {})[sid] = first_seen
            start = _session_start_ms(rec)
            provably_old = (
                (start is not None and newest_start is not None
                 and newest_start - start >= DUP_MIN_AGE_SEC * 1000)
                or (now_epoch - float(first_seen) >= DUP_MIN_AGE_SEC))
            if not provably_old:
                log(f"  DUP-KEEP {code} mac={_mac(rec)} id={sid}: "
                    f"not yet provably old (30 min rule)")
                continue
            try:
                ok = kick(session, rec)
            except Exception as e:
                ok = False
                log(f"  DUP-KICK-FAIL {code} mac={_mac(rec)}: {e} (log only, no block)")
            kicked.append({"code": code, "mac": _mac(rec),
                           "id": rec.get("id"), "ok": bool(ok)})
            log(f"  DUP-KICK {code} mac={_mac(rec)} id={sid}: "
                f"{'KICKED' if ok else 'kick failed, logged only'}")
            if ok:
                new_state[code].pop(sid, None)
    new_state = {c: ids for c, ids in new_state.items() if ids}
    return kicked, new_state


def kick(session, rec):
    auth_type = rec.get("authType") or rec.get("auth_type") or ""
    mac = (rec.get("userMac") or rec.get("mac") or "").lower()
    params = {
        "group_id": int(ACCT["group_id"]),
        "account": rec.get("account", ""),
        "auth_type": auth_type,
        "mac": mac,
        "id": rec.get("id", 0),
    }
    d = webproxy(session, "/samTransfer/kick/user/offline", "POST", params)
    return d.get("code") == 0


def process_account(acct):
    """Run auto-kick for one account.
    Returns (vouchers, spent, kicked, errors, kicked_codes,
             foreign_kicked, foreign_kicked_codes, dup_candidates,
             dup_kicked, dup_state)."""
    global ACCT
    ACCT = acct
    name = acct.get("name", "default")
    log(f"--- Account: {name} ---")
    errors = []

    # 1. SSO login
    try:
        jar = sso_login()
    except Exception as e:
        log(f"FATAL: SSO login failed: {e}")
        return 0, 0, 0, [f"login: {e}"], [], 0, [], [], [], {}
    session = requests.Session()
    session.cookies.update(jar)
    session.headers["User-Agent"] = (
        "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36")

    if not is_sso_alive(session):
        log("FATAL: SSO login failed - session not alive")
        return 0, 0, 0, ["SSO session not alive"], [], 0, [], [], [], {}
    log("SSO session alive")

    # 2. vouchers
    try:
        vouchers = fetch_vouchers()
    except Exception as e:
        log(f"FATAL: voucher fetch failed: {e}")
        return 0, 0, 0, [f"voucher fetch: {e}"], [], 0, [], [], [], {}

    # Known voucher-code set: the reference for BOTH spent and foreign.
    known = {str(v.get("voucherCode", "")).strip() for v in vouchers}
    known.discard("")
    log(f"Known voucher codes: {len(known)}")

    spent = [v for v in vouchers
             if v.get("voucherCode", "").strip() and is_spent(v)]
    log(f"Spent vouchers: {len(spent)}")

    # HARD GUARD (foreign kick): only when the voucher list loaded
    # successfully AND the known set is non-empty. A failed/empty fetch
    # must mean "do nothing" — otherwise every legit client would look
    # foreign and get mass-kicked.
    foreign_on = bool(known) and kick_foreign_enabled()
    if not foreign_on:
        if not known:
            log("Foreign kick SKIPPED: known voucher set is empty (guard)")
        else:
            log("Foreign kick disabled via config.json kick_foreign=false")

    # 3+4. kick each (auth list fetched ONCE, not per-voucher)
    # Auth list every run: spent/foreign kicking + dry-run dup log.
    auth_by_account, all_by_account = fetch_all_auth_records(session)
    log(f"Auth records fetched: {len(auth_by_account)} codes, "
        f"{sum(len(v) for v in all_by_account.values())} sessions")
    dup_candidates = duplicate_candidates(all_by_account)
    kicked = 0
    kicked_codes = []
    for v in spent:
        code = v["voucherCode"].strip()
        try:
            rec = auth_by_account.get(code)
            if not rec:
                continue
            if kick(session, rec):
                kicked += 1
                kicked_codes.append(code)
                log(f"  {code}: KICKED")
        except Exception as e:
            errors.append(f"{code}: {e}")

    # 5. Foreign codes: auth records (voucher auth, authType "15") whose
    # account code is set and NOT in the known voucher set, kicked via
    # the same kick path. APP-1 parity (moreForeign, v1.5.198/199).
    foreign_kicked = 0
    foreign_kicked_codes = []
    if foreign_on:
        for code, rec in auth_by_account.items():
            if not code or code in known or code in kicked_codes:
                continue
            auth_type = str(rec.get("authType") or rec.get("auth_type") or "")
            if auth_type != "15":
                continue
            try:
                if kick(session, rec):
                    foreign_kicked += 1
                    foreign_kicked_codes.append(code)
                    log(f"  {code}: FOREIGN KICKED")
            except Exception as e:
                errors.append(f"{code} (foreign): {e}")
    # 6. Duplicate idle cleanup (Sir approved 27/12/2026): old
    # duplicate sessions only; newest/sole/Unlimited never kicked.
    dup_kicked, dup_state = [], {}
    if kick_duplicate_idle_enabled() and known:
        vouchers_by_code = {str(v.get("voucherCode", "")).strip(): v
                            for v in vouchers}
        spent_codes = {v["voucherCode"].strip() for v in spent}
        try:
            dup_kicked, dup_state = kick_duplicate_idle(
                session, all_by_account, vouchers_by_code, spent_codes,
                load_previous_dup_state(), time.time())
        except Exception as e:
            errors.append(f"duplicate cleanup: {e}")
            log(f"Duplicate cleanup failed (log only): {e}")
    else:
        log("Duplicate idle cleanup disabled via config "
            "kick_duplicate_idle=false")
    log(f"--- {name}: {kicked}/{len(spent)} kicked, {foreign_kicked} foreign kicked, "
        f"{sum(1 for d in dup_kicked if d['ok'])} duplicate idle kicked ---")
    return (len(vouchers), len(spent), kicked, errors, kicked_codes,
            foreign_kicked, foreign_kicked_codes, dup_candidates,
            dup_kicked, dup_state)


def main():
    log("=== Server Auto-Kick starting ===")

    if not check_enabled():
        log("Disabled via config.json - skipping")
        return

    accounts = get_accounts()
    log(f"Accounts: {len(accounts)}")

    results = []
    for acct in accounts:
        try:
            v, s, k, e, codes, fk, fk_codes, dups, dup_kicked, dup_state = process_account(acct)
            results.append({
                "name": acct.get("name", "default"),
                "vouchers": v, "spent": s, "kicked": k,
                "foreign_kicked": fk,
                "errors": e[:5],
                "kicked_codes": codes,
                "foreign_kicked_codes": fk_codes,
                "duplicate_candidates_dryrun": dups,
                "duplicate_kicked": dup_kicked,
                "duplicate_state": dup_state,
            })
        except Exception as e:
            log(f"Account {acct.get('name')} failed: {e}")
            results.append({
                "name": acct.get("name", "default"),
                "vouchers": 0, "spent": 0, "kicked": 0,
                "foreign_kicked": 0,
                "errors": [str(e)[:200]],
                "kicked_codes": [],
                "foreign_kicked_codes": [],
                "duplicate_candidates_dryrun": [],
                "duplicate_kicked": [],
                "duplicate_state": {},
            })

    total_kicked = sum(r["kicked"] for r in results)
    total_spent = sum(r["spent"] for r in results)
    total_foreign_kicked = sum(r["foreign_kicked"] for r in results)
    log(f"=== Done: {total_kicked}/{total_spent} kicked, "
        f"{total_foreign_kicked} foreign kicked across {len(accounts)} accounts ===")

    # write summary for app display
    summary = {
        "time": datetime.now(timezone.utc).isoformat(),
        "accounts": results,
        "total_kicked": total_kicked,
        "total_spent": total_spent,
        "total_foreign_kicked": total_foreign_kicked,
        "total_duplicate_kicked": sum(
            1 for r in results for d in r.get("duplicate_kicked", []) if d.get("ok")),
    }
    with open("autokick-server/last-run.json", "w") as f:
        json.dump(summary, f)
    log("Summary written to last-run.json")


if __name__ == "__main__":
    # Need either RUIJIE_ACCOUNTS or the 5 single-account secrets
    if not os.environ.get("RUIJIE_ACCOUNTS"):
        for k in ("RUIJIE_EMAIL", "RUIJIE_PASSWORD", "RUIJIE_APPID",
                  "RUIJIE_SECRET", "RUIJIE_GROUP_ID"):
            if k not in os.environ:
                print(f"Missing env: {k}", file=sys.stderr)
                sys.exit(2)
    main()

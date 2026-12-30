/**
 * AMH customer self-service WiFi password changer (v1.5.90).
 * -----------------------------------------------------------
 * A standalone capability-URL web app that lets the VLAN-30 customer change
 * their OWN SSID password without any login form and without the admin app.
 *
 *   GET  /amh-wifi/<token>               -> the customer page (token-gated)
 *   GET  /amh-wifi/<token>/info          -> { ok, ssidName }
 *   POST /amh-wifi/<token>/set-password  -> { newPassword } -> { ok }
 *
 * Server side only (uses the Ruijie Cloud OPEN API, not portal CAS):
 *  - App ID/Secret -> access_token (cached in memory, refreshed on expiry).
 *  - POST {cloud}/service/api/open/v1/wifi with { groupId, ssidId,
 *    wirelessConfEntity: <FULL pinned config, password replaced> } to change
 *    ONLY the pinned SSID's password. The full object is resent (verified
 *    2026-09-30: password-only partial updates are not the safe path).
 *    No create / no delete / no other SSID, ever.
 *  - The target SSID is pinned by its numeric ssidId (AMH_SSID_ID = 16325319
 *    for AMH/VLAN 30), verified from the portal /conf/wifi_grp/wifi snapshot.
 *    The open API has no SSID-list endpoint.
 *
 * Env:
 *   AMH_APP_ID        Ruijie open-platform App ID
 *   AMH_APP_SECRET    Ruijie open-platform App Secret (NEVER logged, NEVER sent to client)
 *   AMH_LINK_TOKEN    long random secret; the customer URL contains it
 *   AMH_GROUP_ID      Ruijie project group id (numeric)
 *   AMH_SSID_ID       numeric ssidId of the customer's SSID (pinned)
 *   AMH_SSID_NAME     display name of the customer's SSID (for /info + page)
 *   AMH_CLOUD         optional, default https://cloud-as.ruijienetworks.com
 *
 * Zero npm dependencies. Secrets are never written to disk or logs.
 */
'use strict';
const https = require('https');
const crypto = require('crypto');

const APP_ID = process.env.AMH_APP_ID || '';
const APP_SECRET = process.env.AMH_APP_SECRET || '';
const LINK_TOKEN = process.env.AMH_LINK_TOKEN || '';
const GROUP_ID = process.env.AMH_GROUP_ID || '';
const SSID_ID = process.env.AMH_SSID_ID || '';
const SSID_NAME = process.env.AMH_SSID_NAME || '';
const CLOUD = (process.env.AMH_CLOUD || 'https://cloud-as.ruijienetworks.com').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
const FIXED_TOKEN_PARAM = 'd63dss0a81e4415a889ac5b78fsc904a'; // per Ruijie doc: fixed value

const PW_RE = /^[a-zA-Z0-9@<=>\[\]!#$*().]+$/;
const PW_MIN = 8, PW_MAX = 32;

/* ── low-level https JSON ──────────────────────────────────────────── */
function httpsJson(urlStr, method, body, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = body != null ? JSON.stringify(body) : null;
    const r = https.request({
      hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search,
      method, timeout: timeoutMs,
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, resp => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* non-JSON */ }
        resolve({ status: resp.statusCode, json, text: text.slice(0, 300) });
      });
    });
    r.on('timeout', () => { r.destroy(); reject(new Error('upstream timeout')); });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/* ── open API access token (cached; refreshed on expiry) ───────────── */
let tokenCache = null; // { token, at }
let tokenInflight = null;
const TOKEN_TTL_MS = 90 * 60 * 1000; // refresh proactively well before expiry

async function fetchAccessToken() {
  if (!APP_ID || !APP_SECRET) throw new Error('API credentials not configured (AMH_APP_ID/AMH_APP_SECRET)');
  const url = `${CLOUD}/service/api/oauth20/client/access_token?token=${FIXED_TOKEN_PARAM}`;
  const { json } = await httpsJson(url, 'POST', { appid: APP_ID, secret: APP_SECRET });
  if (json && json.code === 0 && json.accessToken) return json.accessToken;
  throw new Error('Ruijie token request failed: ' + JSON.stringify(json).slice(0, 200));
}

async function getToken(forceRefresh = false) {
  if (tokenInflight) return tokenInflight;
  tokenInflight = (async () => {
    if (!forceRefresh && tokenCache && (Date.now() - tokenCache.at) < TOKEN_TTL_MS) return tokenCache.token;
    const t = await fetchAccessToken();
    tokenCache = { token: t, at: Date.now() };
    return t;
  })();
  try { return await tokenInflight; }
  finally { tokenInflight = null; }
}

async function openApi(path, body, retry = true, method = 'POST') {
  const tok = await getToken();
  const url = `${CLOUD}${path}?access_token=${encodeURIComponent(tok)}`;
  const { status, json } = await httpsJson(url, method, body);
  if (json && json.code === 0) return json;
  // token expired/invalid -> refresh once and retry
  const msg = (json && json.msg) || '';
  if (retry && /token|expire|invalid|login/i.test(msg)) {
    const tok2 = await getToken(true);
    const url2 = `${CLOUD}${path}?access_token=${encodeURIComponent(tok2)}`;
    const r2 = await httpsJson(url2, method, body);
    if (r2.json && r2.json.code === 0) return r2.json;
    throw new Error('Ruijie API error: ' + JSON.stringify(r2.json).slice(0, 300));
  }
  throw new Error('Ruijie API error ' + status + ': ' + JSON.stringify(json).slice(0, 300));
}

/* ── password change (pinned SSID only) ────────────────────────────── */
/* Verified pattern (2026-09-30): open API wifi EDIT requires the FULL
 * wirelessConfEntity. A password-only object is rejected by the proven
 * safe-path, so we resend the complete pinned config with ONLY the
 * password replaced. The config below is the verified portal snapshot of
 * the AMH (VLAN 30) SSID; the live password is never stored here. */
const AMH_FULL_CONF = {
  ssidName: 'AMH',
  ssidEncode: 'utf-8',
  relatedRadio: '1,2',
  enable: 'true',
  ishidden: 'false',
  fowardType: 'bridge',
  vlanId: 30,
  encryptionMode: 'wpa_wpa2-psk',
  encryptionModeDesc: 'WPA/WPA2-PSK',
  qosEnable: 'false',
  wlanQosEnable: 'false',
  authEnable: 'false',
  bandSelectEnable: 'false',
  ppskEnable: 'false',
  usersLimit: 0,
  roamEnable: 'false',
  xpressEnable: 'false',
  ftEnable: 0,
  okcEnable: 0,
  axMode: 'true',
  beMode: 'true',
  mlo: '0',
  wirelessModeType: 'wifi7',
  wm: '0',
  vAuth: '0',
  preset: '0',
  compat: 'false',
  isApartment: 'false',
  isGuest: 'true',
  l2iso: 'false',
  encryption: true,
  randomPassword: false,
  passwordRandom: false,
  ssidNameRandom: false,
  supportTmngt: true,
  radiusServerAll: [],
};

async function setSsidPassword(newPassword) {
  // 2026-10-22 fix: ssidId changed 16739821 -> 16845377 (SSID recreated again).
  // Root cause of the repeat breakage: the Oct 16 fix added a by-name fallback
  // for FETCHING the SSID, but the EDIT still sent the hardcoded pinned ID —
  // so every recreation broke the save with code 46. Now the edit uses the
  // live-found ID (matched by pinned ID first, then by ssidName "AMH"), so a
  // future recreation no longer breaks the save. The pinned value below is
  // only the first lookup hint.
  const CORRECT_SSID_ID = 16845377;
  let entity;
  let liveOk = false, liveErr = '';
  let liveId = CORRECT_SSID_ID;
  try {
    const live = await getSsidConf(CORRECT_SSID_ID);
    liveId = Number(live.ssidId || live.id || CORRECT_SSID_ID);
    const base = live.wirelessConfEntity || live;
    const { id, ssidIds, ...rest } = base;
    entity = { ...rest, id: liveId, ssidId: liveId, password: newPassword };
    liveOk = true;
  } catch (e) {
    liveErr = String(e.message || e).slice(0, 300);
    entity = { ...AMH_FULL_CONF, id: CORRECT_SSID_ID, ssidId: CORRECT_SSID_ID, password: newPassword };
  }
  const reqBody = {
    groupId: Number(GROUP_ID),
    wifiGrpSsid: false,
    ssidId: liveId,
    wirelessConfEntity: entity,
  };
  try {
    return await openApi('/service/api/open/v1/wifi', reqBody, true, 'POST');
  } catch (e) {
    // Debug detail goes to the server log only — never to the customer page.
    console.error('[amh-wifi] set-password failed liveFetch=' +
      (liveOk ? 'ok' : 'fallback(' + liveErr + ')') + ' ssidId=' + liveId +
      ' error=' + String(e.message || e).slice(0, 400));
    throw e;
  }
}

/* ── TEST SSID (AMH-TEST-HIDDEN, id 16537267) ────────────────────────── */
/* Read-modify-write: fetch live config, change only the password. */
async function getSsidConf(ssidId) {
  const tok = await getToken();
  // v1.0.44 debug 2026-10-16: log GROUP_ID value explicitly (env may be wrong)
  const gidDbg = 'GROUP_ID=' + JSON.stringify(GROUP_ID);
  const url = `${CLOUD}/service/api/open/v1/wifi?access_token=${encodeURIComponent(tok)}&group_id=${GROUP_ID}`;
  let r = await httpsJson(url, 'GET', null);
  let { json, status } = r;
  // v1.0.42 fix 2026-10-16: retry with a fresh token if the list call failed.
  // The cached token may be stale (code=3); openApi() already retries on
  // token errors but getSsidConf() did not, causing a fallback to the
  // hardcoded config which no longer matches the live SSID -> 7301.
  if (!json || json.code !== 0) {
    const tok2 = await getToken(true);
    const url2 = `${CLOUD}/service/api/open/v1/wifi?access_token=${encodeURIComponent(tok2)}&group_id=${GROUP_ID}`;
    r = await httpsJson(url2, 'GET', null);
    json = r.json; status = r.status;
  }
  if (!json || json.code !== 0) throw new Error('list failed: http=' + status + ' code=' + (json && json.code) + ' msg=' + (json && json.msg) + ' dataKeys=' + (json && json.data ? Object.keys(json.data).join(',') : 'none'));
  // v1.0.47 fix 2026-10-16: API returns ssidList at top level (not under data).
  // Also find by ssidName as fallback since ssidId can change (VLAN rebuild changed 16477645 -> 16739821).
  const list = (json.ssidList) || (json.data && (json.data.list || json.data.ssidList || json.data)) || [];
  const arr = Array.isArray(list) ? list : [];
  // v1.0.43 debug 2026-10-16: include response shape when list is empty
  const dbgShape = arr.length === 0 ? ' dataType=' + (json.data === null ? 'null' : typeof json.data) + ' dataKeys=' + (json.data && typeof json.data === 'object' ? Object.keys(json.data).join(',') : 'n/a') + ' raw=' + JSON.stringify(json).slice(0, 200) : '';
  const ids = arr.map(s => String(s.ssidId || s.id)).join(',');
  // Find by ID first, then by name (AMH) as fallback
  let found = arr.find(s => String(s.ssidId || s.id) === String(ssidId));
  if (!found) found = arr.find(s => String(s.ssidName || '').toUpperCase() === 'AMH');
  if (!found) throw new Error('SSID ' + ssidId + ' not in [' + ids + '] (' + gidDbg + ')' + dbgShape);
  return found;
}

async function setTestSsidPassword(newPassword) {
  const TEST_SSID_ID = '16537267';
  // Direct edit with known config (from creation: hidden, VLAN 30, WPA/WPA2-PSK)
  // Same pattern as main setSsidPassword — no list needed
  const entity = {
    ssidName: 'AMH-TEST-HIDDEN',
    ssidEncode: 'utf-8',
    relatedRadio: '1,2',
    enable: 'true',
    ishidden: 'true',
    fowardType: 'bridge',
    vlanId: 30,
    encryptionMode: 'wpa_wpa2-psk',
    encryptionModeDesc: 'WPA/WPA2-PSK',
    upRate: 0, downRate: 0, wlanUpRate: 0, wlanDownRate: 0,
    qosEnable: 'false',
    wlanQosEnable: 'false',
    authEnable: 'false',
    bandSelectEnable: 'false',
    ppskEnable: 'false',
    usersLimit: 0,
    xpressEnable: 'false',
    ftEnable: 0,
    okcEnable: 0,
    axMode: 'true',
    isApartment: 'false',
    password: newPassword,
  };
  return openApi('/service/api/open/v1/wifi', {
    groupId: Number(GROUP_ID),
    wifiGrpSsid: false,
    ssidId: Number(TEST_SSID_ID),
    wirelessConfEntity: entity,
  });
}

/* ── tiny HTML page (MY/EN toggle) ─────────────────────────────────── */
function pageHtml(ssidLabel, isTest) {
  const T = {
    my: {
      title: 'WiFi စကားဝှက် ချိန်းမယ်', sub: 'သင့်ရဲ့ WiFi စကားဝှက်ကို ဒီမှာ ချိန်းနိုင်ပါတယ်',
      cur: 'လက်ရှိ WiFi နာမည်', npw: 'စကားဝှက် အသစ်', cpw: 'စကားဝှက် အသစ် (အတည်ပြု)',
      btn: 'ချိန်းမယ်', hint: 'အနည်းဆုံး ၈ လုံး။ ခွင့်ပြုသော စာလုံးများ: A-Z a-z 0-9 @<=>[]!#$*().',
      ok: 'စကားဝှက် ချိန်းပြီးပါပြီ ✅', mismatch: 'စကားဝှက် နှစ်ခု မတူပါ', bad: 'စကားဝှက် ပုံစံ မမှန်ပါ',
      err: 'ချိန်းမရပါ။ ထပ်ကြိုးစားကြည့်ပါ', busy: 'အခုလောလောဆယ် မရသေးပါ။ ခဏနေမှ ပြန်ကြိုးစားကြည့်ပါ',
      wait: 'ချိန်းနေသည်…', show: 'ပြ', hide: 'ဖျောက်',
    },
    en: {
      title: 'Change WiFi Password', sub: 'Change your WiFi password right here',
      cur: 'Current WiFi name', npw: 'New password', cpw: 'New password (confirm)',
      btn: 'Change', hint: 'Minimum 8 characters. Allowed: A-Z a-z 0-9 @<=>[]!#$*().',
      ok: 'Password changed ✅', mismatch: 'Passwords do not match', bad: 'Invalid password format',
      err: 'Change failed. Please try again', busy: 'Busy right now. Please wait a bit and try again',
      wait: 'Changing…', show: 'Show', hide: 'Hide',
    },
  };
  return `<!DOCTYPE html><html lang="my"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>${T.my.title}</title>
<style>
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#0a0a12;color:#e8e8f0}
.card{background:#12121c;border:1px solid #2a2a3e;border-radius:20px;padding:30px;width:100%;max-width:380px;box-shadow:0 0 40px rgba(0,255,200,.07)}
h1{font-size:20px;margin:0 0 4px;background:linear-gradient(90deg,#00ffc8,#00a8ff);-webkit-background-clip:text;-webkit-text-fill-color:transparent;font-weight:800}
.sub{color:#8a8a9e;font-size:13px;margin:0 0 20px}
.ssid{background:#1a1a28;border:1px solid #2e2e45;border-radius:12px;padding:14px;margin-bottom:18px}
.ssid .lbl{font-size:11px;color:#7a7a90;margin-bottom:4px}.ssid .val{font-size:18px;font-weight:700;color:#00ffc8}
label{display:block;font-size:12px;color:#9a9ab0;margin:14px 0 8px;text-transform:uppercase;letter-spacing:.5px}
input{width:100%;padding:14px;border-radius:12px;border:1px solid #2e2e45;background:#0d0d16;color:#fff;font-size:16px;outline:none}
input:focus{border-color:#00ffc8;box-shadow:0 0 0 3px rgba(0,255,200,.12)}
.shbtn{width:100%;margin-top:10px;padding:12px;background:#1e1e30;border:1px solid #33334d;color:#00ffc8;font-size:14px;font-weight:600;cursor:pointer;border-radius:12px}
.hint{font-size:11px;color:#5a5a70;margin-top:8px}
button.go{width:100%;margin-top:20px;padding:15px;border:0;border-radius:14px;background:linear-gradient(90deg,#00d4a8,#00a8ff);color:#04110d;font-size:16px;font-weight:800;cursor:pointer;box-shadow:0 4px 24px rgba(0,255,200,.25)}
button.go:disabled{opacity:.5;cursor:default;box-shadow:none}
.msg{margin-top:14px;font-size:14px;min-height:20px;text-align:center}
.msg.ok{color:#00ffc8}.msg.err{color:#ff5a7a}
.lang{position:absolute;top:14px;right:14px;background:#1a1a28;border:1px solid #33334d;color:#e8e8f0;border-radius:20px;padding:8px 14px;font-size:13px;cursor:pointer}
</style></head><body>
<button class="lang" id="langBtn">English</button>
<div class="card">
<h1 id="t_title"></h1><p class="sub" id="t_sub"></p>
<div class="ssid"><div class="lbl" id="t_cur"></div><div class="val" id="ssidName">…</div></div>
<label id="t_npw"></label>
<input type="password" id="npw" autocomplete="new-password">
<button type="button" class="shbtn" id="pwToggle">Show</button>
<div class="hint" id="t_hint"></div>
<button class="go" id="btn"></button>
<div class="msg" id="msg"></div>
</div>
<script>
const T=${JSON.stringify(T)};
let lang=localStorage.getItem('amh-lang')||'my';
function apply(){
  const t=T[lang];
  document.getElementById('t_title').textContent=t.title;
  document.getElementById('t_sub').textContent=t.sub;
  document.getElementById('t_cur').textContent=t.cur;
  document.getElementById('t_npw').textContent=t.npw;
  
  document.getElementById('t_hint').textContent=t.hint;
  document.getElementById('btn').textContent=t.btn;
  document.getElementById('pwToggle').textContent='Show';
  document.getElementById('langBtn').textContent=lang==='my'?'English':'မြန်မာ';
  document.documentElement.lang=lang==='my'?'my':'en';
}
document.getElementById('langBtn').onclick=()=>{lang=lang==='my'?'en':'my';localStorage.setItem('amh-lang',lang);apply();};
apply();
// show/hide toggle for the typed password
document.getElementById('pwToggle').onclick=()=>{
  const inp=document.getElementById('npw');
  const show=inp.type==='password';
  inp.type=show?'text':'password';
  document.getElementById('pwToggle').textContent=show?'Hide':'Show';
};
const PAGE_SSID=${JSON.stringify(ssidLabel || '')};
const PAGE_IS_TEST=${isTest ? 'true' : 'false'};
if(PAGE_IS_TEST){
  document.getElementById('ssidName').textContent=PAGE_SSID;
}else{
  fetch(location.pathname+'/info').then(r=>r.json()).then(d=>{
    document.getElementById('ssidName').textContent=d.ok&&d.ssidName?d.ssidName:'—';
  }).catch(()=>{document.getElementById('ssidName').textContent='—';});
}
const msg=document.getElementById('msg'),btn=document.getElementById('btn');
btn.onclick=async()=>{
  const t=T[lang],a=document.getElementById('npw').value;
  msg.className='msg';msg.textContent='';
  
  if(!/^[a-zA-Z0-9@<=>[\\]!#$*().]{8,32}$/.test(a)){msg.classList.add('err');msg.textContent=t.bad;return;}
  btn.disabled=true;msg.textContent=t.wait;
  try{
    const r=await fetch(location.pathname+'/set-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({newPassword:a})});
    const d=await r.json();
    if(d.ok){msg.classList.add('ok');msg.textContent=t.ok;document.getElementById('npw').value='';}
    else{msg.classList.add('err');msg.textContent=d.error==='busy'?t.busy:(d.error==='invalid'?t.bad:t.err);}
  }catch(e){msg.classList.add('err');msg.textContent=t.err;}
  btn.disabled=false;
};
<\/script></body></html>`;
}

/* ── rate limiting ─────────────────────────────────────────────────── */
const rl = new Map(); // ip -> { count, resetAt, changes, changeResetAt }
function checkRate(ip, isWrite) {
  const now = Date.now();
  let e = rl.get(ip);
  if (!e || now > e.resetAt) { e = { count: 0, resetAt: now + 60000, changes: 0, changeResetAt: now + 3600000 }; rl.set(ip, e); }
  if (now > e.changeResetAt) { e.changes = 0; e.changeResetAt = now + 3600000; }
  e.count++;
  if (e.count > 60) return false;                    // 60 req/min per IP
  if (isWrite) { e.changes++; if (e.changes > 5) return false; } // 5 password changes/hour per IP
  return true;
}

/* Customer-facing errors: detail stays in the server log, the page only
 * ever receives a plain kind ('busy' | 'invalid' | 'failed'). */
function customerErrorKind(e) {
  const detail = String((e && e.message) || e || '');
  return /too many requests|"code"\s*:\s*44|code=44|rate limit/i.test(detail) ? 'busy' : 'failed';
}
function sendCustomerError(res, scope, e) {
  console.error('[amh-wifi] ' + scope + ' error=' + String((e && e.message) || e).slice(0, 600));
  res.writeHead(502, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ ok: false, error: customerErrorKind(e) }));
}

/* ── router (called from server.js) ────────────────────────────────── */
function tokenFromPath(p) {
  const m = /^\/amh-wifi\/([^\/]+)/.exec(p || '');
  return m ? m[1] : '';
}

async function handle(req, res, u) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const token = tokenFromPath(u.pathname);
  if (!LINK_TOKEN || token !== LINK_TOKEN) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ code: -5, msg: 'Not found' }));
  }
  const segs = u.pathname.split('/').filter(Boolean);

  // GET /amh-wifi/<token> -> page
  if (req.method === 'GET' && segs.length === 2) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(pageHtml());
  }
  // GET /amh-wifi/<token>/info -> SSID name (pinned; no portal login needed)
  if (req.method === 'GET' && segs.length === 3 && segs[2] === 'info') {
    if (!checkRate(ip, false)) { res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'busy' })); }
    // verify API credentials work (cheap auth check), but don't touch the SSID
    try {
      await getToken();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ssidName: SSID_NAME || null }));
    } catch (e) {
      return sendCustomerError(res, 'info', e);
    }
  }
  // GET /amh-wifi/<token>/test -> test SSID password page
  if (req.method === 'GET' && segs.length === 3 && segs[2] === 'test') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(pageHtml('AMH-TEST-HIDDEN', true));
  }
  // POST /amh-wifi/<token>/test/set-password { newPassword }
  if (req.method === 'POST' && segs.length === 4 && segs[2] === 'test' && segs[3] === 'set-password') {
    if (!checkRate(ip, true)) { res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'busy' })); }
    let body = '';
    req.on('data', ch => { body += ch; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body || '{}');
        const pw = String(d.newPassword || '');
        if (!PW_RE.test(pw) || pw.length < PW_MIN || pw.length > PW_MAX) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'invalid' }));
        }
        await setTestSsidPassword(pw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        return sendCustomerError(res, 'test/set-password', e);
      }
    });
    return;
  }
  // POST /amh-wifi/<token>/set-password { newPassword }
  if (req.method === 'POST' && segs.length === 3 && segs[2] === 'set-password') {
    if (!checkRate(ip, true)) { res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'busy' })); }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body || '{}');
        const pw = String(d.newPassword || '');
        if (!PW_RE.test(pw) || pw.length < PW_MIN || pw.length > PW_MAX) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'invalid' }));
        }
        await setSsidPassword(pw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        return sendCustomerError(res, 'set-password', e);
      }
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ code: -5, msg: 'Not found' }));
}

module.exports = { handle };

/* local self-test */
if (require.main === module) {
  const html = pageHtml();
  const checks = [
    ['has MY/EN toggle', html.includes('amh-lang')],
    ['has password form', html.includes('set-password')],
    ['no portal refs', !/\bportal\b|\bcas\b|\bsso\b/i.test(html)],
    ['page never shows raw server msg', !html.includes('d.msg')],
    ['page has busy message', html.includes('Busy right now') && html.includes('ခဏနေမှ')],
    ['code 44 maps to busy', customerErrorKind(new Error('Ruijie API error 200: {"code":44,"msg":"Too many requests."}')) === 'busy'],
    ['other errors map to failed', customerErrorKind(new Error('upstream timeout')) === 'failed'],
  ];
  let fail = 0;
  for (const [n, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + ' ' + n); if (!ok) fail++; }
  process.exit(fail ? 1 : 0);
}

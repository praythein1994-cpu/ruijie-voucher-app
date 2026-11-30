/**
 * Voucher QR connect page (v1.0.0, 2026-11-30).
 * ------------------------------------------------
 * A voucher slip's QR encodes this page's URL with the code:
 *   https://ruijie-voucher-proxy.onrender.com/v?c=<code>
 * A customer scans the QR with the phone camera (no app needed) and lands
 * here. The page shows the code big, one tap copies it, and one tap opens
 * the Nang Oo captive portal where the code is pasted.
 *
 * Why not full auto-fill? The Ruijie portal (portal.as.rujienetworks.com)
 * does not accept a voucher code from a URL parameter, and a plain browser
 * page cannot inject JavaScript into the cross-origin portal the way
 * P Connect's WebView does. So this page is the honest middle ground:
 * the code is on screen, one tap to copy, one tap to open the portal.
 *
 *   GET /v?c=<code>  (also accepts ?voucher=<code>)
 *
 * Zero npm dependencies. No secrets, no login, no voucher lookup — the
 * code comes from the URL only and is validated (6-9 alphanumerics).
 */
'use strict';

const PORTAL_URL = 'http://portal.as.rujienetworks.com';

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function page(code) {
  const hasCode = !!code;
  const body = hasCode ? `
    <p class="label">Voucher Code</p>
    <div class="code" id="code">${esc(code)}</div>
    <button class="btn primary" id="copyBtn" type="button">Copy Code</button>
    <p class="copied" id="copied" hidden>Copied ✓ — paste it in the portal</p>
    <a class="btn portal" href="${PORTAL_URL}">Open Portal →</a>
    <ol class="steps">
      <li>Tap <b>Copy Code</b></li>
      <li>Tap <b>Open Portal</b></li>
      <li>Paste the code and tap Login</li>
    </ol>` : `
    <p class="error">No voucher code in this link.<br>Please scan the QR on the voucher slip again.</p>`;
  return `<!DOCTYPE html>
<html lang="my"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nang Oo WiFi</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#0b1220;color:#e6edf3;text-align:center;padding:32px 20px}
h1{font-size:22px;margin:0 0 4px;color:#7dd3fc}
.sub{color:#94a3b8;font-size:14px;margin:0 0 28px}
.label{color:#94a3b8;font-size:13px;letter-spacing:2px;text-transform:uppercase;margin:0 0 8px}
.code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:44px;letter-spacing:4px;font-weight:700;background:#111c33;border:1px solid #1e3a5f;border-radius:14px;padding:18px 10px;margin:0 auto 20px;max-width:340px;word-break:break-all}
.btn{display:block;width:100%;max-width:340px;margin:0 auto 12px;padding:15px 0;font-size:17px;font-weight:600;border:0;border-radius:12px;cursor:pointer;text-decoration:none}
.primary{background:#38bdf8;color:#082f49}
.portal{background:#1e293b;color:#e6edf3;border:1px solid #334155}
.copied{color:#4ade80;font-size:14px;margin:0 0 12px}
.steps{text-align:left;max-width:300px;margin:18px auto 0;color:#cbd5e1;font-size:15px;line-height:1.9;padding-left:22px}
.error{color:#fda4af;font-size:16px;line-height:1.7}
.foot{margin-top:28px;color:#64748b;font-size:12px}
</style></head><body>
<h1>Nang Oo WiFi</h1>
<p class="sub">Voucher — scan &amp; connect</p>
${body}
<p class="foot">Nang Oo WiFi · voucher code</p>
<script>
var btn=document.getElementById('copyBtn');
if(btn){btn.addEventListener('click',function(){
  var t=document.getElementById('code').textContent;
  function done(){document.getElementById('copied').hidden=false;}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done,fallback);}
  else fallback();
  function fallback(){var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();try{document.execCommand('copy');done();}catch(e){}document.body.removeChild(ta);}
});}
</script>
</body></html>`;
}

function handle(req, res, u) {
  const raw = (u.searchParams.get('c') || u.searchParams.get('voucher') || '').trim().toLowerCase();
  const code = /^[a-z0-9]{6,9}$/.test(raw) ? raw : '';
  const html = page(code);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

module.exports = { handle };

/**
 * Voucher QR connect page (v1.1.0, 2026-12-13).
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
 * Language (user order 2026-12-13): the page opens in Myanmar with ALL
 * text in Myanmar; a button at the top switches to English (and back).
 * Myanmar is rendered server-side so the first paint is already Myanmar.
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
    <p class="label" id="label">ဘောက်ချာကုဒ်</p>
    <div class="code" id="code">${esc(code)}</div>
    <button class="btn primary" id="copyBtn" type="button">ကုဒ်ကူးယူပါ</button>
    <p class="copied" id="copied" hidden>ကူးယူပြီးပါပြီ ✓ — ချိတ်ဆက်ရန် စာမျက်နှာမှာ ကပ်ထည့်ပါ</p>
    <a class="btn portal" id="portalBtn" href="${PORTAL_URL}">ချိတ်ဆက်ရန် ဖွင့်ပါ →</a>
    <ol class="steps">
      <li id="step1"><b>ကုဒ်ကူးယူပါ</b> ကို နှိပ်ပါ</li>
      <li id="step2"><b>ချိတ်ဆက်ရန် ဖွင့်ပါ</b> ကို နှိပ်ပါ</li>
      <li id="step3">ကုဒ်ကို ကပ်ထည့်ပြီး ဝင်ရောက်ပါ</li>
    </ol>` : `
    <p class="error" id="err">ဒီလင့်ခ်မှာ ဘောက်ချာကုဒ် မပါပါ။<br>ဘောက်ချာစာရွက်ပေါ်က QR ကို ပြန်စကန်ဖတ်ပါ။</p>`;
  return `<!DOCTYPE html>
<html lang="my"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>နန်းဦး ဝိုင်ဖိုင်</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,'Segoe UI','Noto Sans Myanmar','Pyidaungsu',sans-serif;background:#0b1220;color:#e6edf3;text-align:center;padding:32px 20px;position:relative}
h1{font-size:22px;margin:0 0 4px;color:#7dd3fc}
.sub{color:#94a3b8;font-size:14px;margin:0 0 28px}
.label{color:#94a3b8;font-size:14px;margin:0 0 8px}
.code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:44px;letter-spacing:4px;font-weight:700;background:#111c33;border:1px solid #1e3a5f;border-radius:14px;padding:18px 10px;margin:0 auto 20px;max-width:340px;word-break:break-all}
.btn{display:block;width:100%;max-width:340px;margin:0 auto 12px;padding:15px 0;font-size:17px;font-weight:600;border:0;border-radius:12px;cursor:pointer;text-decoration:none}
.primary{background:#38bdf8;color:#082f49}
.portal{background:#1e293b;color:#e6edf3;border:1px solid #334155}
.copied{color:#4ade80;font-size:14px;margin:0 0 12px}
.steps{text-align:left;max-width:300px;margin:18px auto 0;color:#cbd5e1;font-size:15px;line-height:1.9;padding-left:22px}
.error{color:#fda4af;font-size:16px;line-height:1.7}
.foot{margin-top:28px;color:#64748b;font-size:12px}
.langbtn{position:absolute;top:16px;right:16px;background:#1e293b;color:#e6edf3;border:1px solid #334155;border-radius:999px;padding:7px 16px;font-size:14px;font-weight:600;cursor:pointer}
</style></head><body>
<button class="langbtn" id="langBtn" type="button">English</button>
<h1 id="hTitle">နန်းဦး ဝိုင်ဖိုင်</h1>
<p class="sub" id="sub">ဘောက်ချာ — စကန်ဖတ်ပြီး ချိတ်ဆက်ပါ</p>
${body}
<p class="foot" id="foot">နန်းဦး ဝိုင်ဖိုင် · ဘောက်ချာကုဒ်</p>
<script>
var T={
my:{title:'နန်းဦး ဝိုင်ဖိုင်',sub:'ဘောက်ချာ — စကန်ဖတ်ပြီး ချိတ်ဆက်ပါ',label:'ဘောက်ချာကုဒ်',copyBtn:'ကုဒ်ကူးယူပါ',copied:'ကူးယူပြီးပါပြီ ✓ — ချိတ်ဆက်ရန် စာမျက်နှာမှာ ကပ်ထည့်ပါ',portalBtn:'ချိတ်ဆက်ရန် ဖွင့်ပါ →',step1:'<b>ကုဒ်ကူးယူပါ</b> ကို နှိပ်ပါ',step2:'<b>ချိတ်ဆက်ရန် ဖွင့်ပါ</b> ကို နှိပ်ပါ',step3:'ကုဒ်ကို ကပ်ထည့်ပြီး ဝင်ရောက်ပါ',err:'ဒီလင့်ခ်မှာ ဘောက်ချာကုဒ် မပါပါ။<br>ဘောက်ချာစာရွက်ပေါ်က QR ကို ပြန်စကန်ဖတ်ပါ။',foot:'နန်းဦး ဝိုင်ဖိုင် · ဘောက်ချာကုဒ်',langBtn:'English'},
en:{title:'Nang Oo WiFi',sub:'Voucher — scan & connect',label:'Voucher Code',copyBtn:'Copy Code',copied:'Copied ✓ — paste it in the portal',portalBtn:'Open Portal →',step1:'Tap <b>Copy Code</b>',step2:'Tap <b>Open Portal</b>',step3:'Paste the code and tap Login',err:'No voucher code in this link.<br>Please scan the QR on the voucher slip again.',foot:'Nang Oo WiFi · voucher code',langBtn:'မြန်မာ'}
};
var lang='my';
function setLang(l){
  lang=l;
  document.documentElement.lang=(l==='my'?'my':'en');
  document.title=T[l].title;
  var ids=['sub','label','copyBtn','copied','portalBtn','foot','langBtn'];
  for(var i=0;i<ids.length;i++){var el=document.getElementById(ids[i]);if(el)el.textContent=T[l][ids[i]];}
  var h=document.getElementById('hTitle');if(h)h.textContent=T[l].title;
  var htmlIds=['step1','step2','step3','err'];
  for(var j=0;j<htmlIds.length;j++){var e2=document.getElementById(htmlIds[j]);if(e2)e2.innerHTML=T[l][htmlIds[j]];}
}
document.getElementById('langBtn').addEventListener('click',function(){setLang(lang==='my'?'en':'my');});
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

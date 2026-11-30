// What the retired API's hosts say (fm-9dz). One source for the popup injected before switch-off and for everything
// the hosts answer afterwards, so the date and the self-host steps cannot drift between them.

/** Saturday 5 December 2026, 00:00 in Melbourne (AEDT, UTC+11): from here the hosts answer without the origin. */
export const OFF_AT = Date.parse('2026-12-05T00:00:00+11:00');
/** When the retirement was announced (the strip and /retirement went live): the Deprecation date. */
export const ANNOUNCED_AT = Date.parse('2026-11-29T00:00:00+11:00');
export const OFF_DATE = 'Saturday 5 December 2026';
export const RETIREMENT = 'https://facemorph.me/retirement/';
export const SELF_HOST =
  'https://github.com/facemorph-me/facemorph.me-classic/blob/self-host/self-host/README.md';
export const CONTACT = 'checkfaceml@gmail.com';
const CLONE =
  'git clone --branch self-host https://github.com/facemorph-me/facemorph.me-classic.git facemorph.me\ncd facemorph.me';
export const GPU_COMMANDS = `${CLONE}\nACCEPT_MODEL_TERMS=yes docker compose up`;
export const CPU_COMMANDS = `${CLONE}\nACCEPT_MODEL_TERMS=yes docker compose -f self-host/compose.yml up`;

const escape = (text) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** The self-host steps, the same in the popup and the switched-off page. */
function selfHostHtml() {
  return `<h3>Run your own FaceMorph API</h3>
<p>The self-host package is this same API and its original UI, in Docker. Run it on a powerful computer: an NVIDIA
GPU (Volta or newer, Linux driver 570 or newer, with the NVIDIA Container Toolkit) makes faces in seconds. It also runs
on CPU on any machine with Docker, including ARM, but much more slowly. You need Git, Docker Engine with Compose 2.20
or newer, 8 GiB of RAM and about 30 GiB of free disk.</p>
<p>With an NVIDIA GPU (Linux):</p>
<pre><code>${escape(GPU_COMMANDS)}</code></pre>
<p>On CPU only:</p>
<pre><code>${escape(CPU_COMMANDS)}</code></pre>
<p>The first run downloads about 1.7 GB of models. When it logs <code>Serving on http://localhost:8080</code>, the API
is on that port, with the same paths as before. Read the model terms before setting
<code>ACCEPT_MODEL_TERMS=yes</code>. <a href="${SELF_HOST}">Full self-host guide</a> (requirements, choosing a GPU,
the API reference).</p>`;
}

const STYLE = `#fm-retire,#fm-retire *{box-sizing:border-box}
#fm-retire{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;
padding:16px;background:rgba(20,16,12,.55);font:16px/1.55 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}
#fm-retire[hidden]{display:none}
#fm-retire .fm-card{max-width:44rem;max-height:calc(100vh - 32px);overflow:auto;background:#fffaf6;color:#1d1d1f;
border-radius:12px;padding:20px 24px;box-shadow:0 12px 40px rgba(0,0,0,.35)}
#fm-retire h2{margin:0 0 8px;font-size:1.35rem;line-height:1.3}
#fm-retire h3{margin:18px 0 6px;font-size:1.1rem}
#fm-retire p{margin:8px 0}
#fm-retire a{color:#a6480d}
#fm-retire pre{background:#f4eee9;border-radius:8px;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere;
font-size:.85rem;margin:6px 0}
#fm-retire code{font-family:ui-monospace,Menlo,Consolas,monospace}
#fm-retire .fm-date{background:#ec792b;color:#fff;border-radius:6px;padding:0 6px;font-weight:600}
#fm-retire button{margin-top:12px;font:inherit;font-weight:600;background:#ec792b;color:#fff;border:0;border-radius:8px;
padding:8px 16px;cursor:pointer}
#fm-retire-bar{position:sticky;top:0;z-index:2147483646;background:#ec792b;color:#fff;padding:8px 16px;
font:600 15px/1.4 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;text-align:center}
#fm-retire-bar a{color:#fff}
@media (prefers-color-scheme:dark){#fm-retire .fm-card{background:#211d18;color:#f2efec}
#fm-retire a{color:#f6a56b}#fm-retire pre{background:#2b2620}}`;

/** Injected at the top of every HTML page the hosts serve before switch-off: a bar, and a popup once per tab. */
export function popupHtml() {
  return `<style>${STYLE}</style>
<div id="fm-retire-bar" role="status">The FaceMorph API switches off on ${OFF_DATE}.
<a href="#" id="fm-retire-open">What to do</a></div>
<div id="fm-retire" role="dialog" aria-modal="true" aria-labelledby="fm-retire-title" hidden>
<div class="fm-card">
<h2 id="fm-retire-title">The FaceMorph API switches off on <span class="fm-date">${OFF_DATE}</span></h2>
<p>From ${OFF_DATE} (Australian time) this API, its photo encoder and its documentation stop answering, for good.
If your site, app or script calls it, move it before then: after that day every request gets a notice that the API is
gone, and images from it show that notice instead of a face.</p>
<p>facemorph.me itself keeps working: it now runs on your own device, with no server.</p>
${selfHostHtml()}
<p><a href="${RETIREMENT}">What changed, and why</a>. Questions, or something you relied on:
<a href="mailto:${CONTACT}">${CONTACT}</a>.</p>
<button type="button" id="fm-retire-close">Got it</button>
</div></div>
<script>(function(){var d=document.getElementById('fm-retire'),k='fm-retire-seen';
function show(e){if(e)e.preventDefault();d.hidden=false;document.getElementById('fm-retire-close').focus();}
function hide(){d.hidden=true;try{sessionStorage.setItem(k,'1');}catch(e){}}
document.getElementById('fm-retire-open').addEventListener('click',show);
document.getElementById('fm-retire-close').addEventListener('click',hide);
d.addEventListener('click',function(e){if(e.target===d)hide();});
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&!d.hidden)hide();});
var seen=false;try{seen=sessionStorage.getItem(k)==='1';}catch(e){}if(!seen)show();})();</script>`;
}

/** The whole page every host serves for HTML after switch-off. */
export function offPageHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>The FaceMorph API has been switched off</title>
<meta name="robots" content="noindex">
<style>${STYLE.replaceAll('#fm-retire', '#fm-off')}
body{margin:0;background:#fffaf6}@media (prefers-color-scheme:dark){body{background:#17140f}}
#fm-off{position:static;background:none;min-height:100vh}#fm-off .fm-card{max-height:none}</style></head>
<body><main id="fm-off"><div class="fm-card">
<h2>The FaceMorph API was switched off on <span class="fm-date">${OFF_DATE}</span></h2>
<p>This API, its photo encoder and its documentation no longer run anywhere. Every request here now gets this notice,
and images from it show a notice instead of a face. There is no replacement at this address.</p>
<p><a href="https://facemorph.me/">facemorph.me</a> still works: it now runs on your own device, with no server.</p>
${selfHostHtml()}
<p><a href="${RETIREMENT}">What changed, and why</a>. Questions, or something you relied on:
<a href="mailto:${CONTACT}">${CONTACT}</a>.</p>
</div></main></body></html>`;
}

/** What an API client reads after switch-off. */
export function offJson() {
  return {
    error: 'gone',
    message: `The FaceMorph API was switched off on ${OFF_DATE}. Run your own copy with Docker: ${SELF_HOST}`,
    switchedOff: new Date(OFF_AT).toISOString(),
    selfHost: SELF_HOST,
    retirement: RETIREMENT,
  };
}

/** The image an embedded face URL shows after switch-off: square, readable from about 160 px wide. */
export function offSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img"
aria-label="The FaceMorph API was switched off on ${OFF_DATE}. Run your own: see facemorph.me/retirement">
<rect width="512" height="512" fill="#fffaf6"/><rect x="16" y="16" width="480" height="480" rx="28" fill="none"
stroke="#ec792b" stroke-width="8"/>
<g font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" text-anchor="middle" fill="#1d1d1f">
<text x="256" y="150" font-size="44" font-weight="700">FaceMorph API</text>
<text x="256" y="205" font-size="40" font-weight="700" fill="#a6480d">switched off</text>
<text x="256" y="262" font-size="30">${OFF_DATE.replace('Saturday ', '')}</text>
<text x="256" y="340" font-size="26">Run your own with Docker:</text>
<text x="256" y="380" font-size="26" font-weight="700">facemorph.me/retirement</text>
</g></svg>`;
}

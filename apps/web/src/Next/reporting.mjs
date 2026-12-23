import {collectorEndpoint} from '../../../../hosting/next-cloudflare/environment.mjs';
// An allowlist, not arbitrary error/string serialization. No pre-consent backlog.
const allowedStages=new Set(['asset-acquisition','runtime-loading','model-loading','model-loaded','mapping-loading','mapping','canary','synthesis','synthesis-complete','alignment','alignment-complete','encoder-loading','encoder-loaded','encoder-correctness-check','encoder-correctness-complete','encoding','encoding-complete','mapping-complete','original-cache-hit','original-cached','original-cache-invalid','cache-unavailable','fallback-cpu','gpu-engine-fallback','codec-loading','face','morph','export','route-admitted','photo-select','photo-preview','photo-crop','photo-align','photo-encode','storage','cache-trouble','download-attempt']);
const TERMINAL=new Set(['completed','cancelled','failed','interrupted']);
let bundle,provider,device=null,consented=false,basis=null,session=null,run=null,started=0;
let runAction,jobEnded=null;
/** One listener for how a job ended, closed vocabularies only. Product analytics registers here; the collector endpoint comes from environment bindings. */
export function onJobEnd(listener){jobEnded=typeof listener==='function'?listener:null;}
let stageSeen=null;
/** One listener for every runtime stage of a job, raw (the changeover statistics read their own timings from it). */
export function onStage(listener){stageSeen=typeof listener==='function'?listener:null;}
let aborters=new Set(),onceAborters=new Set(),failedRun=null,pendingStart=null,finished=false,interrupted=false,tally=null,persisted=true;
// One clock per stage name. A single shared clock dropped exactly the bursty boundaries the
// parity ledger is made of: two different stages a few milliseconds apart are two facts.
const lastStageAt=new Map();
const CONSENT='facemorph-debug-consent-v1',DEVICE='facemorph-debug-device-v1',BATCH_KEY='checkface-diagnostics-pending-v1';
/**
 * How consent was given, recorded with the choice itself and carried on every report sent under
 * it. The stored value used to be the bare string 'on': it could not say when or how a tester
 * agreed, and a "no" was not stored at all, so there was nothing to stop a first-visit prompt
 * asking again on every load. A choice is now {choice, basis, at, policy}.
 *   checkbox     - the reporting control in the For-testing area
 *   invite       - the ?testing invitation panel
 *   toast        - the first-visit trial-phase prompt
 *   labs-default - on by default on the labs research origin, with a visible off control
 *   region-default - on by default where the visitor's country does not require opt-in consent (operator,
 *                  30 November 2026), with the same visible off control; never under GPC or Do Not Track
 *   legacy       - an 'on' stored before this record existed
 *   once         - "Send this report": one failure's records, no standing consent
 */
export const CONSENT_BASES=['checkbox','invite','toast','labs-default','region-default','legacy','once'];
/** The production hosts whose edge answers /diagnostics/region (hosting/next-cloudflare/worker.mjs). */
const REGION_HOSTS=new Set(['facemorph.me','next.facemorph.me']);
/**
 * Region default runs for the comparison period only (operator, 30 November 2026). From Monday 14 December 2026,
 * 00:00 Melbourne, debug reporting is opt-in everywhere again: no new region default, and a stored region default
 * (never an explicit choice) is forgotten, so that visitor is asked like anyone else.
 */
export const REGION_DEFAULT_UNTIL=Date.parse('2026-12-14T00:00:00+11:00');
/** The disclosure a choice was made against. Changing what is collected means bumping this. */
export const CONSENT_POLICY='trial-2026-10';
function readChoice(){
 let raw=null;try{raw=localStorage.getItem(CONSENT);}catch{return null;}
 if(raw==='on')return {choice:'on',basis:'legacy'};
 try{const value=JSON.parse(raw);if(value&&(value.choice==='on'||value.choice==='off'))return {choice:value.choice,basis:CONSENT_BASES.includes(value.basis)?value.basis:'legacy',at:typeof value.at==='string'?value.at:undefined,policy:typeof value.policy==='string'?value.policy:undefined};}catch{}
 return null;
}
/** Returns whether the choice actually persisted: a silent failure here is how "stays on until
 * you turn it off" quietly becomes "until you reload". A "no" is stored too, so it is respected. */
function remember(choice,basis){try{localStorage.setItem(CONSENT,JSON.stringify({choice,basis,at:new Date().toISOString().slice(0,10),policy:CONSENT_POLICY}));return true;}catch{return false;}}
/** The labs origin is a disclosed research surface: reporting starts on there, visibly. */
function labsOrigin(){try{return /^labs\./.test(globalThis.location?.hostname||'');}catch{return false;}}
function notice(status){window.dispatchEvent(new CustomEvent('facemorph-report-status',{detail:{status,...summary()}}));}
function environment(){
 const ua=navigator.userAgent,version=Number((ua.match(/(?:Firefox|FxiOS|Chrome|Chromium|CriOS|Edg|Version)\/(\d+)/)||[])[1])||undefined,ios=/iPhone|iPad|iPod/.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
 return {browserMajor:version,platform:ios?'ios':/Android/.test(ua)?'android':/Mac/.test(ua)?'macos':/Windows/.test(ua)?'windows':/Linux/.test(ua)?'linux':'other',browser:/Firefox|FxiOS/.test(ua)?'firefox':/Chrome|Chromium|CriOS|Edg/.test(ua)?'chromium':/Safari/.test(ua)?'safari':'other',...machine()};
}
/**
 * The machine facts that explain a timing after the fact: how many cores were available, how much
 * memory the browser admits to, whether cross-origin isolation (and therefore threads) was in
 * force. Coarse, bounded numbers already exposed to any page; nothing identifying.
 */
function machine(){
 const cores=Number(navigator.hardwareConcurrency);
 const memory=Number(navigator.deviceMemory);
 return {
  cores:Number.isInteger(cores)&&cores>0&&cores<=256?cores:undefined,
  memoryGb:Number.isFinite(memory)&&memory>0&&memory<=1024?Math.round(memory):undefined,
  isolated:typeof globalThis.crossOriginIsolated==='boolean'?globalThis.crossOriginIsolated:undefined
 };
}
function buildId(){try{return process.env.FACEMORPH_BUILD_ID||'development';}catch{return 'development';}}
const ERROR_KINDS=['aborted','memory','integrity','network','unsupported','timeout','storage','decode','stalled','http','unknown'];
/** Buckets an error by class without ever forwarding its message. */
function classify(error){
 const name=String(error?.name||''),text=String(error?.message||'');
 if(name==='AbortError')return 'aborted';
 // A download that went quiet, and a server (or something between) that answered with an error status, are the two
 // things a stopped download most needs told apart (4 December 2026). Both are read from the model cache's wording.
 if(error?.stalled===true||/stopped receiving data/i.test(text))return 'stalled';
 if(Number.isInteger(error?.status)&&error.status>0||/\(HTTP \d{3}\)|opaque response/.test(text))return 'http';
 if(name==='QuotaExceededError'||/quota|storage|disappeared|acquire again/i.test(text))return 'storage';
 if(name==='NotSupportedError'||/not supported|unsupported/i.test(text))return 'unsupported';
 if(name==='RangeError'||/out of memory|allocation|Array buffer allocation/i.test(text))return 'memory';
 if(/checksum|sha|integrity|verified|tamper/i.test(text))return 'integrity';
 if(name==='TimeoutError'||/timed out|timeout|deadline/i.test(text))return 'timeout';
 if(name==='TypeError'&&/fetch|network|load failed/i.test(text))return 'network';
 if(/download server|could not be downloaded/i.test(text))return 'network';
 if(/decode|codec|image could not|could not be read|could not prepare|cropp/i.test(text))return 'decode';
 return 'unknown';
}
const enabled=()=>consented;
/**
 * Consent and the job lifecycle are separate things, and conflating them is what made the
 * instrument useless. `withdraw` ends consent: in-flight sends are aborted, the staged buffer is
 * dropped and the session is forgotten. It deliberately does not touch `run` — a job that is
 * still going is still going, and if consent comes back it reports the rest of that same run.
 */
function withdraw(){
 consented=false;basis=null;session=null;staged=[];tally=null;
 for(const controller of aborters)controller.abort();aborters.clear();
 // Undelivered events and their sessionStorage mirror go too: a "no" that left them in place
 // let a later yes in the same tab deliver records from before the withdrawal.
 batch=[];if(batchTimer){clearTimeout(batchTimer);batchTimer=null;}
 try{sessionStorage.removeItem(BATCH_KEY);}catch{}
 // The local copy kept for "Email us" goes with them, for the same reason.
 localLog=[];try{sessionStorage.removeItem(LOG_KEY);}catch{}
 // The device id exists only to group one consenting device's runs. Withdrawal ends that.
 device=null;try{localStorage.removeItem(DEVICE);}catch{}
}
/** Idempotent. Saying yes twice must not restart the session or split a run across two of them. */
function begin(how){
 if(consented)return;
 consented=true;basis=CONSENT_BASES.includes(how)?how:'checkbox';session=crypto.randomUUID();
 try{device=localStorage.getItem(DEVICE);if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(device||'')){device=crypto.randomUUID();localStorage.setItem(DEVICE,device);}}catch{device=crypto.randomUUID();}
}
// Operator decision, 17 September: log generously and stage locally, so a tester who only
// decides to help *after* something breaks can still send what led up to it. Staging is memory
// only and never leaves the device: an upload still requires an explicit yes, and declining or
// turning reporting off discards the buffer. This replaces the earlier rule that prior records
// are never uploaded; it does not weaken "nothing is sent before consent".
const STAGE_LIMIT=500;
let staged=[];
// A staged record keeps the run and bundle it belongs to. Filling those in at flush time is how
// a mid-run yes used to file a finished run's events under whatever was current by then.
function stash(item){staged.push(item);if(staged.length>STAGE_LIMIT)staged.shift();}
/** Sends what was staged before consent, oldest first, once the tester agrees. */
function sendStaged(){const pending=staged;staged=[];if(pending.length)void deliver(pending);}
/**
 * A local copy of recent records, for the visitor to send by hand when the collector cannot be reached (4 December
 * 2026: a work laptop's network stopped model downloads, and its mail client was blocked too). It holds exactly the
 * allowlisted records the collector would get, staged or sent, and lives in this tab's session storage only: it
 * survives a refresh, never leaves the device on its own, and is cleared when reporting is turned off. The visitor
 * saves it as a file from the "Email us" link.
 */
const LOG_KEY='facemorph-debug-log-v1',LOG_LIMIT=400;
let localLog=(()=>{try{const saved=JSON.parse(sessionStorage.getItem(LOG_KEY)||'[]');return Array.isArray(saved)?saved.slice(-LOG_LIMIT):[];}catch{return [];}})();
function keep(item){
 localLog.push({at:new Date().toISOString(),run:item.run,provider:item.provider,...item.payload});
 if(localLog.length>LOG_LIMIT)localLog=localLog.slice(-LOG_LIMIT);
 try{sessionStorage.setItem(LOG_KEY,JSON.stringify(localLog));}catch{}
}
/** Whether reports reach the collector from here: a blocked collector is itself the finding on a filtered network. */
const transport={posts:0,ok:0,failed:0,last:'',lastAt:''};
function delivered(outcome){transport.posts++;outcome==='ok'?transport.ok++:transport.failed++;transport.last=outcome;transport.lastAt=new Date().toISOString();}
function record(payload,{terminal=false,run:own=run,provider:via=provider}={}){return {payload,run:own,bundle,provider:via,terminal};}
/**
 * Events leave in batches, not one POST each.
 *
 * The collector writes one KV key per request, and the Free plan allows 1,000 writes a day per
 * namespace. A single morph is about a hundred events, so 21 September spent 1,430 writes and the
 * collector began refusing — losing exactly the reports that were meant to explain a gigabyte
 * re-downloading. Grouping a run's events into one request costs one write instead of a hundred.
 *
 * A terminal event flushes immediately and keeps `keepalive`, so a closing page still reports.
 * Everything else waits for a short window, a full buffer, or that flush.
 */
const BATCH_WINDOW_MS=15000,BATCH_MAX=150,BATCH_ATTEMPTS=3;
let batch=[],batchTimer=null;
function flushBatch(){
 if(batchTimer){clearTimeout(batchTimer);batchTimer=null;}
 if(!batch.length)return;
 const items=batch;batch=[];
 persistBatch();
 void deliver(items);
}
// A wider window is only safe if the buffer cannot evaporate. A page that is closing or going
// into the background flushes what it holds — that is the moment a long-running job's record is
// most likely to be lost — and a delivery that fails puts its events back at the front for the
// next attempt rather than dropping them. Three attempts, then they are let go: a report is worth
// retrying, never worth growing without bound.
if(typeof globalThis.addEventListener==='function'){
 globalThis.addEventListener('pagehide',flushBatch);
 globalThis.addEventListener('visibilitychange',()=>{if(globalThis.document?.hidden)flushBatch();});
}
/**
 * The buffer survives a refresh.
 *
 * A wider batching window means more unsent events in memory at any moment, and a reload — which
 * is exactly what a visitor does when something looks stuck — would have taken them with it. The
 * pending events are mirrored into sessionStorage on every change and picked up on the next load,
 * so the reports that explain a bad run outlive the run.
 */
function persistBatch(){
 try{
  if(batch.length)sessionStorage.setItem(BATCH_KEY,JSON.stringify(batch.slice(-BATCH_MAX)));
  else sessionStorage.removeItem(BATCH_KEY);
 }catch{}
}
function recoverBatch(){
 let saved=null;
 try{saved=JSON.parse(sessionStorage.getItem(BATCH_KEY)||'null');}catch{}
 try{sessionStorage.removeItem(BATCH_KEY);}catch{}
 if(!Array.isArray(saved)||!saved.length)return;
 // Anything recovered has already survived one page, so it goes out at once rather than waiting
 // another window for a page that may not last either.
 void deliver(saved.filter(item=>item&&item.payload&&item.run).slice(0,BATCH_MAX));
}
function requeue(items){
 const keep=items.filter(item=>(item.attempts=(item.attempts||0)+1)<BATCH_ATTEMPTS);
 if(!keep.length)return;
 batch=keep.concat(batch).slice(0,BATCH_MAX);persistBatch();
 if(!batchTimer)batchTimer=setTimeout(flushBatch,BATCH_WINDOW_MS);
}
function send(payload,options){
 const item=record(payload,options);
 keep(item);
 if(!enabled()){stash(item);return;}
 batch.push(item);persistBatch();
 if(item.terminal||batch.length>=BATCH_MAX){flushBatch();return;}
 if(!batchTimer)batchTimer=setTimeout(flushBatch,BATCH_WINDOW_MS);
}
/** One outcome per run, not one per POST: nineteen failures behind one late success is a lie. */
function account(item,ok,once=false){
 if(!item.run)return;
 if(!tally||tally.run!==item.run)tally={run:item.run,sent:0,failed:0,once};
 ok?tally.sent++:tally.failed++;
 notice(tally.failed?'failed':'sent');
}
/**
 * `once` is "Send this report": the staged records of one failure go out under a throwaway
 * session with no device id, and no standing consent is created. Everything else requires it.
 */
async function deliver(items,once=null){
 if(!enabled()&&!once)return;
 // A one-shot was approved on its own; withdrawing standing consent does not cancel it (fm-szbf).
 const owners=once?onceAborters:aborters,sendingSession=once?once.session:session,controller=new AbortController();owners.add(controller);
 const live=()=>once?true:enabled()&&session===sendingSession;
 const timer=setTimeout(()=>controller.abort(),10000);
 const terminal=items.some(item=>item.terminal),lead=items[items.length-1];
 try{
  // keepalive, not sendBeacon: the collector requires the consent header, and that header is
  // exactly what keeps an unauthenticated POST at 403. sendBeacon cannot set one.
  // The batch carries its identity once; per-event fields stay exactly as they were.
  const body={schemaVersion:1,session:sendingSession,run:lead.run,...(once||!device?{}:{device}),consent:once?'once':basis||'legacy',provider:lead.provider,bundle:lead.bundle,
   events:items.map(item=>({...item.payload,...(item.run!==lead.run?{run:item.run}:{}),...(item.provider!==lead.provider?{provider:item.provider}:{})}))};
  const response=await fetch(collectorEndpoint(globalThis.location?.hostname),{method:'POST',credentials:'omit',keepalive:terminal,headers:{'Content-Type':'application/json','X-Facemorph-Diagnostics-Consent':'session-v1'},signal:controller.signal,body:JSON.stringify(body)});
  delivered(response.ok?'ok':'http-'+response.status);
  if(live())for(const item of items)account(item,response.ok,!!once);
  if(!response.ok&&!once&&live())requeue(items);
 }catch(error){delivered(controller.signal.aborted?'timeout':error?.name==='TypeError'?'network':'error');if(live()){for(const item of items)account(item,false,!!once);if(!once)requeue(items);}}
 finally{clearTimeout(timer);owners.delete(controller);}
}
/**
 * The first event of a run used to go out before the bundle hash was known, so nothing said
 * which bundle produced the run it opened. The start event is held until the bundle arrives, or
 * until the first thing that must follow it, whichever comes first.
 */
function openRun(){if(!pendingStart)return;const payload=pendingStart;pendingStart=null;send(payload);}
/**
 * The one fact a tester has to be able to hold: the reference of the run the record names. Emitted
 * when a run opens under consent — including a job already in progress when the tester says yes
 * mid-run — and again when it closes. It stands until the next open, so the DOM can keep it
 * selectable and copyable through the status churn in between instead of losing it to the next
 * POST. Never emitted without consent or without a run: the interface must not hand out an id
 * nothing was filed under.
 */
function reference(state,terminal){if(!consented||!run)return;window.dispatchEvent(new CustomEvent('facemorph-run-reference',{detail:{run,state,terminal}}));}
function terminate(event,extra={},notifyAnalytics=true){
 if(!run)return;
 // Product analytics hears every job end, consent or not: it carries closed vocabularies only.
 try{if(notifyAnalytics)jobEnded?.({action:runAction,outcome:event,provider,elapsedMs:Math.round(performance.now()-started),errorKind:extra.errorKind,errorStage:extra.errorStage});}catch{}
 openRun();send({event,elapsedMs:Math.round(performance.now()-started),...extra},{terminal:true});reference('closed',event);
}
// A phone that backgrounds mid-job is the device we most need the record from. Close the run
// from the last moment the page is certain to get: `hidden`.
function onHidden(){
 if(globalThis.document?.visibilityState!=='hidden'||!run||finished||interrupted)return;
 interrupted=true;terminate('interrupted',{},false);
}
if(typeof document!=='undefined')document.addEventListener('visibilitychange',onHidden);
/**
 * What the interface shows. The reference names the run something was actually filed under —
 * not the run that merely started — so a tester is never handed an id nothing was saved
 * against, and never the *previous* run's id either. It stands until the next run replaces it.
 */
function summary(){const of=tally?.run||'';return {enabled:consented,basis,reference:of,once:!!tally?.once,sent:tally?.sent||0,failed:tally?.failed||0,staged:staged.length,sendable:failedRun?staged.filter(item=>item.run===failedRun).length:0,failedRun:failedRun||'',persisted};}
// One file's network attempt during a model download (4 December 2026), in closed words and bounded numbers: which
// pinned file (its public manifest digest), which try, the site or the mirror, the HTTP status if one came back,
// how much of the file arrived, how long until the server answered and how long the try took, and why it ended.
const ATTEMPT_FAILURES=['stalled','http','opaque','network','timeout','integrity','oversize','no-body','storage','other','recovered','ok'];
// A file asked for again as small pieces after every try at it was cut short (15 December 2026): when that started
// (or, once pieces had rescued a file, that they were used first), and whether it recovered the file.
const PIECES_STEPS=['started','preferred','recovered','failed'];
const PIECES_LIMIT=40;
/** Where a model download that did not complete stopped, before or after the network (pumpDownloads). */
const DOWNLOAD_STEPS=['setup','approval','busy','route-failed','no-photo','error','incomplete','verify','not-kept','job','cancelled'];
const ATTEMPT_LIMIT=60;
const kb=n=>Number.isFinite(n)&&n>=0?Math.min(4194304,Math.round(n/1024)):undefined;
const mb=n=>Number.isFinite(n)&&n>=0?Math.min(4096,Math.round(n/1048576)):undefined;
const ms=n=>Number.isFinite(n)&&n>=0?Math.min(86400000,Math.round(n)):undefined;
const count=n=>Number.isInteger(n)&&n>=0&&n<=10000?n:undefined;
function attemptFields(event){
 return {asset:/^[a-f0-9]{64}$/.test(event.asset||'')?event.asset:undefined,
  attempt:Number.isInteger(event.attempt)&&event.attempt>0&&event.attempt<=100?event.attempt:undefined,
  mirror:typeof event.mirror==='boolean'?event.mirror:undefined,
  failure:ATTEMPT_FAILURES.includes(event.failure)?event.failure:undefined,
  retrying:typeof event.retrying==='boolean'?event.retrying:undefined,
  receivedKb:kb(event.received),assetKb:kb(event.size),attemptMs:ms(event.attemptMs),headersMs:ms(event.headersMs),
  httpStatus:Number.isInteger(event.httpStatus)&&event.httpStatus>=100&&event.httpStatus<=599?event.httpStatus:undefined,
  piece:Number.isInteger(event.piece)&&event.piece>=0&&event.piece<4096?event.piece:undefined,
  pieces:Number.isInteger(event.pieces)&&event.pieces>0&&event.pieces<=4096?event.pieces:undefined,
  piecesStep:PIECES_STEPS.includes(event.piecesStep)?event.piecesStep:undefined,
  tries:Number.isInteger(event.tries)&&event.tries>=0&&event.tries<=10000?event.tries:undefined};
}
/** Whether one more attempt row fits a run: piece summaries have their own allowance, so a long run keeps them. */
const attemptFits=(event,counts)=>PIECES_STEPS.includes(event.piecesStep)?counts.pieces++<PIECES_LIMIT:counts.attempts++<ATTEMPT_LIMIT;
let attemptsThisRun={attempts:0,pieces:0};
export const diagnostics={
 enable(value,how='checkbox'){
  if(value){
   // Already consented is a no-op, not a reset: turning it on again must never discard the run.
   const fresh=!consented;begin(how);persisted=remember('on',basis);
   notice('enabled');if(fresh){sendStaged();if(run)reference('open');}
  }else{withdraw();persisted=remember('off',CONSENT_BASES.includes(how)?how:'checkbox');notice('disabled');}
 },
 /**
  * "Send this report" after a failure: the owning failed attempt's staged records go out once,
  * and reporting stays off. `owner` names that attempt's run; without one it is the most recent
  * failed run. Staged records of any other run (another slot's photo preparation, a later job)
  * stay staged and are not sent (fm-szbf). The stored choice, including a refusal, is untouched.
  * Returns whether anything was sent. Under standing consent it just flushes.
  */
 sendOnce(owner){
  if(consented){flushBatch();return false;}
  const target=typeof owner==='string'&&owner?owner:failedRun;
  if(!target)return false;
  const pending=staged.filter(item=>item.run===target);
  if(!pending.length)return false;
  staged=staged.filter(item=>item.run!==target);if(target===failedRun)failedRun=null;
  void deliver(pending,{session:crypto.randomUUID()});
  return true;
 },
 /** Whether this visitor has answered (yes or no), so a first-visit prompt is shown once. */
 answered(){return readChoice()!==null;},
 /** The stored choice, for the interface to explain; null before any answer. */
 choice(){return readChoice();},
 // Restores a previous explicit opt-in: reporting stays on across reloads until it is turned off.
 // On the labs origin, a visitor who has never answered starts with reporting on.
 restore(){
  if(consented)return false;
  const saved=readChoice();
  if(saved?.choice==='on'&&saved.basis==='region-default'&&Date.now()>=REGION_DEFAULT_UNTIL){try{localStorage.removeItem(CONSENT);}catch{}return false;}
  if(saved?.choice==='on'){begin(saved.basis);notice('enabled');recoverBatch();return true;}
  if(!saved&&labsOrigin()){begin('labs-default');persisted=remember('on','labs-default');notice('enabled');return true;}
  return false;
 },
 /**
  * Where the visitor's country does not require opt-in consent (the site's edge answers, from Cloudflare's country
  * for the request), a visitor who has never answered starts with reporting on, visibly, with the same off control.
  * Global Privacy Control, Do Not Track, another host, an unknown country or any failure leaves it off. A later
  * explicit choice, either way, always wins and is never overwritten.
  */
 async regionDefault(fetchImpl=globalThis.fetch){
  if(Date.now()>=REGION_DEFAULT_UNTIL||consented||readChoice()!==null)return false;
  try{
   const nav=globalThis.navigator,loc=globalThis.location;
   if(nav?.globalPrivacyControl===true||nav?.doNotTrack==='1'||globalThis.doNotTrack==='1')return false;
   if(!REGION_HOSTS.has(loc?.hostname)||loc?.protocol!=='https:')return false;
   const response=await fetchImpl('/diagnostics/region',{cache:'no-store',credentials:'omit'});
   if(!response.ok)return false;
   const body=await response.json();
   if(body?.consentRequired!==false)return false;
  }catch{return false;}
  if(consented||readChoice()!==null)return false;
  begin('region-default');persisted=remember('on','region-default');notice('enabled');return true;
 },
 /** Send anything buffered now rather than at the end of the window. */
 flush(){flushBatch();},
 bundle(value){bundle=/^[a-f0-9]{64}$/.test(value||'')?value:undefined;openRun();},
 start(action,requestedProvider='auto'){
  provider=['auto','cpu','webgl','webgpu'].includes(requestedProvider)?requestedProvider:'auto';runAction=action==='morph'?'morph':action==='photo'?'photo':action==='face'?'face':'faces';
  run=crypto.randomUUID();started=performance.now();lastStageAt.clear();finished=false;interrupted=false;tally=null;attemptsThisRun={attempts:0,pieces:0};
  pendingStart={event:'start',action:action==='morph'?'morph':action==='photo'?'photo':'faces',...environment(),language:navigator.language.replace(/[^A-Za-z-]/g,'').slice(0,20),build:buildId()};
  if(bundle)openRun();
  notice(consented?'enabled':'disabled');if(consented)reference('open');
 },
 stage(stage,event={}){
  try{stageSeen?.(stage,event);}catch{}
  // Route facts travel with the route-admitted stage; they are closed vocabularies, not free text.
  if(stage==='route-admitted'&&run){openRun();send({event:'stage',stage,gpu:event.gpu,routeOutcome:event.routeOutcome,provider:['cpu','webgl','webgpu'].includes(event.provider)?event.provider:undefined,elapsedMs:Math.round(performance.now()-started)});return;}
  // C-02: a background canary failure names the route it dropped, so the record says why a
  // device left a route rather than only that it left one.
  if(stage==='canary-invalidated'&&run){openRun();send({event:'stage',stage,provider:['cpu','webgl','webgpu'].includes(event.provider)?event.provider:undefined,elapsedMs:Math.round(performance.now()-started)});return;}
  // R2-15: storage facts ride their own stage so an eviction story is readable from the
  // record alone — persisted flag and rounded megabytes, closed fields, nothing else.
  // Why the cache refused, lost or repaired an asset. A closed vocabulary, so the record can say
  // "quota-exceeded" or "missing-after-acquire" instead of leaving a re-download to inference.
  if(stage==='cache-trouble'&&run){openRun();send({event:'stage',stage,
   cacheStatus:['quota-exceeded','save-failed','storage-unavailable','missing-after-acquire','repairing','corrupt-removed'].includes(event.cacheStatus)?event.cacheStatus:undefined,
   elapsedMs:Math.round(performance.now()-started)});return;}
  if(stage==='download-attempt'&&run){if(!attemptFits(event,attemptsThisRun))return;openRun();send({event:'stage',stage,...attemptFields(event),elapsedMs:Math.round(performance.now()-started)});return;}
  if(stage==='storage'&&run){openRun();send({event:'stage',stage,persisted:event.persisted===true,usageMb:Number.isFinite(event.usageMb)?event.usageMb:undefined,quotaMb:Number.isFinite(event.quotaMb)?event.quotaMb:undefined,elapsedMs:Math.round(performance.now()-started)});return;}
  if(['cpu','webgl','webgpu','native-cpu','native-gpu'].includes(event.provider))provider=event.provider;
  if(!run||!allowedStages.has(stage))return;
  const timing=Number.isFinite(event.elapsedMs)?Math.round(event.elapsedMs):undefined,at=performance.now();
  if(timing===undefined&&at-(lastStageAt.get(stage)??-Infinity)<1000)return;
  lastStageAt.set(stage,at);openRun();
  const transfer={};
  if(stage==='asset-acquisition')for(const [key,source] of [['modelLoadedMb','loaded'],['modelTotalMb','total'],['networkLoadedMb','fetched'],['networkPlannedMb','fetchedTotal']]){
   if(Number.isFinite(event[source])&&event[source]>=0)transfer[key]=Math.min(4096,Math.round(event[source]/1048576));
  }
  send({event:'stage',stage,elapsedMs:Math.round(at-started),stageMs:timing,...transfer});
 },
 /**
  * A failure records where it happened and what kind it was, from closed vocabularies. The error's
  * own text is never sent: it can carry a filename, a URL or a user's input.
  */
 finish(status,error,context={}){
  if(!run||finished)return;finished=true;
  if(status==='failed')failedRun=run;
  terminate(status,{errorCode:error?(error.name==='AbortError'?'cancelled':'operation_failed'):undefined,errorStage:allowedStages.has(context.stage)?context.stage:undefined,errorKind:error?classify(error):undefined});
 },
 /**
  * A model download the visitor asked for (the model toast) is its own run, beside any job's: it opens with the
  * environment, records storage, progress by tenths and every failed or recovered file attempt, and closes with
  * where it stopped. Without it a download that "stopped" left no record at all (4 December 2026).
  */
 download(scope){
  const id=crypto.randomUUID(),began=performance.now();
  const attempts={attempts:0,pieces:0};let ended=false,lastTenth=-1;
  const at=()=>Math.round(performance.now()-began);
  const put=(payload,terminal=false)=>send(payload,{terminal,run:id,provider:'auto'});
  put({event:'start',action:'download',downloadScope:scope==='photo'?'photo':'route',...environment(),language:navigator.language.replace(/[^A-Za-z-]/g,'').slice(0,20),build:buildId()});
  return {
   run:id,
   storage(facts={}){if(!ended)put({event:'stage',stage:'storage',persisted:facts.persisted===true,usageMb:Number.isFinite(facts.usageMb)?facts.usageMb:undefined,quotaMb:Number.isFinite(facts.quotaMb)?facts.quotaMb:undefined,elapsedMs:at()});},
   progress(loaded,total){
    if(ended||!(total>0)||!Number.isFinite(loaded))return;
    const tenth=Math.min(10,Math.floor(loaded/total*10));if(tenth<=lastTenth)return;lastTenth=tenth;
    put({event:'stage',stage:'asset-acquisition',modelLoadedMb:mb(loaded),modelTotalMb:mb(total),elapsedMs:at()});
   },
   attempt(event){if(!ended&&attemptFits(event,attempts))put({event:'stage',stage:'download-attempt',...attemptFields(event),elapsedMs:at()});},
   finish(status,{step,error,assets,acquired,loaded,total}={}){
    if(ended)return;ended=true;
    const event=TERMINAL.has(status)?status:'failed';
    if(event==='failed')failedRun=id;
    put({event,elapsedMs:at(),downloadStep:DOWNLOAD_STEPS.includes(step)?step:undefined,
     errorCode:error?(error.name==='AbortError'?'cancelled':'operation_failed'):undefined,errorKind:error?classify(error):undefined,
     assets:count(assets),acquired:count(acquired),modelLoadedMb:mb(loaded),modelTotalMb:mb(total)},true);
    if(consented)window.dispatchEvent(new CustomEvent('facemorph-run-reference',{detail:{run:id,state:'closed',terminal:event}}));
   }
  };
 },
 /**
  * Everything this tab kept, as one object for the visitor to save and send by hand ("Email us", second click):
  * the same allowlisted records the collector takes, plus whether the collector could be reached from here.
  */
 exportLog(){
  return {format:'facemorph-debug-bundle-v1',createdAt:new Date().toISOString(),origin:globalThis.location?.origin||'',
   build:buildId(),bundle:bundle||null,reporting:consented?basis:'off',environment:environment(),
   transport:{...transport},records:localLog.slice()};
 },
 status(){return summary();},
 /** The event names that close a run. A run with none of these never finished reporting. */
 terminalEvents(){return new Set(TERMINAL);}
};

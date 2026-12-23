// Same bounded payload contract as hosting/next/server.py; never serialize request metadata.
export const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// This list is the collector's half of the contract and it silently fell behind the product's.
// reporting.mjs has been sending storage, photo-select/preview/crop/align/encode and cache-trouble
// for weeks; every one was rejected here with a 400, which is why four rounds of reports carried
// no storage record and the reason a gigabyte re-downloading could not be diagnosed.
// `worker.test.mjs` now pins this set against reporting.mjs's so they cannot drift again.
const stages=new Set('asset-acquisition runtime-loading model-loading model-loaded mapping-loading mapping canary canary-invalidated synthesis synthesis-complete alignment alignment-complete encoder-loading encoder-loaded encoder-correctness-check encoder-correctness-complete encoding encoding-complete mapping-complete original-cache-hit original-cached original-cache-invalid cache-unavailable fallback-cpu gpu-engine-fallback codec-loading face morph export route-admitted storage photo-select photo-preview photo-crop photo-align photo-encode cache-trouble download-attempt'.split(' '));
const fields=new Set('schemaVersion session run event action platform language build stage elapsedMs stageMs errorCode browser provider device browserMajor bundle gpu routeOutcome cores memoryGb isolated errorStage errorKind persisted usageMb quotaMb cacheStatus consent modelLoadedMb modelTotalMb networkLoadedMb networkPlannedMb downloadScope downloadStep assets acquired asset attempt mirror failure retrying receivedKb assetKb attemptMs headersMs httpStatus piece pieces piecesStep tries'.split(' '));
// gpu and routeOutcome answer why a device ended up on the path it did: whether the browser
// offered WebGPU at all, and whether a route was admitted, refused or never attempted. Both are
// closed vocabularies carrying no device detail beyond what provider/platform already say.
const enums={event:['start','stage','completed','cancelled','failed','interrupted'],action:['faces','morph','project','photo','download'],errorCode:['cancelled','operation_failed'],platform:['ios','android','macos','windows','linux','other'],browser:['safari','chromium','firefox','other'],provider:['cpu','webgl','webgpu','native-cpu','native-gpu','auto'],gpu:['webgpu','webgl-only','none'],routeOutcome:['admitted','canary-failed','unsupported','start-failed','superseded','interrupted','engine-stopped'],cacheStatus:['quota-exceeded','save-failed','storage-unavailable','missing-after-acquire','repairing','corrupt-removed'],errorKind:['aborted','memory','integrity','network','unsupported','timeout','storage','decode','stalled','http','unknown'],
 // A model download's own run (4 December 2026): which download, where it stopped, and why each file attempt ended.
 downloadScope:['route','photo'],
 downloadStep:['setup','approval','busy','route-failed','no-photo','error','incomplete','verify','not-kept','job','cancelled'],
 failure:['stalled','http','opaque','network','timeout','integrity','oversize','no-body','storage','other','recovered','ok'],
 // A file asked for again as small pieces after every try at it was cut short (15 December 2026).
 piecesStep:['started','preferred','recovered','failed'],
 // How the sender agreed: closed vocabulary mirrored from reporting.mjs CONSENT_BASES.
 consent:['checkbox','invite','toast','labs-default','region-default','legacy','once']};
export function checkedEvent(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||value.schemaVersion!==1||Object.keys(value).some(k=>!fields.has(k)))throw Error('fields');
 for(const key of ['session','run',...('device'in value?['device']:[])])if(typeof value[key]!=='string'||!UUID.test(value[key]))throw Error('identity');
 if(!('event'in value))throw Error('event');
 for(const [key,choices]of Object.entries(enums))if(key in value&&!choices.includes(value[key]))throw Error('enum');
 if('stage'in value&&!stages.has(value.stage))throw Error('stage');
 for(const key of ['elapsedMs','stageMs'])if(key in value&&(!Number.isInteger(value[key])||value[key]<0||value[key]>86400000))throw Error('timing');
 if('browserMajor'in value&&(!Number.isInteger(value.browserMajor)||value.browserMajor<1||value.browserMajor>9999))throw Error('version');
 if('cores'in value&&(!Number.isInteger(value.cores)||value.cores<1||value.cores>256))throw Error('cores');
 if('memoryGb'in value&&(!Number.isInteger(value.memoryGb)||value.memoryGb<1||value.memoryGb>1024))throw Error('memory');
 if('isolated'in value&&typeof value.isolated!=='boolean')throw Error('isolated');
 if('persisted'in value&&typeof value.persisted!=='boolean')throw Error('persisted');
 // Rounded megabytes only, bounded: enough to tell a denied persistence request from a quota
 // ceiling, and never precise enough to fingerprint a device's disk.
 for(const key of ['usageMb','quotaMb'])if(key in value&&(!Number.isInteger(value[key])||value[key]<0||value[key]>16*1024*1024))throw Error('storage');
 for(const key of ['modelLoadedMb','modelTotalMb','networkLoadedMb','networkPlannedMb'])if(key in value&&(!Number.isInteger(value[key])||value[key]<0||value[key]>4096))throw Error('transfer');
 if('errorStage'in value&&!stages.has(value.errorStage))throw Error('errorStage');
 // A pinned file's public manifest digest, never a URL; kilobytes and milliseconds bounded; booleans only.
 if('asset'in value&&(typeof value.asset!=='string'||! /^[a-f0-9]{64}$/.test(value.asset)))throw Error('asset');
 if('attempt'in value&&(!Number.isInteger(value.attempt)||value.attempt<1||value.attempt>100))throw Error('attempt');
 if('httpStatus'in value&&(!Number.isInteger(value.httpStatus)||value.httpStatus<100||value.httpStatus>599))throw Error('httpStatus');
 for(const key of ['receivedKb','assetKb'])if(key in value&&(!Number.isInteger(value[key])||value[key]<0||value[key]>4194304))throw Error('size');
 for(const key of ['attemptMs','headersMs'])if(key in value&&(!Number.isInteger(value[key])||value[key]<0||value[key]>86400000))throw Error('timing');
 for(const key of ['assets','acquired'])if(key in value&&(!Number.isInteger(value[key])||value[key]<0||value[key]>10000))throw Error('count');
 if('piece'in value&&(!Number.isInteger(value.piece)||value.piece<0||value.piece>=4096))throw Error('piece');
 if('pieces'in value&&(!Number.isInteger(value.pieces)||value.pieces<1||value.pieces>4096))throw Error('pieces');
 if('tries'in value&&(!Number.isInteger(value.tries)||value.tries<0||value.tries>10000))throw Error('tries');
 for(const key of ['mirror','retrying'])if(key in value&&typeof value[key]!=='boolean')throw Error(key);
 if('language'in value&&(typeof value.language!=='string'||! /^[A-Za-z-]{2,20}$/.test(value.language)))throw Error('language');
 if('bundle'in value&&(typeof value.bundle!=='string'||! /^[a-f0-9]{64}$/.test(value.bundle)))throw Error('bundle');
 if('build'in value&&(typeof value.build!=='string'||! /^[A-Za-z0-9._-]{1,80}$/.test(value.build)))throw Error('build');
 return {...value};
}

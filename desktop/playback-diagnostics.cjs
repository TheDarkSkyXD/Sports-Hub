const {createHmac,randomBytes}=require('node:crypto');
const {targetTraceId}=require('../lib/playback/trace-context.cjs');

const phases=new Set(['capture','replay','isolated','decode']);
const networkEvents=new Set(['request','redirect','response','completed','error']);
const retainedEvents=new Set(['selected','error','finish']);
function retainedEvent(item){
  return retainedEvents.has(item.event)&&!(item.phase==='replay'&&item.event==='finish'&&item.result==='completed');
}
const resourceTypes=new Set(['mainFrame','subFrame','stylesheet','script','xhr','media','webSocket','object','other']);
const reasons=new Set(['deadline','timeout','cancelled','upstream','upstream-http','offline','capacity','playback',
  'unverified','unrecognized-player','frame-detached','script-failed','selection-changed','window-closed','player-network-error',
  'request-budget','byte-budget','connect-budget','frame-budget','tunnel-budget','no-feed','unsupported','invalid-media','resolution','conversion']);
const errors=new Map([['net::ERR_ABORTED','aborted'],['net::ERR_TIMED_OUT','timeout'],['net::ERR_CONNECTION_TIMED_OUT','timeout'],
  ['net::ERR_NAME_NOT_RESOLVED','dns'],['net::ERR_CONNECTION_REFUSED','connection'],['net::ERR_CONNECTION_RESET','connection'],
  ['net::ERR_CERT_AUTHORITY_INVALID','tls'],['net::ERR_CERT_DATE_INVALID','tls'],['net::ERR_SSL_PROTOCOL_ERROR','tls'],
  ['net::ERR_BLOCKED_BY_CLIENT','blocked'],['net::ERR_FAILED','failed']]);
const bounded=(value,max)=>Number.isFinite(value)?Math.min(max,Math.max(0,Math.round(value))):0;

function createPlaybackDiagnostics({now=Date.now}={}){
  const traces=new Map();
  const secret=randomBytes(32);
  const digest=(kind,value)=>createHmac('sha256',secret).update(kind).update('\0').update(value).digest('hex');
  const clock=()=>bounded(now(),Number.MAX_SAFE_INTEGER);
  function prune(at){for(const [id,trace] of traces)if(at-trace.updatedAt>=30*60_000)traces.delete(id);}
  function begin(phase,traceId){
    const at=clock();prune(at);
    if(!phases.has(phase))throw new Error('Invalid diagnostic phase');
    const id=typeof traceId==='string'&&/^[a-f0-9]{64}$/.test(traceId)?traceId:randomBytes(32).toString('hex');
    let trace=traces.get(id);
    if(!trace){
      if(traces.size>=64)traces.delete(traces.keys().next().value);
      trace={traceId:id,startedAt:at,updatedAt:at,events:[]};traces.set(id,trace);
    }
    const operationId=randomBytes(16).toString('hex');
    let ended=false;
    function append(event,fields){
      const current=clock();prune(current);
      if(ended||traces.get(id)!==trace)return;
      trace.updatedAt=current;
      const next={atMs:bounded(current-trace.startedAt,30*60_000),operationId,phase,event,...fields};
      if(trace.events.length>=64){
        const removable=trace.events.findIndex(item=>!retainedEvent(item));
        if(removable<0&&!retainedEvent(next))return;
        trace.events.splice(removable<0?0:removable,1);
      }
      trace.events.push(next);
    }
    function identifiers(details){
      const fields={};
      if(Number.isSafeInteger(details?.id)&&details.id>=0)fields.requestId=digest('request',`${operationId}:${details.id}`);
      try{
        const frame=details?.frame;
        if(Number.isSafeInteger(frame?.processId)&&Number.isSafeInteger(frame?.routingId))
          fields.frameId=digest('frame',`${operationId}:${frame.processId}:${frame.routingId}`);
      }catch{}
      return fields;
    }
    append('start',{});
    return {
      network(event,details){
        if(ended||!networkEvents.has(event))return;
        const fields=identifiers(details);
        fields.resourceType=resourceTypes.has(details?.resourceType)?details.resourceType:'other';
        if(typeof details?.url==='string'&&details.url.length<=16384){
          try{const url=new URL(details.url);if(['https:','http:','wss:','ws:'].includes(url.protocol))fields.url={fingerprint:digest('url',details.url)};}catch{}
        }
        if(event==='redirect'&&typeof details?.redirectURL==='string'&&details.redirectURL.length<=16384)
          fields.redirect={fingerprint:digest('url',details.redirectURL)};
        if(Number.isInteger(details?.statusCode)&&details.statusCode>=100&&details.statusCode<=599)fields.status=details.statusCode;
        if(event==='error')fields.error=errors.get(details?.error)||'other';
        append(event,fields);
      },
      selected(details){append('selected',{...identifiers(details),selection:'selected'});},
      finish(result){
        const kind=result?.kind;
        const outcome=result?.deferred===true?'deferred':kind==='playable'||kind==='decoded'?'decoded':
          ['incomplete','no-feed','failed','deferred','ended','unavailable','completed','conversion-failed','cancelled'].includes(kind)?kind:
          result===null?'cancelled':typeof result?.url==='string'?'captured':'incomplete';
        append('finish',{result:outcome,...(reasons.has(result?.reason)?{reason:result.reason}:{}),
          ...(Number.isInteger(result?.statusCode)&&result.statusCode>=100&&result.statusCode<=599?{status:result.statusCode}:{})});
        ended=true;
      },
    };
  }
  function snapshot(){
    prune(clock());
    return {traces:[...traces.values()].map(trace=>({traceId:trace.traceId,events:trace.events.map(event=>({
      ...event,...(event.url?{url:{...event.url}}:{}),...(event.redirect?{redirect:{...event.redirect}}:{}),
    }))}))};
  }
  return {begin,snapshot};
}

module.exports={createPlaybackDiagnostics,targetTraceId};

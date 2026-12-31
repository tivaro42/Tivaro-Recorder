import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { startCaptureWorker, xtreamBase, liveChannelCount } from './capture.mjs';

export function jobFor(body, now=Date.now()) {
  const { id, title, channelId, startMs, endMs, immediate } = body;
  if (typeof id !== "string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      typeof title !== 'string' || !title.trim() || title.length > 200 ||
      typeof channelId !== 'string' || !/^\d{1,20}$/.test(channelId) ||
      !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
      startMs < now-120000 || startMs > now+31*86400000 || endMs <= Math.max(startMs,now) ||
      endMs-startMs>43200000 || typeof immediate !== 'boolean' ||
      (immediate && Math.abs(startMs-now)>120000)) throw Error('Invalid booking');
  return { id, title, channelId, startMs, endMs, immediate, sourceId:'local', recorderId:'local',
    status:'scheduled', acknowledged:true, latestStartMs:immediate?Math.min(now+120000,endMs):endMs };
}

export async function localRecorder({stateDir,directories,getStorage,isLanAddress}) {
  const path=join(stateDir,'lan.json');
  let settings={};
  try { settings=JSON.parse(await readFile(path,'utf8')); } catch(e){ if(e.code!=='ENOENT')throw e; }
  const seen=new Map();
  const worker=await startCaptureWorker({
    stateDir:join(stateDir,'lan'),directories,getStorage,
    getAccount:()=>({recorderId:'local',sources:settings.playlist?[{id:'local',playlist:settings.playlist}]:[]}),
    api:async action=>action==='recordingPending'?{jobs:[]}:{}
  });
  return {
    worker,
    form(token,escape){
      return `<section class="card"><h2>Local recording</h2><p>No Google account required. Save storage and add the same Xtream provider used in Tivaro. Use only on a trusted home network.</p>
      ${settings.key?`<p>Device key for ${escape(settings.playlist.name)}</p><code>${settings.key}</code>`:''}
      <form action="/lan" method="post"><input type="hidden" name="token" value="${token}">
      <label class="field">Playlist name<input name="label" required maxlength="60"></label>
      <label class="field">Server URL<input name="host" type="url" required></label>
      <label class="field">Username<input name="user" required></label>
      <label class="field">Password<input type="password" name="password" required></label>
      <button>Test and save local playlist</button>
      ${settings.key?'<button name="rotate" value="1" formnovalidate>Replace device key</button>':''}</form></section>`;
    },
    async configure(fields){
      let playlist=settings.playlist;
      if(!fields.has('rotate')){
        if(worker.list().some(j=>['recording','scheduled'].includes(j.status)))throw Error();
        playlist={type:'XTREAM',name:fields.get('label')?.trim(),serverUrl:fields.get('host')?.trim(),
          username:fields.get('user')?.trim(),password:fields.get('password')};
        if(!playlist.name || !playlist.username || !playlist.password || xtreamBase(playlist).search ||
          !await liveChannelCount(playlist))throw Error();
      }
      if(!playlist)throw Error();
      const next={playlist,key:randomBytes(18).toString('base64url')};
      await writeFile(path+'.tmp',JSON.stringify(next),{mode:0o600});
      await rename(path+'.tmp',path);
      settings=next;
    },
    async handle(req,res){
      const fail=code=>res.writeHead(code).end();
      const client=req.socket.remoteAddress?.replace(/^::ffff:/,'');
      if(!settings.key || req.method!=='POST' || req.headers.origin ||
         !(client==='127.0.0.1'||isLanAddress(client)))return fail(403);
      const chunks=[];
      let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>4096)return fail(413);chunks.push(chunk);}
      const text=Buffer.concat(chunks).toString('utf8');
      const mac=createHmac('sha256',settings.key).update(text).digest();
      const signature=Buffer.from(req.headers['x-tivaro-signature']??'','base64');
      if(signature.length!==mac.length || !timingSafeEqual(signature,mac))return fail(403);
      try{
        const body=JSON.parse(text);
        const now=Date.now();
        for(const [nonce,expiry] of seen)if(expiry<now)seen.delete(nonce);
        if(!Number.isSafeInteger(body.time)|| Math.abs(now-body.time)>120000 ||
            typeof body.nonce!=='string'||seen.has(body.nonce)||seen.size>=2048)return fail(409);
        seen.set(body.nonce,body.time+120000);
        if(!getStorage())return fail(503);
        let result;
        switch(body.action){
          case 'target':result={name:settings.playlist.name};break;
          case 'enqueue':await worker.enqueue(jobFor(body));result={accepted:true};break;
          case 'list':result={jobs:worker.list()};break;
          case 'stop':await worker.stop(body.id);result={accepted:true};break;
          default:return fail(400);
        }
        const response=JSON.stringify({...result,nonce:body.nonce});
        res.writeHead(200,{'Content-Type':'application/json','X-Tivaro-Signature':createHmac('sha256',settings.key).update(response).digest('base64')}).end(response);
      }catch{return fail(400);}
    }
  };
}

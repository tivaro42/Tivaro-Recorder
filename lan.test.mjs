import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac,randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp,rm,readdir,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { jobFor } from './local.mjs';

test('rejects an arbitrary stream URL',()=>{
  assert.throws(()=>jobFor({id:randomUUID(),channelId:'https://provider/live',title:'News',immediate:true,startMs:1,endMs:60000},1));
});
test('local login, storage test, source test, authenticated recording and replay protection',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'lan-'));
  const provider=createServer((req,res)=>{
    if(req.url.startsWith('/player_api.php'))return res.end('[{"stream_id":123}]');
    if(req.url.endsWith('/123.ts')){
      const packet=Buffer.alloc(188*30);
      for(let i=0;i<packet.length;i+=188)packet[i]=71;
      const interval=setInterval(()=>res.write(packet),100);
      res.on('close',()=>clearInterval(interval));
    }else res.writeHead(404).end();
  }).listen(0,'127.0.0.1');
  await once(provider,'listening');
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  probe.close();
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['server.mjs'],{env:{...process.env,PORT:port,RECORDER_ADMIN_PASSWORD:'test-only-password',
    RECORDER_STATE_DIR:dir,RECORDER_LOCAL_DIR:dir,RECORDER_DISCOVER_LAN:'0'},stdio:'inherit'});
  t.after(async()=>{child.kill();provider.closeAllConnections();provider.close();await rm(dir,{recursive:true,force:true});});
  let html;
  for(let i=0;i<50 && !html;i++){await sleep(100);html=await fetch(origin).then(r=>r.text()).catch(()=>null);}
  const token=html.match(/name="token" value="([^"]+)"/)[1];
  let cookie='';
  const post=(path,fields)=>fetch(origin+path,{method:'POST',redirect:'manual',headers:{origin,cookie},body:new URLSearchParams({token,...fields})});
  const login=await post('/login',{username:'admin',password:'test-only-password'});
  assert.equal(login.status,303);
  cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('/storage',{mode:'local',action:'save'})).status,303);
  assert.equal((await post('/lan',{label:'Demo',host:'http://127.0.0.1:'+provider.address().port,user:'u',password:'p'})).status,303);
  const settings=await fetch(origin+'/settings',{headers:{cookie}}).then(r=>r.text());
  assert.match(settings,/Enable Google remote recording/);
  const key=settings.match(/<code>([\w-]{24})<\/code>/)[1];
  const sign=body=>createHmac('sha256',key).update(body).digest('base64');
  const send=async(data,nonce=randomUUID(),valid=true)=>{
    const body=JSON.stringify({...data,time:Date.now(),nonce});
    const res=await fetch(origin+'/lan/jobs',{method:'POST',headers:{'X-Tivaro-Signature':valid?sign(body):'bad'},body});
    if(!res.ok)return res.status;
    const text=await res.text();
    assert.equal(sign(text),res.headers.get('x-tivaro-signature'));
    assert.equal(JSON.parse(text).nonce,nonce);
    return JSON.parse(text);
  };
  assert.equal(await send({action:'target'},'bad',false),403);
  assert.equal((await send({action:'target'},'test')).name,'Demo');
  assert.equal(await send({action:'target'},'test'),409);
  const job={action:'enqueue',id:randomUUID(),title:'Demo',channelId:'123',startMs:Date.now(),endMs:Date.now()+8500,immediate:true};
  assert.ok((await send(job)).accepted);
  assert.equal(await send({...job,id:randomUUID()}),400);
  for(let i=0;i<15;i++){
    await sleep(1000);
    if((await send({action:'list'})).jobs[0]?.status==='completed')break;
  }
  assert.equal((await send({action:'list'})).jobs[0].status,'completed');
  assert.ok((await readFile(join(dir,'Tivaro Demo '+job.id+'.ts'))).length>=188);
});

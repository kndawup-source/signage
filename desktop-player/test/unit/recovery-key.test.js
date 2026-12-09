'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {selectTrustedKeys,signManifest,verifyManifest}=require('../../src/lib/update-manifest');
const {StatusReporter}=require('../../src/lib/reporter');
function key(id,epoch){const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');return {pub:{id,epoch,public_key_pem:publicKey.export({type:'spki',format:'pem'}).toString()},priv:privateKey.export({type:'pkcs8',format:'pem'}).toString()};}
const old=key('old',1),recovery=key('recovery',2),future=key('future',3),rogue=key('rogue',99);
const payload={product:'clinic-signage-player',version:'1.2.12',expires_at:'2099-01-01T00:00:00Z',files:{},release_sequence:2,key_epoch:2,min_key_epoch:2};
test('old PC rejects recovery signature; new PC verifies it',()=>{
 const doc=JSON.stringify(signManifest(payload,recovery.priv,'recovery'));
 assert.throws(()=>verifyManifest(doc,[old.pub]),/manifest_key_unknown/);
 assert.equal(verifyManifest(doc,selectTrustedKeys([recovery.pub],[old.pub],2)).version,'1.2.12');
});
test('recovery ignores legacy trust list even if it claims a newer epoch',()=>{
 assert.deepEqual(selectTrustedKeys([recovery.pub],[old.pub,rogue.pub],2).map(k=>k.id),['recovery']);
});
test('signed newer authoritative list is preserved without resurrecting removed keys',()=>{
 assert.deepEqual(selectTrustedKeys([recovery.pub],[future.pub],2,3,2).map(k=>k.id),['future']);
 assert.deepEqual(selectTrustedKeys([recovery.pub],[old.pub,future.pub],2,2,2).map(k=>k.id),['future']);
 assert.deepEqual(selectTrustedKeys([future.pub],[recovery.pub],3,2,2).map(k=>k.id),['future']);
});
test('error backoff lasts 10 minutes despite urgent requests; reconnection triggers immediate report',async()=>{
 let now=100000,calls=0;const r=new StatusReporter({rpc:async()=>{calls++;throw Error('offline')},getKey:()=> 'key',deviceId:()=> 'device',buildReport:()=>({}),log:()=>{},now:()=>now});
 r.nextAt=0;await r.tick();assert.equal(calls,1);r.poke();now+=599999;await r.tick();assert.equal(calls,1);
 r.connectionRestored();await r.tick();assert.equal(calls,2);
});
test('stale failed report cannot delay a new TV connection',async()=>{
 let reject;let key='old';const r=new StatusReporter({rpc:()=>new Promise((_,rej)=>{reject=rej}),getKey:()=>key,deviceId:()=> 'device',buildReport:()=>({}),log:()=>{},now:()=>100000});
 r.nextAt=0;const p=r.tick();key='new';r.resetConnection();reject(Error('offline'));await p;assert.equal(r.retryUntil,0);assert.equal(r.nextAt,0);
});
test('release bundle trusts only recovery generation',()=>{
 const config=require('../../src/update-keys.json');
 assert.equal(config.min_key_epoch,2);
 assert.deepEqual(config.keys.map(k=>k.id),['dasaft-2026-12-recovery']);
 assert.deepEqual(selectTrustedKeys(config.keys,[old.pub],2).map(k=>k.id),['dasaft-2026-12-recovery']);
});
test('window placement mutes hidden or missing display and restores when visible',()=>{
 const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
 const src=fs.readFileSync(path.join(__dirname,'../../src/main.js'),'utf8');
 let target={}, muted=[];const ctx={mainWindow:{isVisible:()=>true,webContents:{setAudioMuted:x=>muted.push(x)}},mode:'player',userHidden:false,displayState:{},currentTarget:()=>target,log(){},presentation:{place(){}},readConfig:()=>({}),placing:false,workstation:false,process,windowBounds:null,reporter:{poke(){}}};
 vm.createContext(ctx);vm.runInContext(src.slice(src.indexOf('function placeWindow('),src.indexOf('// Serialize CSS swaps')),ctx);
 ctx.placeWindow();ctx.userHidden=true;ctx.placeWindow();ctx.userHidden=false;target=null;ctx.placeWindow();target={};ctx.placeWindow();
 assert.deepEqual(muted,[false,true,true,false]);
});

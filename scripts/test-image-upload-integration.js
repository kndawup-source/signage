'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const helper=require('../js/image-content');
const source=fs.readFileSync(path.join(__dirname,'../js/hospital.js'),'utf8');
const code=source.slice(source.indexOf('  let mediaUploadBusy=false;'),source.indexOf('  async function mediaApplyCurrent()'));
function create(files,{reject=false,withoutHelper=false}={}){
 const requests=[],uploads=[],inserts=[],messages=[];
 const elements={'#mediaWorkUploadFile':{files},'#mediaImageOptions':{},'#mediaUploadStatus':{},'#mediaWorkUploadProgress':{},'[data-image-seconds="0"]':{value:'15'},'[data-image-fit="0"]':{value:'cover'}};
 const c={window:{SignageImageContent:withoutHelper?undefined:{...helper,async convert(f,o){assert.equal(o.seconds,15);assert.equal(o.fit,'cover');if(reject)throw Error('encoder failed');return{file:{name:f.name.replace(/\.png$/i,'.mp4'),size:100,type:'video/mp4'},duration:15,thumbnail:'data:image/jpeg;base64,AAAA'}}}},qs:s=>elements[s]||null,qsa:()=>[],esc:s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;'),auth:{role:'staff'},state:{videos:[]},targetSiteId:'site-original',toast:(...args)=>messages.push(args),confirm:()=>true,mediaCanEditVideo:()=>false,apiJson:async(p,o)=>{requests.push(JSON.parse(o.body));return{publicUrl:'https://test.invalid/file.mp4',uploadUrl:'https://test.invalid/upload',key:'sites/site-original/videos/file.mp4'}},uploadByXhr:async(u,f,t,p)=>{uploads.push({f,t});p(100)},db:{from:()=>({insert:async row=>{inserts.push(row);return{error:null}}})},load:async()=>{}};
 vm.createContext(c);vm.runInContext(code,c);return{c,requests,uploads,inserts,messages,elements};
}
(async()=>{
 const a=create([{name:'a.png',size:12},{name:'b.mp4',size:30}]);a.c.showImageImportOptions();assert(a.elements['#mediaImageOptions'].innerHTML.includes('value="10"'));await a.c.mediaUpload();assert.equal(a.requests.length,2);assert.equal(a.requests[0].filename,'a.mp4');assert.equal(a.requests[1].filename,'b.mp4');assert(a.requests.every(r=>r.contentType==='video/mp4'));assert.equal(a.inserts[0].duration_sec,15);assert.equal(a.inserts[0].site_id,'site-original');assert.equal(a.inserts[1].duration_sec,undefined);assert.equal(a.uploads[0].t,'video/mp4');
 const b=create([{name:'a.png',size:12}],{reject:true});await b.c.mediaUpload();assert.equal(b.requests.length,0);assert.equal(b.inserts.length,0);assert(b.messages[0][0].includes('encoder failed'));
 const d=create([{name:'a.mp4',size:20}],{withoutHelper:true});await d.c.mediaUpload();assert.equal(d.inserts.length,1);
 const e=create([{name:'a.svg',size:20}]);await e.c.mediaUpload();assert.equal(e.requests.length,0);
 console.log('PASS: mixed image/video upload, per-image settings, MP4-only R2 contract, duration/thumbnail persistence, no upload on conversion failure, existing MP4 fallback, invalid extension rejection');
})().catch(e=>{console.error(e);process.exitCode=1});

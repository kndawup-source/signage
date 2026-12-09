/* Clinic Signage Player offline runtime — v2.36.9 (asset revision 8) */
'use strict';
const VERSION='2.36.9';
// 웹 버전 표기(VERSION)와 별개인 화면 리소스 리비전. 화면 파일을 바꾸면 js/version.js·player.html 과 함께 올린다.
const ASSET_REV=8;
const Q=`v=${VERSION}&r=${ASSET_REV}`;
const SHELL_CACHE=`clinic-signage-player-shell-${VERSION}-r${ASSET_REV}`;
const MEDIA_CACHE='clinic-signage-playlist-media-v1';
const RUNTIME_CACHE=`clinic-signage-player-runtime-${VERSION}-r${ASSET_REV}`;
const SUPABASE_CDN='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js';
const SUPABASE_VENDOR='/vendor/supabase-js-2.118.0.umd.js';
const SHELL=[
  '/player.html',
  `/css/app.css?${Q}`,
  `/js/boot.js?${Q}`,
  `/js/config.js?${Q}`,
  `/js/player-fastboot.js?${Q}`,
  `/js/version.js?${Q}`,
  `/js/common.js?${Q}`,
  `/js/player.js?${Q}`,
  SUPABASE_VENDOR
];
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const cache=await caches.open(SHELL_CACHE);
    // 같은 서버의 화면 파일은 모두 받아야 설치를 마친다. 하나라도 실패하면 설치를 취소해
    // 이전 서비스워커(이전 화면 파일 캐시)가 그대로 오프라인 송출을 맡는다.
    for(const url of SHELL)await cache.add(new Request(new URL(url,self.location.origin).href,{mode:'same-origin',cache:'reload'}));
    // CDN 사본은 선택 사항 (예전 boot.js 호환). 실패해도 동봉본으로 재생된다.
    try{await cache.add(new Request(SUPABASE_CDN,{mode:'cors',cache:'reload'}));}catch(_){}
    await self.skipWaiting();
  })());
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    const names=await caches.keys();
    await Promise.all(names.filter(n=>(n.startsWith('clinic-signage-player-shell-')&&n!==SHELL_CACHE)||(n.startsWith('clinic-signage-player-runtime-')&&n!==RUNTIME_CACHE)).map(n=>caches.delete(n)));
    await self.clients.claim();
  })());
});
function parseRange(value,size){
  const m=/bytes=(\d*)-(\d*)/.exec(value||'');if(!m)return null;
  let start=m[1]?Number(m[1]):0,end=m[2]?Number(m[2]):size-1;
  if(!m[1]&&m[2]){const suffix=Number(m[2]);start=Math.max(0,size-suffix);end=size-1;}
  if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||start>=size||end<start)return null;
  return {start,end:Math.min(end,size-1)};
}
async function cachedVideoResponse(request){
  const cache=await caches.open(MEDIA_CACHE);
  const full=await cache.match(request.url);if(!full)return null;
  const rangeHeader=request.headers.get('range');if(!rangeHeader)return full;
  const blob=await full.blob(),range=parseRange(rangeHeader,blob.size);if(!range)return new Response(null,{status:416,headers:{'Content-Range':`bytes */${blob.size}`}});
  const body=blob.slice(range.start,range.end+1,blob.type||full.headers.get('content-type')||'video/mp4');
  const headers=new Headers(full.headers);headers.set('Accept-Ranges','bytes');headers.set('Content-Range',`bytes ${range.start}-${range.end}/${blob.size}`);headers.set('Content-Length',String(range.end-range.start+1));
  return new Response(body,{status:206,statusText:'Partial Content',headers});
}
function runtimeKey(request){
  const url=new URL(request.url);
  return new Request(url.href,{method:'GET'});
}
async function networkFirst(request,fallback,{cacheRuntime=true}={}){
  const key=runtimeKey(request);
  try{
    const response=await fetch(request);
    if(cacheRuntime&&response&&response.ok){const cache=await caches.open(RUNTIME_CACHE);try{await cache.put(key,response.clone());}catch(_){} }
    return response;
  }catch(_){
    if(fallback)return fallback();
    if(cacheRuntime){const runtime=await caches.open(RUNTIME_CACHE),hit=await runtime.match(key);if(hit)return hit;}
    return Response.error();
  }
}
self.addEventListener('fetch',event=>{
  const request=event.request;if(request.method!=='GET')return;
  const url=new URL(request.url);
  if(request.destination==='video'){
    event.respondWith((async()=>{
      // Complete, previously downloaded media should play locally, without a second R2 round trip.
      // Cache entries are keyed by exact URL (including query string).
      try{const cached=await cachedVideoResponse(request);if(cached)return cached;}catch(_){}
      try{const response=await fetch(request);if(response&&response.status<500)return response;}catch(_){}
      return Response.error();
    })());return;
  }
  if(request.mode==='navigate'&&url.origin===self.location.origin&&url.pathname==='/player.html'){
    event.respondWith(networkFirst(request,async()=>{const cache=await caches.open(SHELL_CACHE);return (await cache.match('/player.html'))||Response.error();},{cacheRuntime:false}));return;
  }
  if(url.origin===self.location.origin&&(['/js/player.js','/js/player-fastboot.js','/js/common.js','/js/config.js','/js/version.js','/js/boot.js','/css/app.css','/player-release.json',SUPABASE_VENDOR].includes(url.pathname))){
    event.respondWith((async()=>{const shell=await caches.open(SHELL_CACHE),hit=await shell.match(request);if(hit)return hit;return networkFirst(request,async()=>{const runtime=await caches.open(RUNTIME_CACHE);return (await runtime.match(runtimeKey(request)))||Response.error();});})());return;
  }
  if(request.url===SUPABASE_CDN){
    event.respondWith(networkFirst(request,async()=>{const shell=await caches.open(SHELL_CACHE);return (await shell.match(SUPABASE_CDN))||Response.error();}));
  }
});

(function () {
  'use strict';
  const { db, qs, esc } = Signage;
  const key = new URLSearchParams(location.search).get('key');
  /* preview=1: staff "실제 화면 보기" tab. It plays the same state but must never report as the
     TV (status/heartbeat/"stopped" on close), download the playlist into the staff PC cache,
     or install the kiosk service worker. */
  const PREVIEW = new URLSearchParams(location.search).get('preview') === '1';
  let intentionalNavigation = false;
  const root = qs('#playerRoot');
  const savedKey = `clinic-signage:last-state:${key || 'none'}`;
  const EMERGENCY_CACHE = 'clinic-signage-emergency-v1';
  const MAX_EMERGENCY_CACHE_BYTES = 250 * 1024 * 1024;
  const PLAYLIST_MEDIA_CACHE = 'clinic-signage-playlist-media-v1';
  // Shared across TV tabs; never prune another TV's active media during sync.
  const OFFLINE_READY_KEY = `clinic-signage:offline-ready:${key || 'none'}`;
  const OFFLINE_CACHE_META_KEY = `clinic-signage:offline-cache-meta:${key || 'none'}`;
  const SHARED_CACHE_GUARD_PREFIX = 'clinic-signage:cache-guard:';
  const CACHE_GUARD_TTL_MS = 45*24*60*60*1000;
  const SWITCH_FAILURE_COOLDOWN_MS = 5*60*1000;
  const OFFLINE_CACHE_USAGE_RATIO = 0.82;
  // Defer large offline playlist downloads until the player has settled.
  // This is deliberately less aggressive than starting 30s after boot: a full R2
  // download can compete with the current clip and its next-slot range request.
  const OFFLINE_CACHE_START_DELAY_MS = 15000;
  const OFFLINE_CACHE_RETRY_MS = 20000;
  const OFFLINE_CACHE_NOT_FOUND_RETRY_MS = 30*60*1000;
  const OFFLINE_CACHE_QUOTA_RETRY_MS = 5*60*1000;
  const OFFLINE_CACHE_MAX_RETRY_MS = 30*60*1000;
  const MIN_ACTIVE_BUFFER_FOR_OFFLINE_SEC = 4;
  const APP_VERSION = String(window.CLINIC_SIGNAGE_VERSION || '2.35.76');
  // 화면 리소스 리비전(웹 버전 표기와 별개). 같은 웹 버전에서 화면 파일만 바뀌어도 영상 경계에서 새로고침한다.
  const APP_ASSET_REV = Number.parseInt(window.CLINIC_SIGNAGE_ASSET_REV, 10) || 0;
  // 배포 버전의 기준은 TV가 실제로 실행하게 될 js/version.js 하나다.
  // (예전에는 player-release.json을 따로 봐서, 두 파일이 어긋나게 배포되면 영상이 끝날 때마다 새로고침을 반복했다.)
  const RELEASE_URL='/js/version.js';
  const RELEASE_ERROR_REPORT_AFTER=3; // 일시적 네트워크 실패는 연속 3회(약 30분)부터 보고
  const UPDATE_CHECK_MS=10*60*1000;
  const UPDATE_FORCE_MS=30*60*1000; // only force when playback is genuinely stuck, never during healthy playback
  let updatePendingVersion=null,updateDetectedAt=0,lastUpdateCheckAt=0,updateCheckBusy=false,updateError=null,updateCheckFailures=0;
  // 업데이트하려고 새로고침했는데도 실행 버전이 그대로면(배포 불일치·캐시) 같은 버전으로는 다시 새로고침하지 않는다.
  // 단, 배포가 바로잡혔을 수 있으므로 1시간마다 한 번은 (영상이 끝나는 안전 지점에서) 다시 시도한다.
  const UPDATE_MISMATCH_RETRY_MS=60*60*1000;
  const {blockedReleaseVersion,blockedReleaseAt}=(()=>{try{const q=new URL(location.href).searchParams,v=q.get('_player_release'),at=Number(q.get('_reload'))||0;return v&&/^\d+\.\d+\.\d+$/.test(v)?{blockedReleaseVersion:v,blockedReleaseAt:at}:{blockedReleaseVersion:null,blockedReleaseAt:0};}catch(_){return {blockedReleaseVersion:null,blockedReleaseAt:0};}})();

  const revokedKey=`clinic-signage:confirmed-revoked:${key||'none'}`;
  const legacyRevokedKey=`clinic-signage:revoked:${key||'none'}`;
  let legacyRevocationPending=false;
  try{legacyRevocationPending=localStorage.getItem(legacyRevokedKey)==='1';}catch(_){}
  let credentialRevoked=false;
  try{credentialRevoked=localStorage.getItem(revokedKey)==='1';}catch(_){}
  const pauseStorageKey=`clinic-signage:admin-pause:${key||'none'}`;
  let confirmedRoomPause=null;
  try{const v=localStorage.getItem(pauseStorageKey);if(v==='1'||v==='0')confirmedRoomPause=v==='1';}catch(_){}
  function rememberRoomPause(data){
    if(typeof data?.room?.paused!=='boolean')return;
    const next=data.room.paused;
    if(confirmedRoomPause===next)return;
    confirmedRoomPause=next;
    if(!PREVIEW)try{localStorage.setItem(pauseStorageKey,next?'1':'0');}catch(_){}
  }
  function withRoomPause(data){
    if(!data?.room||confirmedRoomPause===null||data.room.paused===confirmedRoomPause)return data;
    return {...data,room:{...data.room,paused:confirmedRoomPause}};
  }
  let state = null;
  let index = 0;
  let lastStateSig = '';
  let lastPlaylistSig = '';
  let lastNonce = null;
  let lastError = null;
  let soundUnlocked = false; // set after user gesture; kiosk may autoplay audio without a gesture
  let expireTimer = null;
  let wakeLock = null;
  let cycleFailures = 0;
  let recoveryTimer = null;
  let heartbeatTimer = null;
  let lastHeartbeatAt = 0;
  let emergencyObjectUrl = null;
  let emergencyPlaying = false;
  let serverClockOffsetMs = 0;
  let fetchInFlight = false;
  let fetchQueued = false;
  let heartbeatInFlight = false;
  let heartbeatQueued = false;
  let reportInFlight = false;
  let reportQueued = false;
  let reportTimer = null;
  let lastReportAt = 0;
  // Server time (player_get_state.server_time) of the state that is actually on screen.
  // Admin/staff compare this against the moment a control was issued to confirm delivery.
  let syncedAt = null;
  let renderSeq = 0;
  let stateRpc = 'player_get_state_lite';
  let reportRpc = 'player_report';
  let lastPlaybackPresenceAttemptAt=0;
  let syncStartTimer = null;
  let transitionTimer = null;
  let activeSlot = 0;
  let slots = [];
  let transitionInProgress = false;
  let transitionStartedAt = 0;
  let confirmedPlaybackState = 'loading';
  let pauseConfirmTimer = null;
  // Background tabs are throttled by Chromium; this is not evidence of a broken MP4.
  const FOREGROUND_GRACE_MS=12000;
  let foregroundGraceUntil=0,foregroundResumeTimer=null,foregroundResumeBusy=false;
  // Background throttling is not a media error. Only retry an actually paused
  // active element, at most once per 15s; never run destructive stall recovery
  // merely because currentTime or requestVideoFrameCallback is throttled.
  const BACKGROUND_RETRY_MS=15000;
  let backgroundRetryAt=0,backgroundRetryBusy=false;
  // Only visibilityState is a reliable indicator of browser frame throttling.
  // Focus loss alone must never interrupt a kiosk playlist.
  function backgrounded(){return document.visibilityState==='hidden';}
  function inForegroundGrace(){return Date.now()<foregroundGraceUntil;}

  let switchToken = 0;
  let lastProgressAt=Date.now(),lastProgressTime=0,stallRecovering=false,recoveryStage=0,recoveryAttempts=0;
  // Independent of play() success and recovery attempts: only observed media time
  // movement proves progress. The old watchdog rearmed itself after each retry.
  let lastVerifiedProgressAt=Date.now(),lastVerifiedTime=0,lastVerifiedSlot=-1;
  let freezeStartedAt=0,freezeClipIndex=-1,sameClipReloadAttempted=false;
  const DIAGNOSTIC_KEY=`clinic-signage:play-events:${key||'none'}`;
  function recordPlaybackEvent(reason,extra={}){
    const el=activeVideoEl?.();
    const event={at:new Date().toISOString(),reason,video_id:String(current()?.id||'').slice(0,80),index,
      current_time:Math.round(Number(el?.currentTime||0)*10)/10,
      duration:Number.isFinite(el?.duration)?Math.round(el.duration*10)/10:null,
      hidden:backgrounded(),...extra};
    try{
      const prior=JSON.parse(localStorage.getItem(DIAGNOSTIC_KEY)||'[]');
      const history=Array.isArray(prior)?prior.slice(-79):[];
      history.push(event);localStorage.setItem(DIAGNOSTIC_KEY,JSON.stringify(history));
    }catch(_){/* privacy mode/quota must never affect playback */}
    console.info('[Clinic Signage playback]',event);
  }
  function markVideoProgress(el){
    if(!el||el!==activeVideoEl())return false;
    const t=Number(el.currentTime);
    if(!Number.isFinite(t))return false;
    if(lastVerifiedSlot!==activeSlot){lastVerifiedSlot=activeSlot;lastVerifiedTime=t;lastVerifiedProgressAt=Date.now();return false;}
    if(t<lastVerifiedTime-.5){lastVerifiedTime=t;lastVerifiedProgressAt=Date.now();return false;}
    if(t-lastVerifiedTime>=.25){
      lastVerifiedTime=t;lastVerifiedProgressAt=Date.now();
      recoveryStage=0;recoveryAttempts=0;
      freezeStartedAt=0;freezeClipIndex=-1;sameClipReloadAttempted=false;
      return true;
    }
    return false;
  }
  function markNewActiveVideo(el){
    if(index!==freezeClipIndex){freezeStartedAt=0;freezeClipIndex=-1;sameClipReloadAttempted=false;}
    lastVerifiedSlot=activeSlot;lastVerifiedTime=Number(el?.currentTime||0);
    lastVerifiedProgressAt=Date.now();lastProgressAt=Date.now();
    recoveryStage=0;recoveryAttempts=0;recoveryIndex=index;
  }
  /* 복구 단계는 '같은 영상'에서 '충분히 오래(30초)' 정상 진행해야 초기화한다. 몇 초 재생 후 같은
     지점에서 다시 멈추는 영상이 1~2단계만 영원히 반복하고 건너뛰기에 도달하지 못하던 문제 방지. */
  let recoveryIndex=-1,lastRecoveryAt=0;
  const RECOVERY_RESET_MS=30000;
  // A confirmed player failure gets one immediate full-page recovery. Persist the
  // retry budget across page loads to avoid an infinite reload loop on a bad MP4.
  const RELOAD_HISTORY_KEY=`clinic-signage:failure-reloads:${key||'none'}`;
  const RELOAD_WINDOW_MS=5*60*1000,MAX_RELOADS_PER_WINDOW=2;
  /* 재생 위치 보존: 복구/업데이트 새로고침 뒤에도 재생 순서를 1번으로 되돌리지 않는다.
     sessionStorage라 키오스크를 새로 켜면 항상 1번 영상부터 시작한다. */
  const POSITION_KEY=`clinic-signage:play-position:${key||'none'}`;
  const POSITION_MAX_AGE_MS=30*60*1000;
  window.__CLINIC_SIGNAGE_PLAYER_ACTIVE__=true;
  function savePosition(targetIndex){
    const items=list();if(!items.length)return;
    const i=((Number(targetIndex)%items.length)+items.length)%items.length;
    if(!Number.isFinite(i))return;
    try{sessionStorage.setItem(POSITION_KEY,JSON.stringify({sig:playlistSignature(state),index:i,video_id:items[i]?.id||null,at:Date.now()}));}catch(_){}
  }
  function clearPosition(){try{sessionStorage.removeItem(POSITION_KEY);}catch(_){}}
  function restoredIndex(s){
    const items=s?.playlist||[];if(!items.length)return 0;
    try{
      const p=JSON.parse(sessionStorage.getItem(POSITION_KEY)||'null');
      if(!p||p.sig!==playlistSignature(s)||!(Date.now()-Number(p.at)<POSITION_MAX_AGE_MS))return 0;
      const i=Number(p.index);
      if(!Number.isInteger(i)||i<0||i>=items.length)return 0;
      if(p.video_id&&String(items[i]?.id||'')!==String(p.video_id))return 0;
      return i;
    }catch(_){return 0;}
  }
  /* resumeIndex: 새로고침 후 이어서 재생할 위치. 실패한 영상이면 index+1을 넘겨 건너뛴다. */
  function reloadAfterPlaybackFailure(reason,resumeIndex){
    if(intentionalNavigation||!state||state.mode==='closed'||state.room?.paused)return false;
    let recent=[];
    try{recent=JSON.parse(sessionStorage.getItem(RELOAD_HISTORY_KEY)||'[]');if(!Array.isArray(recent))recent=[];}catch(_){recent=[];}
    const now=Date.now();recent=recent.filter(t=>Number.isFinite(t)&&now-t<RELOAD_WINDOW_MS&&now>=t);
    if(recent.length>=MAX_RELOADS_PER_WINDOW){
      console.warn('[Clinic Signage] reload budget exceeded, using video fallback:',reason);
      return false;
    }
    recent.push(now);
    try{sessionStorage.setItem(RELOAD_HISTORY_KEY,JSON.stringify(recent));}catch(_){}
    savePosition(Number.isInteger(resumeIndex)?resumeIndex:index);
    console.warn('[Clinic Signage] playback failure, reloading player:',reason);
    intentionalNavigation=true; // do not send a false 'stopped' report on internal reload
    try{location.reload();}catch(_){intentionalNavigation=false;return false;}
    return true;
  }
  let prerollBusy=false,prerolledIndex=-1,prerolledSlot=-1,frameWatchToken=0;
  let offlineCacheTimer=null,offlineCacheTimerKey=null,offlineCacheSyncToken=0,offlineCacheBusy=false;
  let offlineCacheReady=false,offlineCacheCount=0,offlineCacheTotal=0,offlineCacheUpdatedAt=null,offlineCacheError=null;
  let offlineCacheNextRetryAt=0;
  // The currently playing playlist is never replaced by an unverified download.
  let pendingPlaylistState=null;
  let pendingPlaylistServerTime=null;
  let pendingPlaylistCommitBusy=false;
  let pendingPlaylistReadyState=null;
  let pendingPlaylistStreamFallback=false;
  let pendingPlaylistFailureStreak=0;
  let pendingCacheCount=0,pendingCacheTotal=0,pendingSince=0;
  let rejectedSwitchSignature='',rejectedSwitchUntil=0;
  let storagePersisted=null;
  const failedVideos=new Map();
  let filteredSourceSignature='';
  let previousListCleanupEligible=false;
  let previousProtectedState=null;
  let completedPlaylistLaps=0;
  const VIDEO_FAILURE_RECOVERY_THRESHOLD=3;
  const CACHE_YIELD_FALLBACK_THRESHOLD=3;
  const cacheYieldCounts=new Map();
  let activeCacheRepairBusy=false;
  function compactFailure(v,reason){
    const id=String(v?.id||'').slice(0,100),title=String(v?.title||'영상').slice(0,60);
    if(!id)return;
    failedVideos.delete(id);failedVideos.set(id,{id,title,code:String(reason||'error').slice(0,40)});
    while(failedVideos.size>5)failedVideos.delete(failedVideos.keys().next().value);
  }
  function normalMediaIsBroken(){
    const el=activeVideoEl();
    return emergencyPlaying||Boolean(el?.error)||mediaFailureBusy||stallRecovering||
      recoveryStage>0||cycleFailures>=VIDEO_FAILURE_RECOVERY_THRESHOLD||
      confirmedPlaybackState==='error';
  }
  function normalizeCacheUrl(url){try{return new URL(String(url),location.href).href;}catch(_){return String(url||'');}}
  // Protect current and other TV tabs' offline recovery lists before pruning.
  function playlistUrls(s){return (s?.playlist||[]).map(mediaUrl).filter(Boolean).map(normalizeCacheUrl);}
  function updateCacheGuard(){
    if(PREVIEW||!key)return;
    try{localStorage.setItem(SHARED_CACHE_GUARD_PREFIX+key,JSON.stringify({at:Date.now(),urls:[...new Set([
      ...playlistUrls(state),...playlistUrls(pendingPlaylistState),...playlistUrls(previousProtectedState),...playlistUrls(offlineReadyState()),
      ...slots.map(el=>el?.currentSrc||el?.src).filter(Boolean).map(normalizeCacheUrl)
    ])]}));}catch(_){}
  }
  async function pruneUnusedPlaylistCache(){
    if(PREVIEW||!('caches' in window))return 0;
    const perform=async()=>{
      updateCacheGuard();
      const keep=new Set([...playlistUrls(state),...playlistUrls(pendingPlaylistState),
        ...playlistUrls(previousProtectedState),...playlistUrls(previousListCleanupEligible?null:offlineReadyState()),...slots.map(el=>el?.currentSrc||el?.src).filter(Boolean).map(normalizeCacheUrl)]);
      try{for(let i=0;i<localStorage.length;i++){
        const k=localStorage.key(i);if(!k?.startsWith(SHARED_CACHE_GUARD_PREFIX))continue;
        const record=readJsonStorage(k);
        // Old registrations are kept conservatively; stale records only cease
        // protecting files after a long inactivity period.
        if(!record||Date.now()-Number(record.at||0)>CACHE_GUARD_TTL_MS)continue;
        for(const url of record.urls||[])keep.add(normalizeCacheUrl(url));
      }}catch(_){}
      const cache=await caches.open(PLAYLIST_MEDIA_CACHE),requests=await cache.keys();
      let removed=0;for(const req of requests){
        if(keep.has(req.url))continue;
        // Bound cleanup work so it never monopolizes a low-end PC.
        if(removed>=4)break;
        if(await cache.delete(req))removed++;
      }
      return removed;
    };
    try{
      if(navigator.locks?.request)return await navigator.locks.request('clinic-signage-cache-maintenance',{mode:'exclusive'},perform);
      return await perform();
    }catch(e){console.warn('Clinic Signage cache cleanup skipped:',e?.message||e);return 0;}
  }
  // Staged changes to the background playlist are applied only at a clip boundary.
  // Patient/session/broadcast/manual mode transitions always bypass this staging.
  function stageableBackgroundChange(current,next){
    return ['default','group'].includes(current?.mode)&&current?.mode===next?.mode&&
      !next?.manual_control&&!next?.force_immediate;
  }
  function clearPendingPlaylist(){
    pendingPlaylistState=null;pendingPlaylistServerTime=null;pendingPlaylistReadyState=null;
    pendingPlaylistStreamFallback=false;
    pendingCacheCount=0;pendingCacheTotal=0;pendingSince=0;
  }
  function cacheRetryDelay(error){
    const code=String(error||'');
    if(/(?:_404|_410|invalid_media_url|media_url_reused)/i.test(code))return OFFLINE_CACHE_NOT_FOUND_RETRY_MS;
    if(/quota|capacity|disk_full|length_mismatch/i.test(code))return OFFLINE_CACHE_QUOTA_RETRY_MS;
    return Math.min(OFFLINE_CACHE_MAX_RETRY_MS,OFFLINE_CACHE_RETRY_MS*Math.pow(2,Math.min(6,Math.max(0,pendingPlaylistFailureStreak-1))));
  }
  function deferOfflineRetry(error){
    pendingPlaylistFailureStreak=Math.min(9,pendingPlaylistFailureStreak+1);
    offlineCacheNextRetryAt=Date.now()+cacheRetryDelay(error);
  }
  function pendingReadyForCommit(){
    return Boolean(pendingPlaylistReadyState&&pendingPlaylistState&&
      (pendingPlaylistIsCurrent(pendingPlaylistReadyState)||
       pendingPlaylistReadyState.__sourceSignature===playlistSignature(pendingPlaylistState))&&
      !(rejectedSwitchSignature===playlistSignature(pendingPlaylistReadyState)&&Date.now()<rejectedSwitchUntil));
  }
  function maybeCommitAtBoundary(){
    if(!pendingReadyForCommit()||pendingPlaylistCommitBusy)return false;
    const active=activeVideoEl();
    if(active&&!normalMediaIsBroken()&&!active.ended&&!(active.paused&&Number.isFinite(active.duration)&&active.duration>0&&active.currentTime>=active.duration-.2))return false;
    void commitPendingPlaylist(pendingPlaylistReadyState);
    return true;
  }
  let lastUnsafeReplacementSignature='';
  // A replacement must publish a new immutable media URL. If the server uses
  // the same URL for different bytes, the active and staged playlists cannot
  // safely coexist in Cache Storage (same cache key).
  function hasUnsafeSameUrlReplacement(current,next){
    const oldById=new Map((current?.playlist||[]).filter(v=>v?.id).map(v=>[String(v.id),v]));
    return (next?.playlist||[]).some(v=>{
      const before=oldById.get(String(v?.id||''));
      if(!before||!before.url||!v?.url||String(before.url)!==String(v.url))return false;
      const oldVersion=String(before.file_modified_at||before.revision||'');
      const newVersion=String(v.file_modified_at||v.revision||'');
      const oldSize=Number(before.size_bytes||before.size||0);
      const newSize=Number(v.size_bytes||v.size||0);
      const oldHash=String(before.sha256||'').trim().toLowerCase();
      const newHash=String(v.sha256||'').trim().toLowerCase();
      return (oldVersion&&newVersion&&oldVersion!==newVersion)||
        (oldSize>0&&newSize>0&&oldSize!==newSize)||
        (oldHash&&newHash&&oldHash!==newHash);
    });
  }
  function downloadTargetState(){
    // Never starve the currently playing list when a pending update is stuck.
    return pendingPlaylistState&&offlineCacheNextRetryAt<=Date.now()?pendingPlaylistState:state;
  }
  function pendingPlaylistIsCurrent(snapshot){
    return Boolean(pendingPlaylistState&&snapshot&&
      playlistSignature(pendingPlaylistState)===playlistSignature(snapshot));
  }
  const mediaFailures=new Map();
  const MEDIA_FAILURE_LIMIT=2; // telemetry only; never exclude a clip for a whole playlist lap

  if (!key) { console.error('Clinic Signage: missing player key'); if(root)root.innerHTML='<div class="player-message">플레이어 주소에 key가 없습니다. 관리자 화면의 공간 플레이어 링크를 사용하세요.</div>'; return; }

  async function registerPlayerServiceWorker(){
    if(!('serviceWorker' in navigator))return null;
    try{
      const reg=await navigator.serviceWorker.register('/player-sw.js',{scope:'/'});
      try{await reg.update();}catch(_){}
      await navigator.serviceWorker.ready;
      return reg;
    }catch(e){console.warn('Clinic Signage service worker unavailable:',e?.message||e);return null;}
  }
  function readJsonStorage(storageKey){try{return JSON.parse(localStorage.getItem(storageKey)||'null');}catch(_){return null;}}
  function writeJsonStorage(storageKey,value){try{localStorage.setItem(storageKey,JSON.stringify(value));return true;}catch(_){return false;}}
  function offlineReadyState(){const value=readJsonStorage(OFFLINE_READY_KEY);return value?.playlist?.length?value:null;}
  function cacheablePlaylistItems(s=state){return (s?.playlist||[]).filter(v=>v?.url&&/^https?:\/\//i.test(String(v.url)));}
  async function storageHasRoomFor(sizeBytes){
    if(!navigator.storage?.estimate)return true;
    try{
      const {quota=0,usage=0}=await navigator.storage.estimate();
      const need=Math.max(0,Number(sizeBytes||0));
      if(!quota)return true;
      return usage+need < quota*OFFLINE_CACHE_USAGE_RATIO;
    }catch(_){return true;}
  }
  async function cachedMediaIsComplete(cache,v){
    const url=mediaUrl(v);if(!url)return false;
    const hit=await cache.match(url);if(!hit||hit.status!==200||hit.type==='opaque')return false;
    // The Cache API may retain an interrupted or partial response. A 206 is
    // never a complete MP4 even if the response is technically successful.
    if(hit.headers.has('content-range'))return false;
    const expected=Number(v?.size||0);
    const header=hit.headers.get('content-length');
    const actual=header!==null?Number(header):NaN;
    // No reliable byte count means we cannot assert that the complete file is offline.
    if(header===null||!Number.isSafeInteger(actual)||actual<=0)return false;
    if(expected>0&&Math.abs(expected-actual)>1)return false;
    return true;
  }
  async function verifiedOfflineReadyState(){
    if(credentialRevoked||legacyRevocationPending)return null;
    const cached=offlineReadyState();
    if(!cached?.playlist?.length||!('caches' in window))return null;
    try{
      const cache=await caches.open(PLAYLIST_MEDIA_CACHE);
      const items=cacheablePlaylistItems(cached);
      if(!items.length||items.length!==cached.playlist.length)return null;
      for(const video of items){if(!(await cachedMediaIsComplete(cache,video)))return null;}
      return credentialRevoked?null:withRoomPause(cached);
    }catch(_){return null;}
  }
  async function cacheOnePlaylistVideo(cache,v,token,forceRefresh=false){
    // Serialize across independent TV tabs on one PC. All callers use this wrapper.
    if(navigator.locks?.request){
      return navigator.locks.request('clinic-signage-cache-download',{mode:'exclusive'},async()=>{
        if(token!==offlineCacheSyncToken)return false;
        if(!forceRefresh&&await cachedMediaIsComplete(cache,v))return true;
        return downloadOnePlaylistVideo(cache,v,token,forceRefresh);
      });
    }
    return downloadOnePlaylistVideo(cache,v,token,forceRefresh);
  }
  async function downloadOnePlaylistVideo(cache,v,token,forceRefresh=false){
    if(token!==offlineCacheSyncToken)return false;
    const url=mediaUrl(v);if(!url)return false;
    if(!forceRefresh&&await cachedMediaIsComplete(cache,v))return true;
    const size=Number(v?.size||0);
    if(!(await storageHasRoomFor(size))){
      await pruneUnusedPlaylistCache();
      if(!(await storageHasRoomFor(size)))throw new Error('offline_cache_quota');
    }
    // Offline downloads can be hundreds of MB. Yield the network to the active
    // playback instead of finishing a background download while the TV freezes.
    const controller=new AbortController();
    const startedAt=Date.now();
    let lastPlaybackTime=Number(activeVideoEl()?.currentTime||0),lastPlaybackMovementAt=startedAt;
    const monitor=setInterval(()=>{
      if(controller.signal.aborted)return;
      if(token!==offlineCacheSyncToken){controller.abort();return;}
      const playing=activeVideoEl();
      if(!playing||playing.paused||playing.ended||transitionInProgress||backgrounded())return;
      const t=Number(playing.currentTime||0);
      if(Math.abs(t-lastPlaybackTime)>=.2){lastPlaybackTime=t;lastPlaybackMovementAt=Date.now();}
      // Only interrupt download on an observed playback starvation; normal short
      // clips and harmless readyState fluctuations must not block offline sync.
      if(Date.now()-startedAt>8000&&Date.now()-lastPlaybackMovementAt>6500&&
         playing.readyState<3&&bufferedAhead(playing)<1.5){
        controller.abort('offline_cache_yield_to_playback');
      }
    },1200);
    try{
      const response=await fetch(url,{method:'GET',mode:'cors',credentials:'omit',cache:'no-store',signal:controller.signal});
      if(response.status!==200||response.type==='opaque'||response.headers.has('content-range'))throw new Error(`offline_cache_incomplete_${response.status}`);
      const expectedLength=Number(v?.size||0),rawLength=response.headers.get('content-length');
      if(expectedLength>0&&(rawLength===null||Math.abs(Number(rawLength)-expectedLength)>1))throw new Error('offline_cache_length_mismatch');
      if(token!==offlineCacheSyncToken){controller.abort();return false;}
      /* Stream straight into Cache Storage, without teeing a 300MB response. */
      await cache.put(url,response);
      if(!(await cachedMediaIsComplete(cache,v))){await cache.delete(url);throw new Error('offline_cache_verification_failed');}
      return true;
    }catch(e){
      if(controller.signal.aborted&&controller.signal.reason==='offline_cache_yield_to_playback'){
        throw new Error('offline_cache_yield_to_playback');
      }
      throw e;
    }finally{clearInterval(monitor);}
  }
  async function syncOfflinePlaylistCache(){
    if(pendingReadyForCommit())return true;
    const target=downloadTargetState();
    if(offlineCacheBusy||activeCacheRepairBusy||!('caches' in window)||!target?.playlist?.length||!navigator.onLine||target?.mode==='closed')return false;
    offlineCacheBusy=true;const token=++offlineCacheSyncToken;
    const snapshot=JSON.parse(JSON.stringify(target));
    const items=cacheablePlaylistItems(snapshot),total=items.length;
    const missingMedia=total!==(snapshot.playlist||[]).length;
    if(pendingPlaylistIsCurrent(snapshot)){pendingCacheTotal=total;pendingCacheCount=0;}
    else{offlineCacheTotal=total;offlineCacheCount=0;}
    offlineCacheError=null;updateCacheGuard();
    // Keep the last fully verified playlist usable until the replacement is complete.
    const previousReady=offlineReadyState();
    const hadReady=Boolean(previousReady?.playlist?.length);
    try{
      try{storagePersisted=await navigator.storage?.persist?.()??null;}catch(_){storagePersisted=null;}
      const cache=await caches.open(PLAYLIST_MEDIA_CACHE);
      const signature=playlistSignature(snapshot);
      const forceRefresh=false; // Cache is keyed by exact media URL; playlist edits must not redownload unchanged video files.
      let complete=0;const excludedNotFound=new Set();
      for(const v of items){
        if(token!==offlineCacheSyncToken)return false;
        try{if(await cacheOnePlaylistVideo(cache,v,token,forceRefresh))complete++;}
        catch(e){
          offlineCacheError=e?.message||String(e);
          console.warn('Clinic Signage offline cache item failed:',v?.title||v?.id,offlineCacheError);
          if(/offline_cache_incomplete_(404|410)/i.test(offlineCacheError)){
            excludedNotFound.add(String(v.id));compactFailure(v,offlineCacheError);
            // Continue downloading the remaining valid videos. 5xx/timeouts are retried.
            continue;
          }
          if(offlineCacheError==='offline_cache_yield_to_playback'){
            const count=(cacheYieldCounts.get(mediaUrl(v))||0)+1;
            cacheYieldCounts.set(mediaUrl(v),count);
            if(count>=CACHE_YIELD_FALLBACK_THRESHOLD)offlineCacheError='offline_cache_repeated_yield';
          }

          // A missing object or exhausted quota cannot be fixed by downloading
          // the remaining hundreds of MB in this pass.
          if(/(?:_404|_410|quota|capacity|disk_full)/i.test(offlineCacheError)){
            if(pendingPlaylistIsCurrent(snapshot))pendingCacheCount=complete;else offlineCacheCount=complete;
            break;
          }
        }
        if(pendingPlaylistIsCurrent(snapshot))pendingCacheCount=complete;else offlineCacheCount=complete;
        await new Promise(r=>setTimeout(r,120));
      }
      const allReady=!missingMedia&&total>0&&complete===total;
      if(excludedNotFound.size&&pendingPlaylistIsCurrent(snapshot)&&complete>0&&
         !missingMedia&&complete+excludedNotFound.size===total){
        const filtered={...snapshot,playlist:snapshot.playlist.filter(v=>!excludedNotFound.has(String(v.id))),
          __sourceSignature:playlistSignature(snapshot)};
        pendingPlaylistReadyState=filtered;
        pendingPlaylistStreamFallback=false;
        pendingCacheCount=complete;
        offlineCacheError='playlist_missing_videos_excluded';
        maybeCommitAtBoundary();scheduleReport(0);
        return true;
      }
      if(missingMedia)offlineCacheError='playlist_contains_invalid_media_url';
      if(!allReady&&pendingPlaylistIsCurrent(snapshot)&&!missingMedia&&
          /(?:quota|disk_full|capacity)/i.test(String(offlineCacheError||''))){
        // Browser storage is full: allow the network stream to be trialed at
        // the next natural boundary. Failure rolls back; NEVER replace the
        // verified offline recovery manifest with un-cached media.
        pendingPlaylistReadyState=snapshot;
        pendingPlaylistStreamFallback=true;
        recordPlaybackEvent('staged_stream_fallback_due_to_quota');
        maybeCommitAtBoundary();
        scheduleReport(0);
        return true;
      }
      if(allReady&&token===offlineCacheSyncToken&&
         (!pendingPlaylistState||pendingPlaylistIsCurrent(snapshot))){
        offlineCacheNextRetryAt=0;
        pendingPlaylistFailureStreak=0;
        // Commit new metadata before any cleanup. If storage refuses the write,
        // the previous offline playlist must stay the active recovery point.
        if(pendingPlaylistIsCurrent(snapshot)){
          // Stage complete != playback committed. Keep last known-good offline
          // manifest until the new playlist actually renders successfully.
          pendingPlaylistReadyState=snapshot;
          pendingPlaylistStreamFallback=false;
          pendingPlaylistFailureStreak=0;
          // Do not truncate the currently playing clip on download completion.
          maybeCommitAtBoundary();
          scheduleReport(0);
          return true;
        }
        if(!writeJsonStorage(OFFLINE_READY_KEY,snapshot))throw new Error('offline_state_commit_failed');
        void pruneUnusedPlaylistCache();
        offlineCacheReady=true;offlineCacheUpdatedAt=new Date().toISOString();
        writeJsonStorage(OFFLINE_CACHE_META_KEY,{ready:true,count:complete,total,updated_at:offlineCacheUpdatedAt,playlist_signature:playlistSignature(snapshot)});scheduleReport(0);
        return true;
      }
      // Never mark the old successful cache as unavailable because a new media
      // download failed or an updated playlist was only partially retrieved.
      if(!hadReady){offlineCacheReady=false;writeJsonStorage(OFFLINE_CACHE_META_KEY,{ready:false,count:complete,total,updated_at:new Date().toISOString(),playlist_signature:signature});}
      deferOfflineRetry(offlineCacheError||'offline_cache_incomplete');
      // A pending 404 must not prevent downloading missing active playlist media.
      if(pendingPlaylistIsCurrent(snapshot))void fillActiveCacheAfterPendingFailure();
      scheduleReport(0);
      return false;
    }catch(e){
      offlineCacheError=e?.message||String(e);
      deferOfflineRetry(offlineCacheError);
      if(pendingPlaylistIsCurrent(snapshot))void fillActiveCacheAfterPendingFailure();
      console.warn('Clinic Signage offline playlist cache failed:',offlineCacheError);scheduleReport(0);
      return false;
    }finally{offlineCacheBusy=false;
      // The last successful snapshot remains the rollback point while partial
      // downloads are retried. Don't wait for a playlist change to retry.
      if(navigator.onLine&&downloadTargetState()?.mode!=='closed'&&
         !pendingReadyForCommit()&&(offlineCacheNextRetryAt||pendingPlaylistState))scheduleOfflinePlaylistCache(true);
    }
  }
  function fillActiveCacheAfterPendingFailure(){
    // A failed pending update must not starve the actively playing playlist.
    // Repair one missing active item at a time; leave the display and pending
    // retry deadline untouched.
    setTimeout(async()=>{
      if(offlineCacheBusy||activeCacheRepairBusy||!state?.playlist?.length||!navigator.onLine||PREVIEW)return;
      activeCacheRepairBusy=true;
      const token=offlineCacheSyncToken;
      try{
        const cache=await caches.open(PLAYLIST_MEDIA_CACHE);
        const items=cacheablePlaylistItems(state);
        for(const v of items){
          if(token!==offlineCacheSyncToken||offlineCacheBusy)return;
          if(await cachedMediaIsComplete(cache,v))continue;
          if(!(await storageHasRoomFor(Number(v?.size||0))))return;
          await cacheOnePlaylistVideo(cache,v,token);
          return;
        }
      }catch(e){console.warn('Clinic Signage active cache repair deferred:',e?.message||e);}
      finally{activeCacheRepairBusy=false;}
    },5000);
  }
  let lastBufferInterruptionAt=0;
  function recordBufferInterruption(kind,el){
    // Throttle noisy waiting/stalled events; a record identifies buffering vs
    // playhead freeze without exposing patient or session information.
    const now=Date.now();if(now-lastBufferInterruptionAt<12000)return;
    lastBufferInterruptionAt=now;
    let droppedFrames=null;
    try{droppedFrames=el.getVideoPlaybackQuality?.().droppedVideoFrames??null;}catch(_){}
    recordPlaybackEvent(`media_${kind}`,{
      ready_state:el.readyState,network_state:el.networkState,
      buffered_seconds:Math.round(bufferedAhead(el)*10)/10,
      dropped_frames:droppedFrames
    });
  }
  function bufferedAhead(el){
    if(!el||!Number.isFinite(el.currentTime))return 0;
    try{
      for(let i=0;i<el.buffered.length;i++){
        if(el.buffered.start(i)<=el.currentTime+.15&&el.buffered.end(i)>=el.currentTime)
          return Math.max(0,el.buffered.end(i)-el.currentTime);
      }
    }catch(_){}
    return 0;
  }
  function cancelOfflineCacheTimer(){
    clearTimeout(offlineCacheTimer);offlineCacheTimer=null;offlineCacheTimerKey=null;
  }
  function scheduleOfflinePlaylistCache(force=false){
    if(credentialRevoked||PREVIEW){cancelOfflineCacheTimer();return;}
    const target=downloadTargetState();
    if(!navigator.onLine||!target?.playlist?.length||target?.mode==='closed'){cancelOfflineCacheTimer();return;}
    if(pendingReadyForCommit()){cancelOfflineCacheTimer();maybeCommitAtBoundary();return;}
    const meta=readJsonStorage(OFFLINE_CACHE_META_KEY);
    if(!force&&meta?.ready&&meta?.playlist_signature===playlistSignature(target)){
      cancelOfflineCacheTimer();
      // Browser quota eviction can remove media even if our metadata says ready.
      void verifiedOfflineReadyState().then(cached=>{
        if(!downloadTargetState()||playlistSignature(downloadTargetState())!==meta.playlist_signature)return;
        if(cached&&playlistSignature(cached)===meta.playlist_signature){
          offlineCacheReady=true;offlineCacheCount=Number(meta.count||0);offlineCacheTotal=Number(meta.total||0);offlineCacheUpdatedAt=meta.updated_at||null;
          if(pendingPlaylistIsCurrent(cached)){
            pendingPlaylistReadyState=cached;
            maybeCommitAtBoundary();
          }
        }else{offlineCacheReady=false;writeJsonStorage(OFFLINE_CACHE_META_KEY,{ready:false});scheduleOfflinePlaylistCache(true);}
      });return;
    }
    // Polling must not postpone a pending download indefinitely. Only a new
    // target or retry deadline may replace the existing timer.
    const timerKey=JSON.stringify([playlistSignature(target),offlineCacheNextRetryAt]);
    if(offlineCacheTimer!==null&&offlineCacheTimerKey===timerKey)return;
    cancelOfflineCacheTimer();offlineCacheTimerKey=timerKey;
    const waitMs=Math.max(OFFLINE_CACHE_START_DELAY_MS,offlineCacheNextRetryAt-Date.now());
    offlineCacheTimer=setTimeout(()=>{
      offlineCacheTimer=null;offlineCacheTimerKey=null;
      const el=activeVideoEl();
      // No bulk-download while the first/current video is waiting for network
      // or the next A/B slot is being prepared. If no known buffer window is
      // available, favor smooth live playback and retry later.
      // Small clips can have less than 4 seconds buffered throughout playback.
      // In that case start prefetch after a stable playback interval rather
      // than postponing the entire offline playlist forever.
      const shortClip=Number.isFinite(el?.duration)&&el.duration>0&&el.duration<=12;
      if(confirmedPlaybackState!=='playing'||transitionInProgress||prerollBusy||
         !el||el.paused||el.seeking||el.readyState<3||
         (!shortClip&&bufferedAhead(el)<MIN_ACTIVE_BUFFER_FOR_OFFLINE_SEC)){
        scheduleOfflinePlaylistCache(false);return;
      }
      void syncOfflinePlaylistCache();
    },waitMs);
  }
  function playlistSignature(s) {
    return `${s?.mode||''}|${s?.sync_revision||s?.broadcast_revision||0}|${s?.playlist_hash||''}|${(s?.playlist||[]).map(v=>`${v.id}:${v.url||''}:${v.file_modified_at||''}:${v.size||0}:${v.sha256||''}`).join(',')}`;
  }
  function statusPlaylistHash(s){
    if(!s)return null;
    const input=playlistSignature(s);
    // Non-cryptographic identifier for UI diagnostics only. Content integrity
    // continues to depend on per-file SHA-256, never on this short label.
    let h1=2166136261,h2=2166136261;
    for(let i=0;i<input.length;i++){
      const c=input.charCodeAt(i);
      h1=Math.imul(h1^c,16777619);
      h2=Math.imul(h2^(c+(i&255)),16777619);
    }
    return (h1>>>0).toString(16).padStart(8,'0')+(h2>>>0).toString(16).padStart(8,'0');
  }
  function stateSignature(s) {
    const r=s?.room||{};
    return `${playlistSignature(s)}|${r.volume}|${r.force_mute}|${r.paused}|${r.overlay_text||''}|${s?.notice_text||''}`;
  }
  // Browser tab title follows the configured display name. No extra database request.
  function updatePlayerTabTitle(s){
    const configuredName=typeof s?.room?.name==='string'?s.room.name.trim():'';
    const name=configuredName.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,80);
    const next=name?`${name} · Clinic Signage`:'Clinic Signage · Patient Display';
    if(document.title!==next)document.title=next;
  }
  function list(){ return state?.playlist||[]; }
  function current(){ const items=list(); return items.length?items[index%items.length]:null; }
  function mediaUrl(v){ return v?.url ? String(v.url) : ''; }
  function emergencyUrl(){ return mediaUrl(state?.emergency_video); }
  function saveState(){ if(credentialRevoked)return;try{localStorage.setItem(savedKey,JSON.stringify(state));}catch(_){} }
  function updateServerClock(serverTime,requestStarted,requestEnded){ if(serverTime){const t=new Date(serverTime).getTime();const midpoint=(Number(requestStarted)+Number(requestEnded))/2;if(Number.isFinite(t)&&Number.isFinite(midpoint))serverClockOffsetMs=t-midpoint;} }
  function serverNow(){ return Date.now()+serverClockOffsetMs; }

  function bars(){
    const texts=[state?.room?.overlay_text,state?.notice_text].filter(Boolean);
    return texts.length?`<div id="playerBar" class="player-bar"><div class="player-bar-static">${esc(texts.join(' · '))}</div></div>`:'';
  }
  function versionParts(v){return String(v||'').split('.').map(x=>Number.parseInt(x,10)||0).slice(0,3);}
  function versionCompare(a,b){const aa=versionParts(a),bb=versionParts(b);for(let i=0;i<3;i++){const d=(aa[i]||0)-(bb[i]||0);if(d)return d;}return 0;}
  function reloadForUpdate(){
    if(!updatePendingVersion)return;
    // 업데이트 후에도 순서 유지: 끝난 영상이면 다음 영상부터, 아니면 현재 영상부터.
    const endedEl=activeVideoEl();savePosition(endedEl&&endedEl.ended?index+1:index);
    intentionalNavigation=true;
    try{const u=new URL(location.href);u.searchParams.set('_player_release',updatePendingVersion);u.searchParams.set('_reload',String(Date.now()));location.replace(u.toString());}
    catch(_){location.reload();}
  }
  function updateAtSafePoint(){
    if(credentialRevoked)return false;
    if(!updatePendingVersion)return false;
    const el=activeVideoEl?.();
    if(!el||el.ended||el.paused||!list().length||state?.room?.paused){reloadForUpdate();return true;}
    // Healthy long videos must finish naturally. A 30-minute timer used to
    // cut their audio mid-clip. Force only a genuinely stalled/paused player.
    if(updateDetectedAt&&Date.now()-updateDetectedAt>=UPDATE_FORCE_MS&&
       (el.error||(el.paused&&!backgrounded())||(!backgrounded()&&Date.now()-lastVerifiedProgressAt>=120000))){
      recordPlaybackEvent('update_stalled_recovery',{version:updatePendingVersion});
      reloadForUpdate();return true;
    }
    return false;
  }
  function parseDeployedVersion(text){
    const m=/CLINIC_SIGNAGE_VERSION\s*=\s*['"](\d+\.\d+\.\d+)['"]/.exec(String(text||''));
    return m?m[1]:null;
  }
  function parseDeployedRevision(text){
    const m=/CLINIC_SIGNAGE_ASSET_REV\s*=\s*(\d{1,4})/.exec(String(text||''));
    return m?Number(m[1]):0;
  }
  async function checkForPlayerUpdate(force=false){
    if(credentialRevoked)return;
    if(updateCheckBusy)return;
    const now=Date.now();if(!force&&now-lastUpdateCheckAt<UPDATE_CHECK_MS)return;
    updateCheckBusy=true;lastUpdateCheckAt=now;
    try{
      const r=await fetch(`${RELEASE_URL}?t=${now}`,{cache:'no-store'});if(!r.ok)throw new Error(`release_http_${r.status}`);
      const releaseText=await r.text();
      const latest=parseDeployedVersion(releaseText);if(!latest)throw new Error('release_parse_failed');
      updateCheckFailures=0;
      const newerAssets=versionCompare(latest,APP_VERSION)===0&&parseDeployedRevision(releaseText)>APP_ASSET_REV;
      if(versionCompare(latest,APP_VERSION)<=0&&!newerAssets){
        // 서버가 같은(또는 낮은) 버전이면 대기 중이던 업데이트도 취소
        if(updatePendingVersion||updateError){updatePendingVersion=null;updateError=null;scheduleReport(0);}
        return;
      }
      if(blockedReleaseVersion&&versionCompare(latest,blockedReleaseVersion)<=0&&Date.now()-blockedReleaseAt<UPDATE_MISMATCH_RETRY_MS){
        // 이 버전으로 이미 새로고침했는데 여전히 이전 코드가 실행됨 → 반복 새로고침 대신 문제로 보고
        const err=`version_mismatch:${APP_VERSION}->${latest}`;
        if(updateError!==err||updatePendingVersion){updatePendingVersion=null;updateError=err;recordPlaybackEvent('update_version_mismatch',{running:APP_VERSION,deployed:latest});scheduleReport(0);}
        return;
      }
      if(updateError){updateError=null;scheduleReport(0);}
      if(updatePendingVersion!==latest){updatePendingVersion=latest;updateDetectedAt=Date.now();scheduleReport(0);}
      updateAtSafePoint();
    }catch(e){
      updateCheckFailures+=1;
      if(updateCheckFailures>=RELEASE_ERROR_REPORT_AFTER&&navigator.onLine){const err=`release_check_failed:${e?.message||String(e)}`.slice(0,120);if(updateError!==err){updateError=err;scheduleReport(0);}}
    }finally{updateCheckBusy=false;}
  }

  function maybeReportPlaybackPresence(){
    const now=Date.now();
    /* Actual decoded frame progress is the strongest proof that this player is alive.
       Report only when the last successful presence is getting stale, and retry at most
       every 10 seconds if the network/RPC is temporarily failing. */
    if(now-lastReportAt<PLAYBACK_PRESENCE_STALE_MS)return;
    if(now-lastPlaybackPresenceAttemptAt<PLAYBACK_PRESENCE_RETRY_MS)return;
    lastPlaybackPresenceAttemptAt=now;
    scheduleReport(0);
  }

  function ensureSurface(){
    if(credentialRevoked)return;
    if(slots.length===2 && slots.every(el=>el.isConnected))return;
    const existingA=qs('#screenVideoA'),existingB=qs('#screenVideoB');
    if(existingA&&existingB){
      slots=[existingA,existingB];
      activeSlot=existingB.classList.contains('is-active')?1:0;
      const html=bars();if(html&&!qs('#playerBar'))root.insertAdjacentHTML('beforeend',html);
    }else{
      root.innerHTML=`<video id="screenVideoA" class="player-video is-active" muted playsinline preload="auto"></video><video id="screenVideoB" class="player-video" muted playsinline preload="auto"></video>${bars()}`;
      slots=[qs('#screenVideoA'),qs('#screenVideoB')];
      activeSlot=0;
    }
    slots.forEach((el,slotIndex)=>{
      /* fastboot가 남긴 autoplay 속성 제거. 남아 있으면 숨은 슬롯에 다음 영상을 미리 로드하는
         순간 저절로 재생되어(키오스크는 소리까지) 전환 시 영상 중간부터 보이게 된다. */
      el.removeAttribute('autoplay');el.autoplay=false;
      if(el.dataset.playerBound==='1')return;
      el.dataset.playerBound='1';
      el.addEventListener('ended',()=>{if(slotIndex===activeSlot&&!emergencyPlaying){
        confirmedPlaybackState='ended';recordPlaybackEvent('natural_end');
        if(updatePendingVersion){recordPlaybackEvent('update_at_end',{version:updatePendingVersion});reloadForUpdate();return;}
        void advanceSeamless();
      }});
      el.addEventListener('playing',()=>{if(slotIndex===activeSlot){clearTimeout(pauseConfirmTimer);/* The switch owner clears transitionInProgress only after slot commit. */confirmedPlaybackState=emergencyPlaying?'emergency':'playing';lastError=null;cycleFailures=0;const played=current();if(played?.id)mediaFailures.delete(String(played.id));lastProgressAt=Date.now();lastProgressTime=el.currentTime||0;markVideoProgress(el);watchForPreroll(el,slotIndex);pushLiveStatusNow();queueHeartbeat(true);}});
      el.addEventListener('timeupdate',()=>{if(slotIndex===activeSlot&&Math.abs((el.currentTime||0)-lastProgressTime)>.15){confirmedPlaybackState=emergencyPlaying?'emergency':'playing';lastProgressTime=el.currentTime||0;lastProgressAt=Date.now();markVideoProgress(el);maybePrerollFromMediaTime(el,slotIndex);if(recoveryAttempts&&Date.now()-lastRecoveryAt>=RECOVERY_RESET_MS){recoveryStage=0;recoveryAttempts=0;}if(lastError&&String(lastError).startsWith('재생 자동 복구'))lastError=null;maybeReportPlaybackPresence();}});
      el.addEventListener('pause',()=>{
        if(slotIndex!==activeSlot||transitionInProgress)return;
        clearTimeout(pauseConfirmTimer);
        pauseConfirmTimer=setTimeout(()=>{
          if(slotIndex!==activeSlot||transitionInProgress||backgrounded()||inForegroundGrace()||!el.paused||el.ended)return;
          confirmedPlaybackState='paused';
          pushLiveStatusNow();
          queueHeartbeat(true);
        },180);
      });
      el.addEventListener('stalled',()=>{if(slotIndex===activeSlot&&!transitionInProgress&&!backgrounded()&&!inForegroundGrace()){
        recordBufferInterruption('stalled',el);confirmedPlaybackState='loading';pushLiveStatusNow();queueHeartbeat(true);
      }});
      el.addEventListener('waiting',()=>{if(slotIndex===activeSlot&&!transitionInProgress&&!backgrounded()&&!inForegroundGrace()){
        recordBufferInterruption('waiting',el);confirmedPlaybackState='loading';pushLiveStatusNow();queueHeartbeat(true);
      }});
      /* 특정 영상 오류는 페이지 새로고침이 아니라 다음 영상으로 건너뛰어 처리한다.
         전환 중 오류는 전환 담당(switchToIndex 호출자)이 재시도/건너뛰기를 한다. */
      el.addEventListener('error',()=>{if(slotIndex!==activeSlot||emergencyPlaying||backgrounded())return;confirmedPlaybackState='error';pushLiveStatusNow();if(transitionInProgress||playlistAdvanceBusy)return;recordPlaybackEvent('media_error',{code:el.error?.code||null});void handleMediaFailure(current(),index);});
    });
    root.onclick=enableSound;
  }
  function renderBarsOnly(){
    ensureSurface();
    qs('#playerBar')?.remove();
    const html=bars(); if(html)root.insertAdjacentHTML('beforeend',html);
  }
  function activeVideoEl(){return slots[activeSlot]||null;}
  function inactiveSlotIndex(){return activeSlot===0?1:0;}
  function clearEmergencyObjectUrl(){ if(emergencyObjectUrl){URL.revokeObjectURL(emergencyObjectUrl);emergencyObjectUrl=null;} }
  function applyAudio(el){
    if(!el||!state?.room)return;
    el.volume=roomVolume();
    /* Silence is volume 0, not muted. Chromium pauses muted video as soon as the
       window is covered/hidden, but keeps unmuted (even volume 0) video playing. */
    if(!el.paused)return; // never flip muted on a running element (autoplay policy may pause it)
    el.muted=false;
  }
  /* fastboot starts the first clip muted (autoplay-safe). Muted video is paused by
     Chromium when the window is covered, so switch a running muted clip to unmuted
     volume 0/room volume. If autoplay policy refuses (Chromium pauses synchronously),
     go straight back to muted playback. */
  function softUnmute(el){
    if(!el||!el.muted||el.paused||el.ended||state?.room?.paused)return;
    el.volume=roomVolume();el.muted=false;
    if(el.paused){el.muted=true;void playWithDeadline(el,3000);}
  }
  function roomVolume(){return state?.room?.force_mute?0:Math.max(0,Math.min(1,Number(state?.room?.volume||0)/100));}
  function slotMatches(el,v){return Boolean(el&&v&&el.dataset.videoId===String(v.id||'')&&el.dataset.mediaUrl===mediaUrl(v));}
  function resetSlot(el){
    if(!el)return;
    playAttemptEpoch.set(el,(playAttemptEpoch.get(el)||0)+1);
    try{el.pause();}catch(_){}
    el.loop=false;el.removeAttribute('src');el.dataset.videoId='';el.dataset.mediaUrl='';el.dataset.videoIndex='';el.dataset.prerolled='';
    try{el.load();}catch(_){}
  }
  function loadSlot(el,v,videoIndex,preloadMode='auto'){
    const url=mediaUrl(v); if(!el||!url)return false;
    const preload=preloadMode==='auto'?'auto':'metadata';
    if(slotMatches(el,v)&&!el.error){
      el.dataset.videoIndex=String(videoIndex);el.preload=preload;applyAudio(el);return true;
    }
    playAttemptEpoch.set(el,(playAttemptEpoch.get(el)||0)+1);
    try{el.pause();}catch(_){}
    el.loop=false;el.preload=preload;el.dataset.videoId=String(v.id||'');el.dataset.mediaUrl=url;el.dataset.videoIndex=String(videoIndex);el.src=url;applyAudio(el);el.load();return true;
  }
  function waitUntilPlayable(el,token,timeoutMs=12000){
    if(!el||el.error)return Promise.resolve(false);
    if(el.readyState>=3)return Promise.resolve(token===switchToken);
    return new Promise(resolve=>{
      let done=false;
      const finish=(ok)=>{if(done)return;done=true;clearTimeout(timer);el.removeEventListener('canplay',onReady);el.removeEventListener('loadeddata',onReady);el.removeEventListener('error',onError);resolve(ok&&token===switchToken);};
      const onReady=()=>finish(true),onError=()=>finish(false);
      const timer=setTimeout(()=>finish(el.readyState>=2),timeoutMs);
      el.addEventListener('canplay',onReady,{once:true});el.addEventListener('loadeddata',onReady,{once:true});el.addEventListener('error',onError,{once:true});
    });
  }
  // Edge may leave HTMLVideoElement.play() pending indefinitely while a source is
  // buffering. A bounded attempt lets the playlist skip that clip instead of
  // leaving transitionInProgress set forever.
  /* A deadline only settles our Promise; it does not cancel HTMLMediaElement.play().
     Abort the pending source on timeout so a failed hidden slot cannot start later.
     Track each invocation to avoid an old timer touching a newer owner of the slot. */
  const playAttemptEpoch=new WeakMap();
  function playWithDeadline(el,timeoutMs=6000){
    if(credentialRevoked||state?.room?.paused)return Promise.resolve(false);
    if(!el)return Promise.resolve(false);
    const epoch=(playAttemptEpoch.get(el)||0)+1;
    playAttemptEpoch.set(el,epoch);
    let timer;
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>{
      if(playAttemptEpoch.get(el)===epoch){
        // Invalidate the timed-out attempt before its late promise can commit.
        playAttemptEpoch.set(el,epoch+1);
        // An inactive, timed-out candidate must not start playing later.
        // An active video must not be paused/reloaded just for a slow promise.
        if(el!==activeVideoEl()){try{el.pause();el.load();}catch(_){}}
      }
      resolve(false);
    },timeoutMs);});
    const play=Promise.resolve().then(()=>{
      if(playAttemptEpoch.get(el)!==epoch||credentialRevoked||state?.room?.paused)return false;
      return el.play();
    }).then(result=>result===false?false:true,()=>false);
    return Promise.race([play,deadline]).then(ok=>ok&&playAttemptEpoch.get(el)===epoch)
      .finally(()=>clearTimeout(timer));
  }
  async function playElement(el){
    if(credentialRevoked||!el)return false;
    if(state?.room?.paused)return true;
    el.volume=roomVolume();
    /* Try unmuted first (volume 0 when force_mute) so a covered/hidden window keeps
       playing. Kiosk Chrome permits it; ordinary Edge may reject -> muted fallback. */
    el.muted=false;
    if(await playWithDeadline(el)){
      lastError=null;
      return true;
    }
    /* Keep video running silently rather than getting stuck on an audio policy. */
    if(!el.muted){
      el.muted=true;
      if(await playWithDeadline(el,4000)){
        lastError=null;
        return true;
      }
    }
    if(backgrounded())return false; // Chromium may postpone play while hidden.
    lastError='영상 재생 시작 실패 또는 시간 초과';
    queueHeartbeat(true);
    return false;
  }
  async function waitForRenderedFrame(el,token,timeoutMs=1500){
    if(!el||token!==switchToken)return false;
    if(typeof el.requestVideoFrameCallback==='function'){
      return new Promise(resolve=>{
        let done=false;
        const timer=setTimeout(()=>{if(done)return;done=true;resolve(token===switchToken&&el.readyState>=2);},timeoutMs);
        el.requestVideoFrameCallback(()=>{if(done)return;done=true;clearTimeout(timer);resolve(token===switchToken);});
      });
    }
    // requestAnimationFrame may pause in a covered Edge window. Always settle.
    return new Promise(resolve=>{
      let done=false;
      const finish=()=>{if(done)return;done=true;clearTimeout(timer);resolve(token===switchToken&&el.readyState>=2);};
      const timer=setTimeout(finish,timeoutMs);
      requestAnimationFrame(()=>requestAnimationFrame(finish));
    });
  }
  async function startWithBroadcastSync(el){
    if(state?.room?.paused)return true;
    const effective=state?.sync_effective_at?new Date(state.sync_effective_at).getTime():0;
    if(!effective)return playElement(el);
    // 대기는 최대 10초. 길게 기다리면 워치독이 정체로 오판한다.
    const delay=Math.min(10000,effective-serverNow());
    if(delay>40){return new Promise(resolve=>{clearTimeout(syncStartTimer);syncStartTimer=setTimeout(async()=>resolve(await playElement(el)),delay);});}
    /* 늦게 합류한 TV는 '첫 영상이 아직 재생 중인 동안'만 같은 지점으로 맞춘다.
       예전에는 elapsed%duration으로 오래된 송출에서도 첫 영상을 임의 지점부터 틀었다. */
    if(delay< -500 && Number.isFinite(el.duration) && el.duration>1){const elapsed=Math.max(0,(-delay)/1000);if(elapsed<el.duration-1){try{el.currentTime=elapsed;}catch(_){}}}
    return playElement(el);
  }
  function cancelPreroll(){
    prerollBusy=false;prerolledIndex=-1;prerolledSlot=-1;frameWatchToken++;
    slots.forEach(el=>{if(el)el.dataset.prerolled='';});
  }
  async function prerollNext(){
    if(backgrounded()||prerollBusy||transitionInProgress||emergencyPlaying||state?.room?.paused||state?.mode==='closed')return false;
    const items=list();if(items.length<2)return false;
    const targetIndex=nextPlayableIndex();
    if(targetIndex===index%items.length)return false;
    if(prerolledIndex===targetIndex&&prerolledSlot===inactiveSlotIndex())return true;
    const v=items[targetIndex],slot=inactiveSlotIndex(),el=slots[slot];
    if(!v||!mediaUrl(v)||!el)return false;
    prerollBusy=true;
    // Preroll must NEVER invalidate the actual video switch token.
    const token=switchToken,sourceActiveSlot=activeSlot;
    const stillInactive=()=>token===switchToken&&sourceActiveSlot===activeSlot&&slot===inactiveSlotIndex()&&!transitionInProgress;
    try{
      loadSlot(el,v,targetIndex,'auto');
      if(!(await waitUntilPlayable(el,token,5000))||!stillInactive())return false;
      const desiredMuted=el.muted,desiredVolume=el.volume;
      // Loading bytes/metadata is enough. Never play a hidden second video:
      // doing so forces two simultaneous decoders on low-spec hospital PCs and
      // can stall the visible video. The actual switch starts this slot once.
      if(!stillInactive()||el.error||el.readyState<2)return false;
      el.dataset.prerolled='1';
      el.dataset.prerollMuted=desiredMuted?'1':'0';
      el.dataset.prerollVolume=String(desiredVolume);
      prerolledIndex=targetIndex;prerolledSlot=slot;
      return true;
    }finally{prerollBusy=false;}
  }
  function prerollLeadSeconds(duration){
    // Start metadata and buffer preparation before the end; do not decode a
    // second hidden video concurrently on low-spec PCs.
    return Math.min(20,Math.max(4,duration*.25));
  }
  function maybePrerollFromMediaTime(el,slotIndex){
    if(!el||slotIndex!==activeSlot||el.paused||el.ended||emergencyPlaying||backgrounded())return;
    const duration=Number(el.duration),time=Number(el.currentTime);
    if(Number.isFinite(duration)&&duration>0&&Number.isFinite(time)&&
       duration-time<=prerollLeadSeconds(duration)&&duration-time>0.02)
      void prerollNext();
  }
  function watchForPreroll(el,slotIndex){
    const myToken=++frameWatchToken;
    const tick=()=>{
      if(myToken!==frameWatchToken||slotIndex!==activeSlot||!el||el.paused||el.ended||emergencyPlaying||backgrounded())return;
      const duration=Number(el.duration),time=Number(el.currentTime);
      if(Number.isFinite(duration)&&duration>0&&Number.isFinite(time)){
        const remain=duration-time;
        if(remain<=prerollLeadSeconds(duration)&&remain>0.02){void prerollNext();}
      }
      maybeReportPlaybackPresence();
      if(typeof el.requestVideoFrameCallback==='function')el.requestVideoFrameCallback(tick);
      else requestAnimationFrame(tick);
    };
    if(typeof el.requestVideoFrameCallback==='function')el.requestVideoFrameCallback(tick);
    else requestAnimationFrame(tick);
  }
  async function switchToIndex(targetIndex,{sync=false,force=false}={}){
    if(credentialRevoked)return false;
    const startedAt=performance.now();
    const items=list(); if(!items.length){blankPlayer();return false;}
    const normalized=((targetIndex%items.length)+items.length)%items.length;
    const v=items[normalized];
    ensureSurface();
    const currentEl=activeVideoEl();
    if(!force&&slotMatches(currentEl,v)){
      if(currentEl.ended){
        try{currentEl.currentTime=0;}catch(_){}
        if(!state?.room?.paused&&!(await playElement(currentEl)))return false;
        markNewActiveVideo(currentEl);recordPlaybackEvent('single_video_loop');
      }else if(currentEl.paused&&!state?.room?.paused){
        // Fastboot can create a matching element whose play() was blocked.
        // Merely matching the URL must never be mistaken for successful startup.
        if(!(await playElement(currentEl)))return false;
      }
      index=normalized;
      savePosition(index);applyLiveControls();prepareNext();watchForPreroll(currentEl,activeSlot);return true;
    }

    const targetSlot=inactiveSlotIndex(),nextEl=slots[targetSlot];
    const readyPreroll=prerolledIndex===normalized&&prerolledSlot===targetSlot&&nextEl?.dataset.prerolled==='1'&&slotMatches(nextEl,v);
    // Any pending preroll is now stale; invalidate it before awaiting play().
    const token=++switchToken;

    if(readyPreroll){
      transitionInProgress=true;transitionStartedAt=Date.now();
      const muted=nextEl.dataset.prerollMuted==='1';
      const volume=Number(nextEl.dataset.prerollVolume);
      nextEl.muted=state?.room?.force_mute?false:muted;
      nextEl.volume=roomVolume();
      nextEl.dataset.prerolled='';prerolledIndex=-1;prerolledSlot=-1;
      // Do NOT commit the new slot until play() has succeeded. Previously a
      // rejected/expired play() left the failed video visible and the old ended
      // video hidden: both the loop and the watchdog then appeared stuck.
      let started=false;
      try{started=sync?await startWithBroadcastSync(nextEl):await playElement(nextEl);}catch(e){console.warn('[Clinic Signage] preroll resume failed:',e);}
      if(!started||token!==switchToken){
        if(token===switchToken){
          resetSlot(nextEl);
          nextEl.classList.remove('is-active');
          currentEl?.classList.add('is-active');
          if(!backgrounded()){confirmedPlaybackState='error';lastProgressAt=Math.min(lastProgressAt,Date.now()-15000);}
          scheduleReport(0);
          transitionInProgress=false;
        }
        return false;
      }
      nextEl.classList.add('is-active');
      activeSlot=targetSlot;index=normalized;emergencyPlaying=false;lastError=null;cycleFailures=0;confirmedPlaybackState='playing';
      markNewActiveVideo(nextEl);recordPlaybackEvent('switch_committed',{
        selected_index:normalized,load_ms:Math.round(performance.now()-startedAt),
        prepared:readyPreroll
      });
      if(v?.id)mediaFailures.delete(String(v.id));
      currentEl?.classList.remove('is-active');
      lastProgressAt=Date.now();lastProgressTime=nextEl.currentTime||0;
      watchForPreroll(nextEl,targetSlot);
      if(currentEl&&currentEl!==nextEl){try{currentEl.pause();currentEl.currentTime=0;}catch(_){}}
      transitionInProgress=false;savePosition(index);prepareNext();queueHeartbeat(true);pushLiveStatusNow();
      return true;
    }

    transitionInProgress=true;transitionStartedAt=Date.now();
    loadSlot(nextEl,v,normalized,'auto');

    /* Keep slot/index unchanged until the candidate is actually playable.
       Early commit previously left the active video and the reported playlist
       index out of sync if the very first clip failed. */
    const coldStart=!currentEl?.dataset?.videoId;

    /* 재생 가능 상태를 먼저 기다린다. 큰 파일을 바로 play()하면 6초 데드라인에 걸려
       정상 영상도 실패로 처리되던 문제 방지. 로드 오류는 즉시 실패로 돌아온다. */
    let started=false;
    if(await waitUntilPlayable(nextEl,token,12000)&&token===switchToken){
      started=sync?await startWithBroadcastSync(nextEl):await playElement(nextEl);
    }
    if(!started||token!==switchToken){
      if(token===switchToken){
        resetSlot(nextEl);
        nextEl.classList.remove('is-active');
        currentEl?.classList.add('is-active');
        transitionInProgress=false;
        if(!backgrounded()){confirmedPlaybackState='error';lastProgressAt=Math.min(lastProgressAt,Date.now()-15000);scheduleReport(0);}
      }
      return false;
    }

    /* A successful play() call is not always a decoded frame. Keep the previous
       visible frame until the replacement has data. A hidden/background TV may
       suppress requestVideoFrameCallback, so readyState is the bounded fallback. */
    if(!coldStart){
      const frameReady=await waitForRenderedFrame(nextEl,token,1200);
      if(token!==switchToken)return false;
      if(!frameReady||nextEl.readyState<2){
        resetSlot(nextEl);
        nextEl.classList.remove('is-active');
        currentEl?.classList.add('is-active');
        transitionInProgress=false;
        if(!backgrounded()){confirmedPlaybackState='error';lastProgressAt=Math.min(lastProgressAt,Date.now()-15000);scheduleReport(0);}
        return false;
      }
    }
    if(token!==switchToken)return false;
    nextEl.classList.add('is-active');
    activeSlot=targetSlot;index=normalized;emergencyPlaying=false;lastError=null;cycleFailures=0;
    markNewActiveVideo(nextEl);recordPlaybackEvent('switch_committed',{
        selected_index:normalized,load_ms:Math.round(performance.now()-startedAt),
        prepared:readyPreroll
      });
    currentEl?.classList.remove('is-active');
    confirmedPlaybackState='playing';
    if(v?.id)mediaFailures.delete(String(v.id));
    /* Do not depend on a rendering callback when the TV is behind another window. */
    if(currentEl&&currentEl!==nextEl){try{currentEl.pause();currentEl.currentTime=0;}catch(_){}}
    transitionInProgress=false;savePosition(index);prepareNext();watchForPreroll(nextEl,targetSlot);queueHeartbeat(true);pushLiveStatusNow();
    return true;
  }
  function prepareNext(){
    if(emergencyPlaying)return;
    const items=list(); if(items.length<2)return;
    const nextIndex=nextPlayableIndex(),nextVideo=items[nextIndex],el=slots[inactiveSlotIndex()];
    if(nextIndex===index%items.length||!nextVideo||!mediaUrl(nextVideo)||prerollBusy)return;
    /* Signage favors instant switching over bandwidth savings: keep the next item hot. */
    loadSlot(el,nextVideo,nextIndex,'auto');
  }
  /* Playlist order must not silently shrink after transient Edge buffering/timeouts.
     Every item is reconsidered on the next lap. During one error-recovery pass we
     still attempt each other item at most once (see handleMediaFailureOnce). */
  function nextPlayableIndex(){
    const items=list();
    return items.length?(index+1)%items.length:0;
  }
  function canAutoPlay(){return Boolean(!credentialRevoked&&state&&state.mode!=='closed'&&!state.room?.paused&&!emergencyPlaying&&list().length);}
  let playlistAdvanceBusy=false,advancePending=false;
  /* 다음 영상으로 진행: 정상 전환 → 실패 시 같은 영상 1회 재시도(슬롯 새로 로드) → 그래도 실패면 건너뛰기.
     진행 중에 들어온 ended 이벤트는 버리지 않고 끝난 뒤 다시 확인한다. */
  async function advanceSeamless(){
    // Ended clips still advance while backgrounded; only failure escalation waits.
    if(playlistAdvanceBusy){advancePending=true;return;}
    const items=list();if(!items.length)return;
    if(maybeCommitAtBoundary())return;
    playlistAdvanceBusy=true;
    const target=nextPlayableIndex();
    try{
      let ok=await switchToIndex(target);
      if(!ok&&!backgrounded()&&items===list()&&canAutoPlay()){
        console.warn('[Clinic Signage] transition failed, retrying once:',items[target]?.title||target);
        cancelPreroll();resetSlot(slots[inactiveSlotIndex()]);
        ok=await switchToIndex(target,{force:true});
      }
      if(!ok&&!backgrounded()&&items===list()&&canAutoPlay())await handleMediaFailure(items[target],target);
      if(ok&&target===0&&!pendingPlaylistState){
        completedPlaylistLaps++;
        if(completedPlaylistLaps>=1&&!previousListCleanupEligible){
          previousListCleanupEligible=true;previousProtectedState=null;updateCacheGuard();void pruneUnusedPlaylistCache();
        }
      }
    }catch(e){
      console.warn('[Clinic Signage] playlist advance failed:',e?.message||e);
      if(!backgrounded()&&items===list()&&canAutoPlay())await handleMediaFailure(items[target],target);
    }finally{
      playlistAdvanceBusy=false;
      if(advancePending){
        advancePending=false;
        const el=activeVideoEl();
        if(el&&el.ended&&canAutoPlay())queueMicrotask(()=>void advanceSeamless());
      }
    }
  }
  function blankPlayer(){
    if(credentialRevoked)return;
    ensureSurface();
    cancelPreroll();
    switchToken++;
    transitionInProgress=false;confirmedPlaybackState='idle';clearTimeout(pauseConfirmTimer);slots.forEach(el=>{try{el.pause();}catch(_){}el.classList.remove('is-active');});
    queueHeartbeat(true);
  }
  async function renderFull({allowRecovery=true}={}){
    if(credentialRevoked||!state)return;
    clearTimeout(recoveryTimer);clearTimeout(syncStartTimer);cancelPreroll();
    if(state.mode==='closed'){cancelOfflineCacheTimer();offlineCacheSyncToken++;blankPlayer();root.classList.add('is-closed');qs('#playerBar')?.remove();return true;}
    root.classList.remove('is-closed');
    const v=current();
    if(!v||!mediaUrl(v)){blankPlayer();renderBarsOnly();return;}
    ensureSurface();renderBarsOnly();
    const mySeq=++renderSeq;
    const bootStartedAt=performance.now();
    const ok=await switchToIndex(index,{sync:true});
    if(ok){emergencyPlaying=false;clearEmergencyObjectUrl();}
    recordPlaybackEvent(ok?'initial_render_ready':'initial_render_failed',{
      elapsed_ms:Math.round(performance.now()-bootStartedAt)
    });
    if(!ok&&allowRecovery&&!backgrounded()&&mySeq===renderSeq&&!emergencyPlaying&&!state?.room?.paused)await handleMediaFailure(current(),index);
    return ok;
  }
  function enableSound(){
    if(state?.room?.force_mute)return;
    soundUnlocked=true;
    slots.forEach(el=>{if(el&&el.src){el.muted=false;applyAudio(el);}});
    const el=activeVideoEl();if(el&&!state?.room?.paused)playElement(el);
    document.documentElement.requestFullscreen?.().catch(()=>{});
  }
  function applyLiveControls(){
    const el=activeVideoEl(); if(!el||!state)return;
    const vol=roomVolume();
    slots.forEach(v=>{if(v&&Math.abs(v.volume-vol)>0.01)v.volume=vol;});
    softUnmute(el);
    if(state.room.paused){
      clearTimeout(recoveryTimer);cancelPreroll();
      slots.forEach(v=>{if(v){playAttemptEpoch.set(v,(playAttemptEpoch.get(v)||0)+1);try{v.pause();}catch(_){}}});
    }
    else if(el.paused&&!el.ended&&!backgrounded())playElement(el);
    queueHeartbeat(true);
  }

  async function commitPendingPlaylist(verified){
    if(pendingPlaylistCommitBusy||!pendingReadyForCommit()||pendingPlaylistReadyState!==verified||!navigator.onLine)return false;
    pendingPlaylistCommitBusy=true;
    const previousState=state,previousIndex=index;
    const previousPlaylistSig=lastPlaylistSig,previousStateSig=lastStateSig;
    try{
      const next=withRoomPause(verified);
      const serverTime=pendingPlaylistServerTime;
      if(!next||next.mode==='closed')return false;
      // Don't mark the new manifest as known-good until it has actually
      // started playing. No media cache deletion happens in this operation.
      const endedVideoId=String(previousState?.playlist?.[previousIndex]?.id||'');
      const lastVideoPos=next.playlist?.findIndex(v=>String(v.id)===endedVideoId)??-1;
      const repairingBrokenPlayback=normalMediaIsBroken();
      state=next;
      index=repairingBrokenPlayback?0:(lastVideoPos>=0?(lastVideoPos+1)%next.playlist.length:0);
      // A deliberate recovery starts at the first valid new clip.
      if(!Number.isFinite(index))index=0;
      updatePlayerTabTitle(state);scheduleExpiry();scheduleTransition();
      const rendered=await renderFull({allowRecovery:false});
      if(credentialRevoked)return false;
      if(!rendered){
        if(emergencyPlaying) scheduleRecovery();
        rejectedSwitchSignature=playlistSignature(next);
        rejectedSwitchUntil=Date.now()+SWITCH_FAILURE_COOLDOWN_MS;
        state=previousState;index=previousIndex;
        lastPlaylistSig=previousPlaylistSig;lastStateSig=previousStateSig;
        updatePlayerTabTitle(state);scheduleExpiry();scheduleTransition();
        offlineCacheError='playlist_switch_failed_kept_previous';
        pendingPlaylistReadyState=null;
        pendingPlaylistStreamFallback=false;
        offlineCacheNextRetryAt=rejectedSwitchUntil;
        deferOfflineRetry('playlist_switch_failed');
        offlineCacheNextRetryAt=Math.max(offlineCacheNextRetryAt,rejectedSwitchUntil);
        recordPlaybackEvent('playlist_switch_rolled_back');
        // Existing active video slot remains visible on a failed candidate.
        // If no valid slot survived, explicitly attempt to restore it.
        if(!activeVideoEl()?.dataset?.videoId)await renderFull({allowRecovery:false});
        scheduleReport(0);
        if(activeVideoEl()?.ended&&canAutoPlay())queueMicrotask(()=>void advanceSeamless());
        return false;
      }
      // A more recent playlist can arrive while renderFull() awaits play().
      // Do not erase that pending update or claim it was displayed.
      if(state!==next){
        recordPlaybackEvent('playlist_switch_superseded_during_render');
        scheduleOfflinePlaylistCache(true);
        return false;
      }
      rejectedSwitchSignature='';rejectedSwitchUntil=0;
      const latestStillMatches=pendingReadyForCommit()&&pendingPlaylistReadyState===verified;
      const committedViaStream=pendingPlaylistStreamFallback;
      if(latestStillMatches)clearPendingPlaylist();
      filteredSourceSignature=next.__sourceSignature||'';
      lastPlaylistSig=filteredSourceSignature||playlistSignature(state);lastStateSig=stateSignature(state);
      previousProtectedState=previousState;previousListCleanupEligible=false;completedPlaylistLaps=0;
      cycleFailures=0;recoveryAttempts=0;recoveryStage=0;
      lastProgressAt=Date.now();lastError=null;
      // Never claim an un-cached streaming fallback is available offline.
      // Keep the previous verified manifest as the last offline recovery point.
      if(committedViaStream){
        offlineCacheReady=Boolean(offlineReadyState()?.playlist?.length);
        offlineCacheError='streaming_fallback_storage_full';
        offlineCacheNextRetryAt=Date.now()+OFFLINE_CACHE_QUOTA_RETRY_MS;
      }else if(!writeJsonStorage(OFFLINE_READY_KEY,next)){
        offlineCacheError='offline_state_commit_failed';
      }else{
        offlineCacheReady=true;offlineCacheError=filteredSourceSignature?'playlist_missing_videos_excluded':null;offlineCacheUpdatedAt=new Date().toISOString();
        writeJsonStorage(OFFLINE_CACHE_META_KEY,{ready:true,count:next.playlist?.length||0,
          total:next.playlist?.length||0,updated_at:offlineCacheUpdatedAt,
          playlist_signature:playlistSignature(next)});
      }
      updateCacheGuard();if(!filteredSourceSignature)void pruneUnusedPlaylistCache();
      saveState();recordPlaybackEvent('playlist_switch_committed',{items:next.playlist?.length||0});
      syncedAt=serverTime||syncedAt;queueHeartbeat(true);reportNow();
      // Continue staging the newer server revision without dropping this good media.
      if(!latestStillMatches&&pendingPlaylistState)scheduleOfflinePlaylistCache(true);
      else if(committedViaStream)scheduleOfflinePlaylistCache(true);
      return true;
    }finally{pendingPlaylistCommitBusy=false;}
  }
  /* fromPoll=true only for the fallback timer. A fallback poll that finds nothing new must not
     rewrite synced_at or push a status write: that used to change the status fingerprint every
     poll, which turned the admin delta query into a full-table read and doubled DB writes. */
  function stopRevokedPlayer(){
    credentialRevoked=true;
    if(!PREVIEW){try{localStorage.setItem(revokedKey,'1');[savedKey,OFFLINE_READY_KEY,OFFLINE_CACHE_META_KEY].forEach(k=>localStorage.removeItem(k));}catch(_){}}
    clearPosition();clearPendingPlaylist();offlineCacheSyncToken++;switchToken++;
    [recoveryTimer,expireTimer,transitionTimer,syncStartTimer,statePollTimer,foregroundResumeTimer].forEach(clearTimeout);
    cancelOfflineCacheTimer();
    state=null;emergencyPlaying=false;cancelPreroll();
    root.querySelectorAll('video').forEach(el=>{try{el.pause();el.removeAttribute('src');el.load();}catch(_){}});
    slots=[];clearEmergencyObjectUrl();
    root.innerHTML='<div class="player-message">기기 연결이 해제되었습니다. 관리자에게 새 TV 연결 주소를 요청하세요.</div>';
  }
  async function fetchState(opts){
    if(credentialRevoked){stopRevokedPlayer();return;}
    const fromPoll=opts?.fromPoll===true;
    if(fetchInFlight){ fetchQueued=true; if(!fromPoll)fetchQueuedUrgent=true; return; }
    if(!db)return;
    fetchInFlight=true;const requestStarted=Date.now();
    try{
      let {data,error}=await db.rpc(stateRpc,{p_key:key});
      if(error&&stateRpc!=='player_get_state'&&Signage.isMissingFunction(error)){stateRpc='player_get_state';({data,error}=await db.rpc(stateRpc,{p_key:key}));}
      if(error)throw error;
      if(fromPoll)consecutivePollFailures=0;
      if(data===null){
        const confirmation=await db.rpc('player_key_revocation_status',{p_key:key});
        if(!confirmation.error&&confirmation.data?.status==='revoked'){stopRevokedPlayer();return;}
        throw new Error('TV 상태 미확인 · 연결 유지 및 재시도');
      }
      if(!data)return;
      if(legacyRevocationPending){legacyRevocationPending=false;if(!PREVIEW)try{localStorage.removeItem(legacyRevokedKey);}catch(_){}}
      rememberRoomPause(data);
      updateServerClock(data.server_time,requestStarted,Date.now());
      if(lastNonce===null)lastNonce=data.room.reload_nonce;
      else if(data.room.reload_nonce!==lastNonce){clearPosition();intentionalNavigation=true;try{const u=new URL(location.href);u.searchParams.set('_remote_reload',String(Date.now()));location.replace(u.toString());}catch(_){location.reload();}return;}
      const newPlaylistSig=playlistSignature(data),newStateSig=stateSignature(data),playlistChanged=newPlaylistSig!==lastPlaylistSig,stateChanged=newStateSig!==lastStateSig;
      const fetchedAt=data.server_time||null;
      // The server still references a 404/410 media object intentionally omitted
      // from the last committed healthy subset; never restore that bad object on poll.
      if(filteredSourceSignature&&newPlaylistSig===filteredSourceSignature&&
          state?.mode===data.mode&&!data.force_immediate){
        state={...state,room:data.room,notice_text:data.notice_text,
          emergency_video:data.emergency_video,operating:data.operating,server_time:data.server_time};
        applyLiveControls();renderBarsOnly();scheduleExpiry();scheduleTransition();
        if(stateChanged)queueHeartbeat(true);
        return;
      }
      if(filteredSourceSignature&&newPlaylistSig!==filteredSourceSignature)filteredSourceSignature='';
      const mayStage=stageableBackgroundChange(state,data)&&!PREVIEW&&navigator.onLine&&state?.playlist?.length&&
        data.mode!=='closed'&&data.playlist?.length&&playlistChanged&&'caches' in window;
      if(mayStage&&hasUnsafeSameUrlReplacement(state,data)){
        // Same URL with changed media bytes would overwrite the old rollback
        // cache entry. Require versioned/immutable R2 object URLs from upload.
        if(lastUnsafeReplacementSignature!==newPlaylistSig){
          lastUnsafeReplacementSignature=newPlaylistSig;
          recordPlaybackEvent('playlist_rejected_reused_media_url');
        }
        clearPendingPlaylist();
        offlineCacheError='media_url_reused_for_replacement';
        // Reject the media replacement, not independent pause/mute/volume commands.
        state={...state,room:data.room,notice_text:data.notice_text,
          emergency_video:data.emergency_video,operating:data.operating,
          server_time:data.server_time};
        applyLiveControls();renderBarsOnly();scheduleExpiry();scheduleTransition();
        scheduleReport(0);return;
      }
      if(mayStage){
        const changedTarget=!pendingPlaylistState||playlistSignature(pendingPlaylistState)!==newPlaylistSig;
        pendingPlaylistState=data;pendingPlaylistServerTime=fetchedAt;
        updateCacheGuard();
        if(changedTarget){
          failedVideos.clear();
          pendingPlaylistReadyState=null;pendingPlaylistStreamFallback=false;
          pendingPlaylistFailureStreak=0;pendingCacheCount=0;pendingCacheTotal=data.playlist?.length||0;pendingSince=Date.now();
          rejectedSwitchSignature='';rejectedSwitchUntil=0;
          // Interrupt a superseded download, not the playing video.
          offlineCacheSyncToken++;offlineCacheNextRetryAt=0;
          recordPlaybackEvent('playlist_update_staged',{items:data.playlist.length});
        }
        // Apply emergency pause/mute/volume controls without switching the old media.
        // Keep active playlist and its revisions until the new media is verified.
        state={...state,room:data.room,notice_text:data.notice_text,
          emergency_video:data.emergency_video,operating:data.operating,
          server_time:data.server_time};
        updatePlayerTabTitle(state);scheduleExpiry();scheduleTransition();
        if(!emergencyPlaying)lastError=null;
        applyLiveControls();renderBarsOnly();subscribePlayerRealtime();
        cacheEmergency().catch(()=>{});scheduleOfflinePlaylistCache(changedTarget);
        // Do not report new synced_at until that playlist is actually on screen.
        if(changedTarget)queueHeartbeat(true);
        return;
      }
      // A pending update remains staged while unrelated control changes arrive.
      if(pendingPlaylistState&&newPlaylistSig===lastPlaylistSig){
        clearPendingPlaylist();
        offlineCacheSyncToken++;
      }
      if(pendingPlaylistState){clearPendingPlaylist();offlineCacheSyncToken++;}
      state=data;updatePlayerTabTitle(state);if(!emergencyPlaying)lastError=null;saveState();scheduleExpiry();scheduleTransition();
      if(state.mode!=='closed'){cacheEmergency().catch(()=>{});scheduleOfflinePlaylistCache(playlistChanged);}
      else{clearPendingPlaylist();cancelOfflineCacheTimer();offlineCacheSyncToken++;}
      subscribePlayerRealtime();
      lastStateSig=newStateSig;
      const meaningful=!fromPoll||playlistChanged||stateChanged||!syncedAt;
      if(playlistChanged||state?.mode==='closed'){lastPlaylistSig=newPlaylistSig;index=restoredIndex(data);cycleFailures=0;recoveryAttempts=0;recoveryStage=0;lastProgressAt=Date.now();emergencyPlaying=false;await renderFull();if(meaningful)syncedAt=fetchedAt;queueHeartbeat(true);}
      else{if(stateChanged){applyLiveControls();renderBarsOnly();queueHeartbeat(true);}if(meaningful)syncedAt=fetchedAt;}
      if(meaningful)reportNow();
    }catch(e){if(fromPoll)consecutivePollFailures=Math.min(4,consecutivePollFailures+1);lastError=e?.message||String(e);if(state?.mode!=='closed'&&!navigator.onLine){const cached=await verifiedOfflineReadyState();if(cached?.playlist?.length&&(!activeVideoEl()?.dataset?.videoId||activeVideoEl()?.error)){state=cached;updatePlayerTabTitle(state);lastPlaylistSig=playlistSignature(cached);lastStateSig=stateSignature(cached);index=restoredIndex(cached);lastError=null;await renderFull();}}queueHeartbeat(true);}
    finally{fetchInFlight=false;scheduleStatePoll();if(fetchQueued){const urgent=fetchQueuedUrgent;fetchQueued=false;fetchQueuedUrgent=false;queueMicrotask(()=>fetchState({fromPoll:!urgent}));}}
  }
  async function loadSaved(){
    if(credentialRevoked){stopRevokedPlayer();return;}
    if(legacyRevocationPending){root.innerHTML='<div class="player-message">이전 연결 해제 기록 확인 중 · 관리자 확인 필요</div>';return;}
    try{
      const saved=readJsonStorage(savedKey),offline=await verifiedOfflineReadyState();
      const initial=withRoomPause((!navigator.onLine&&offline)||saved||offline);
      if(!credentialRevoked&&initial?.playlist){state=initial;updatePlayerTabTitle(state);lastPlaylistSig=playlistSignature(initial);lastStateSig=stateSignature(initial);index=restoredIndex(initial);renderFull();}
    }catch(_){}
  }

  async function cacheEmergency(){
    if(PREVIEW)return false;
    const url=emergencyUrl();if(!('caches' in window))return false;
    if(state?.mode==='closed')return false;if(!url){await caches.delete(EMERGENCY_CACHE);return false;}
    const size=Number(state?.emergency_video?.size||0);if(size>MAX_EMERGENCY_CACHE_BYTES)return false;
    const cache=await caches.open(EMERGENCY_CACHE),existing=await cache.match(url);if(existing)return true;
    const response=await fetch(url,{cache:'no-store'});if(!response.ok)throw new Error(`emergency_http_${response.status}`);
    await cache.put(url,response);const keys=await cache.keys();await Promise.all(keys.filter(r=>r.url!==new URL(url,location.href).href).map(r=>cache.delete(r)));return true;
  }
  async function playEmergencyCached(){
    if(credentialRevoked||legacyRevocationPending||state?.room?.paused)return false;
    const url=emergencyUrl();if(!url||!('caches' in window))return false;
    try{
      const cache=await caches.open(EMERGENCY_CACHE),response=await cache.match(url);if(!response)return false;
      const blob=await response.blob();if(credentialRevoked||state?.room?.paused)return false;clearEmergencyObjectUrl();emergencyObjectUrl=URL.createObjectURL(blob);ensureSurface();
      const target=inactiveSlotIndex(),nextEl=slots[target],currentEl=activeVideoEl();switchToken++;
      try{nextEl.pause();}catch(_){}nextEl.loop=true;nextEl.dataset.videoId=String(state?.emergency_video?.id||'emergency');nextEl.dataset.mediaUrl=emergencyObjectUrl;nextEl.src=emergencyObjectUrl;applyAudio(nextEl);nextEl.load();
      if(!(await waitUntilPlayable(nextEl,switchToken)))return false;
      if(!(await playElement(nextEl)))return false;
      nextEl.classList.add('is-active');currentEl?.classList.remove('is-active');activeSlot=target;emergencyPlaying=true;transitionInProgress=false;confirmedPlaybackState='emergency';lastError='네트워크 장애 · 비상영상 재생 중';pushHeartbeatNow();pushLiveStatusNow();scheduleRecovery();return true;
    }catch(_){return false;}
  }
  async function probeMedia(){
    const url=mediaUrl(current());if(!url)return false;
    try{const r=await fetch(url,{method:'GET',headers:{Range:'bytes=0-0'},cache:'no-store'});return r.ok||r.status===206;}
    catch(_){try{await fetch(url,{method:'HEAD',mode:'no-cors',cache:'no-store'});return true;}catch(__){return false;}}
  }
  function scheduleRecovery(){if(credentialRevoked)return;clearTimeout(recoveryTimer);recoveryTimer=setTimeout(async()=>{
    await fetchState();
    // The active failure can be repaired by a newer staged manifest even if the
    // old media probe always fails (404, decode failure, removed R2 object).
    if(maybeCommitAtBoundary())return;
    if(await probeMedia()){emergencyPlaying=false;await renderFull();}
    else scheduleRecovery();
  },15000);}
  /* The active slot's 'error' event and the caller of a failed switch can both report the same
     failure. Only one recovery pass runs at a time so failures are not double-counted. */
  let mediaFailureBusy=false;
  async function handleMediaFailure(v,failedIndex){
    if(!state||state.mode==='closed'||state.room?.paused||mediaFailureBusy||backgrounded())return;
    mediaFailureBusy=true;
    try{await handleMediaFailureOnce(v,failedIndex);}finally{mediaFailureBusy=false;}
  }
  /* 실패한 영상(failedIndex) 다음 순서부터 차례로 시도한다. 실패한 영상은 이번 복구에서만
     맨 마지막 후보로 미루고, 다음 바퀴에서는 정상적으로 다시 재생을 시도한다. */
  async function handleMediaFailureOnce(v,failedIndex){
    const id=String(v?.id||mediaUrl(v)||'unknown'),prev=mediaFailures.get(id)||{count:0,lastAt:0};
    const nextFailure={count:prev.count+1,lastAt:Date.now()};mediaFailures.set(id,nextFailure);
    lastError=`재생 실패: ${v?.title||'영상'}`;cycleFailures++;queueHeartbeat(true);scheduleReport(0);
    console.warn('[Clinic Signage] recovering failed video:',v?.title||id);recordPlaybackEvent('hard_media_failure',{failed_index:failedIndex});
    const items=list();if(!items.length)return;
    const base=Number.isInteger(failedIndex)&&failedIndex>=0&&failedIndex<items.length?failedIndex:(index%items.length);
    cancelPreroll();
    // A transient decode/network error should not cut the clip instantly.
    // Retry the same file once before considering other playlist entries.
    if(Number.isInteger(failedIndex)&&failedIndex===index&&slots[inactiveSlotIndex()]){
      const same=await switchToIndex(index,{force:true});
      if(same){recordPlaybackEvent('same_video_recovered');return;}
    }
    for(let step=1;step<=items.length;step++){
      if(items!==list()||!canAutoPlay())return; // 재생목록 교체/정지/비상영상: 새 상태가 우선
      const candidateIndex=(base+step)%items.length;
      const isFailed=candidateIndex===base;
      if(!items[candidateIndex]||!mediaUrl(items[candidateIndex]))continue;
      if(isFailed)resetSlot(slots[inactiveSlotIndex()]);
      const ok=await switchToIndex(candidateIndex,{force:isFailed});
      if(ok){recordPlaybackEvent('skip_unplayable_clip',{failed_index:base,selected_index:candidateIndex});return;}
    }
    cycleFailures=0;if(await playEmergencyCached())return;scheduleRecovery();
  }

  function scheduleExpiry(){clearTimeout(expireTimer);if(!state?.session_expires_at)return;const ms=new Date(state.session_expires_at).getTime()-serverNow();if(ms>0)expireTimer=setTimeout(fetchState,ms+1200);}
  function scheduleTransition(){clearTimeout(transitionTimer);if(!state?.next_transition_at)return;const ms=new Date(state.next_transition_at).getTime()-serverNow();if(ms>0)transitionTimer=setTimeout(fetchState,ms+500);}
  function playbackState(){if(state?.mode==='closed')return 'closed';if(state?.room?.paused)return 'paused';const el=activeVideoEl();if(backgrounded()&&el&&!el.error&&!state?.room?.paused)return el.ended?'ended':(el.paused?'loading':'playing');if(!el)return list().length?'loading':'idle';if(lastError&&!emergencyPlaying)return 'error';if(state?.room?.paused)return 'paused';if(transitionInProgress)return confirmedPlaybackState==='playing'?'playing':'loading';if(emergencyPlaying)return 'emergency';if(el.ended)return 'ended';if(el.paused)return 'paused';if(el.readyState<3)return 'loading';if(confirmedPlaybackState==='playing')return 'playing';return 'playing';}
  // 설치형 플레이어(데스크톱 앱)가 읽는 명시적 재생 상태. 화면을 바꾸지 않는 읽기 전용 값이다.
  // playing / emergency / transition / loading / idle_closed / paused / no_content / error / revoked
  function explicitPlayerState(){
    const el=activeVideoEl(),items=list();
    const expects=!!state&&state.mode!=='closed'&&!state?.room?.paused&&(items.length>0||!!state?.emergency_video);
    let s;
    if(credentialRevoked)s='revoked';
    else if(!state)s='loading';
    else if(state.mode==='closed')s='idle_closed';
    else if(state?.room?.paused)s='paused';
    else if(emergencyPlaying)s='emergency';
    else if(!items.length)s='no_content';
    else if(transitionInProgress)s='transition';
    else if((lastError&&!emergencyPlaying)||confirmedPlaybackState==='error'||el?.error)s='error';
    else if(!el||el.readyState<3||el.paused)s='loading';
    else s='playing';
    return {state:s,expects_playback:expects,mode:String(state?.mode||''),video_id:String((emergencyPlaying?state?.emergency_video?.id:current()?.id)||''),asset_rev:APP_ASSET_REV,version:APP_VERSION};
  }
  try{Object.defineProperty(window,'__CLINIC_SIGNAGE_PLAYER_STATE__',{configurable:true,get(){try{return explicitPlayerState();}catch(_){return {state:'unknown'};}}});}catch(_){}
  function buildLiveStatus(){
    const el=activeVideoEl(),v=emergencyPlaying?state?.emergency_video:current(),items=list(),currentIndex=items.length?(index%items.length):0,nextVideo=items.length>1?items[(currentIndex+1)%items.length]:null;
    const waitingForHealthyBoundary=Boolean(pendingReadyForCommit()&&!normalMediaIsBroken()&&
      activeVideoEl()&&!activeVideoEl().ended);
    const cacheDiagnostic=pendingSince&&Date.now()-pendingSince>10*60*1000&&
      !waitingForHealthyBoundary?'pending_stuck':offlineCacheError;
    return {video_id:v?.id||null,title:v?.title||null,mode:emergencyPlaying?'emergency':state?.mode,playback_state:playbackState(),current_time:el&&Number.isFinite(el.currentTime)?Math.round(el.currentTime):0,duration:el&&Number.isFinite(el.duration)?Math.round(el.duration):0,muted:Boolean(el?.muted),volume:el?Math.round(el.volume*100):Number(state?.room?.volume||0),online:navigator.onLine,visibility_state:document.visibilityState==='hidden'?'hidden':'visible',window_focused:document.hasFocus(),error:lastError,source:emergencyPlaying?'emergency-cache':(!navigator.onLine&&offlineCacheReady?'offline-playlist-cache':'cloud-r2'),recovery_stage:recoveryStage||null,synced_at:syncedAt,sync_revision:state?.sync_revision?String(state.sync_revision).slice(0,160):null,playlist_video_ids:emergencyPlaying?(v?.id?[v.id]:[]):items.slice(0,20).map(item=>item.id).filter(Boolean),playlist_titles:emergencyPlaying?(v?.title?[v.title]:[]):items.slice(0,8).map(item=>String(item.title||'영상').slice(0,120)),playlist_count:emergencyPlaying?(v?1:0):items.length,current_index:emergencyPlaying?0:currentIndex,next_title:emergencyPlaying?null:(nextVideo?.title||null),offline_cache_ready:offlineCacheReady,offline_cache_count:offlineCacheCount,offline_cache_total:offlineCacheTotal,offline_cache_error:cacheDiagnostic,storage_persisted:storagePersisted,active_hash:statusPlaylistHash(state),pending_hash:statusPlaylistHash(pendingPlaylistState),pending_count:pendingPlaylistState?pendingCacheCount:null,pending_total:pendingPlaylistState?pendingCacheTotal:null,failed_videos:[...failedVideos.values()].slice(-5),operating_active:state?.operating?.active!==false,priority:state?.priority||state?.mode||'default',update_pending_version:updatePendingVersion,update_error:updateError||null,failed_video_count:[...mediaFailures.values()].filter(x=>x.count>=MEDIA_FAILURE_LIMIT).length,app_version:APP_VERSION,reported_at:new Date().toISOString()};
  }
  /* Live status report: meaningful changes wake admin/staff immediately; presence stays low-frequency. */
  /* Status class: what an admin card can actually show differently. Video-to-video transitions
     inside one playlist stay "active" so they do not wake every admin tab or write analytics. */
  function statusClassKey(st){
    const p=String(st?.playback_state||'');
    // Initial loading -> first real video frame must wake the admin immediately.
    // A playing-to-playing playlist transition keeps the same key, avoiding per-video wake-ups.
    const c=p==='emergency'?'playing':p;
    return `${c}|${st?.mode||''}|${st?.error?1:0}|${st?.recovery_stage||0}|${st?.update_pending_version||''}|${st?.offline_cache_error?1:0}|${st?.pending_hash||''}|${Number(st?.failed_video_count||0)>0?1:0}`;
  }
  let lastWakeKey=null,lastWakeAt=0,lastHeartbeatKey=null,wakeRetryTimer=null;
  function notifyAdminOnStatusChange(wakeKey){
    if(wakeKey===lastWakeKey){clearTimeout(wakeRetryTimer);wakeRetryTimer=null;return;}
    clearTimeout(wakeRetryTimer);wakeRetryTimer=null;
    const isFirstPlayback=wakeKey.startsWith('playing|')&&!String(lastWakeKey||'').startsWith('playing|');
    const delay=isFirstPlayback?0:Math.max(0,10000-(Date.now()-lastWakeAt));
    const send=()=>{
      wakeRetryTimer=null;
      // Confirm the current state before waking: never send a stale 'playing' notification.
      const latest=statusClassKey(buildLiveStatus());
      if(latest===lastWakeKey)return;
      lastWakeKey=latest;lastWakeAt=Date.now();void broadcastStatusWake();
    };
    if(delay)wakeRetryTimer=setTimeout(send,delay);else send();
  }
  /* Admin wake-up goes out through the Realtime REST endpoint. Players no longer join the
     site status channel, so one player's wake is not fanned out to every other player
     in the hospital (Realtime bills per delivered message). */
  async function broadcastStatusWake(){
    const cfg=Signage.cfg,site=state?.room?.site_id;
    if(!state?.room?.id||!site||!cfg?.supabaseUrl)return false;
    try{
      const r=await fetch(`${String(cfg.supabaseUrl).replace(/\/+$/,'')}/realtime/v1/api/broadcast`,{
        method:'POST',cache:'no-store',keepalive:true,
        headers:{apikey:cfg.supabaseAnonKey,Authorization:`Bearer ${cfg.supabaseAnonKey}`,'Content-Type':'application/json'},
        body:JSON.stringify({messages:[{topic:`clinic-signage-status:${site}`,event:'changed',payload:{room_id:state.room.id,at:new Date().toISOString()},private:false}]})
      });
      return r.ok;
    }catch(_){return false;}
  }
  async function reportLive({wake=false}={}){
    if(PREVIEW)return;
    if(wake)reportWakePending=true;
    if(reportInFlight){reportQueued=true;return;}if(!db||!state?.room)return;reportInFlight=true;
    clearTimeout(reportTimer);reportTimer=null;
    const shouldWake=reportWakePending;reportWakePending=false;
    try{
      const status=heartbeatSafeStatus(buildLiveStatus());
      let {error}=await db.rpc(reportRpc,{p_key:key,p_status:status});
      if(error&&reportRpc!=='player_live_ping'&&Signage.isMissingFunction(error)){reportRpc='player_live_ping';({error}=await db.rpc(reportRpc,{p_key:key,p_status:status}));}
      if(error)throw error;
      lastReportAt=Date.now();
      const wakeKey=statusClassKey(status);
      /* Wake as soon as playback first succeeds. If another wake happened within
         10 seconds, defer (rather than drop) this transition notification. */
      if(shouldWake)notifyAdminOnStatusChange(wakeKey);
    }catch(e){console.warn('Clinic Signage live report failed:',e?.message||e);if(shouldWake)reportWakePending=true;}
    finally{reportInFlight=false;if(reportQueued){reportQueued=false;scheduleReport(250,reportWakePending);}}
  }
  /* Coalesce bursts (playing + heartbeat + transition) into one write. */
  function scheduleReport(delay=250,wake=true){if(wake)reportWakePending=true;if(reportTimer)return;reportTimer=setTimeout(()=>{reportTimer=null;void reportLive({wake:reportWakePending});},delay);}
  function reportNow(){clearTimeout(reportTimer);reportTimer=null;void reportLive({wake:true});}
  function pushLiveStatusNow(){scheduleReport(100,true);}
  /* limit must be shorter than the interval. With limit==interval the tick fires a few ms
     "early" relative to lastReportAt (set after the RPC returns), skips, and an idle/paused/closed
     TV ends up reporting every 2x interval (600s) — exactly the 10-min offline threshold. */
  function presenceTick(){const limit=(state?.mode==='closed'?5*60*1000:LIVE_PRESENCE_MS)*0.8;if(Date.now()-lastReportAt>=limit)void reportLive({wake:false});}
  function heartbeatSafeStatus(input){
    // Keep the heartbeat under the PostgreSQL 4096-byte jsonb storage limit.
    // A deliberately small wire budget also accounts for JSONB object overhead.
    const out={...input};
    const bytes=obj=>new TextEncoder().encode(JSON.stringify(obj)).length;
    if(bytes(out)>3000){out.failed_videos=[];out.playlist_titles=[];out.playlist_video_ids=[];}
    for(const field of ['title','next_title','error','sync_revision']){
      while(bytes(out)>3000&&out[field])out[field]=String(out[field]).slice(0,Math.max(0,String(out[field]).length-32));
    }
    if(bytes(out)>3000){delete out.pending_hash;delete out.active_hash;delete out.offline_cache_error;}
    return out;
  }
  async function heartbeat(){
    if(PREVIEW)return;
    if(heartbeatInFlight){heartbeatQueued=true;return;}if(!db||!state?.room)return;if(state?.mode==='closed'&&Date.now()-lastHeartbeatAt<5*60*1000)return;heartbeatInFlight=true;
    try{
      const status=heartbeatSafeStatus(buildLiveStatus());
      const {error}=await db.rpc('player_heartbeat',{p_key:key,p_status:status});
      if(error)throw error;
      lastHeartbeatAt=Date.now();lastHeartbeatKey=statusClassKey(status);
    }catch(e){
      console.warn('Clinic Signage heartbeat failed:',e?.message||e);
      /* Live presence must never depend on the heavier analytics heartbeat. */
      scheduleReport();
    }finally{heartbeatInFlight=false;if(heartbeatQueued){heartbeatQueued=false;queueMicrotask(heartbeat);}}
  }

  /* Playback watchdog. A slow frame callback is not an error. A genuinely
     frozen player gets same-clip recovery first; skip only for hard media
     errors or after a prolonged, confirmed failure. No mid-clip reload on
     the ordinary 12s Chromium background/decoder scheduling jitter. */
  // Detect a frozen playhead earlier; all first-stage remedies are non-destructive.
  const STALL_MS=12000,TRANSITION_HANG_MS=30000;
  const STALL_SKIP_MS=180000,RETRY_GAP_MS=12000;
  let lastPauseResumeAttemptAt=0;
  const PAUSE_RESUME_AFTER_MS=3500,PAUSE_RESUME_GAP_MS=9000;
  async function backgroundPlaybackCheck(){
    if(!backgrounded()||!canAutoPlay()||backgroundRetryBusy||foregroundResumeBusy||
       playlistAdvanceBusy||mediaFailureBusy||stallRecovering||transitionInProgress)return;
    const el=activeVideoEl(),v=current();
    if(!el||!v)return;
    // The ended event can be throttled or dropped in an occluded window.
    if(el.ended){
      if(Date.now()-backgroundRetryAt<BACKGROUND_RETRY_MS)return;
      backgroundRetryAt=Date.now();
      recordPlaybackEvent('background_ended_event_missing');void advanceSeamless();
      return;
    }
    // Do not classify lack of frame callbacks in a hidden tab as a stall.
    // Retry only when Chrome explicitly reports that playback is paused.
    if(!el.paused||el.error||!slotMatches(el,v))return;
    if(Date.now()-backgroundRetryAt<BACKGROUND_RETRY_MS)return;
    backgroundRetryAt=Date.now();backgroundRetryBusy=true;
    try{
      // The browser may reject a hidden-tab play() due to autoplay policy.
      // Such rejection must not mark the MP4 bad or reload the kiosk.
      await playElement(el);
      if(!backgrounded())onPlayerForeground();
      else if(!el.paused&&!el.ended){lastError=null;confirmedPlaybackState='playing';scheduleReport(0);}
    }catch(e){console.warn('[Clinic Signage] background resume deferred:',e?.message||e);}
    finally{backgroundRetryBusy=false;}
  }
  async function playbackWatchdog(){
    if(!state||state.mode==='closed'||state.room?.paused||emergencyPlaying||!list().length||stallRecovering)return;
    if(backgrounded()){await backgroundPlaybackCheck();return;}
    if(inForegroundGrace())return;
    if(playlistAdvanceBusy||mediaFailureBusy)return; // 진행/복구 담당이 이미 동작 중
    if(transitionInProgress){
      if(Date.now()-transitionStartedAt<TRANSITION_HANG_MS)return;
      console.warn('[Clinic Signage] transition hung, releasing it');
      switchToken++;transitionInProgress=false;cancelPreroll();clearTimeout(syncStartTimer);
      lastProgressAt=Math.min(lastProgressAt,Date.now()-STALL_MS);
    }
    const el=activeVideoEl(),desired=current();
    const mismatched=!slotMatches(el,desired);
    /* 영상 끝에서 멈췄는데 다음으로 넘어가지 않았다 = ended 이벤트 유실/진행 누락. */
    const atEnd=el&&!mismatched&&!el.error&&(el.ended||(el.paused&&Number.isFinite(el.duration)&&el.duration>0&&el.currentTime>=el.duration-0.3));
    if(atEnd){
      if(Date.now()-lastProgressAt>=1500){lastProgressAt=Date.now();void advanceSeamless();}
      return;
    }
    // Progress is measured from the media playhead, never from a successful
    // play() promise or a reset watchdog timer. Check even if timeupdate was
    // throttled so the watchdog cannot mistake a healthy clip for frozen.
    if(!mismatched&&el&&markVideoProgress(el))return;
    const stalledFor=Date.now()-lastVerifiedProgressAt;
    // Chromium/Windows may unexpectedly pause an otherwise healthy clip.
    // Resume the same element without load(), seeking or advancing the playlist.
    // Do not interfere with an intentionally paused room, hidden-tab recovery,
    // an ended clip, or an in-flight playlist transition.
    if(el&&!mismatched&&!el.error&&el.paused&&!el.ended&&!el.seeking&&
       stalledFor>=PAUSE_RESUME_AFTER_MS&&
       Date.now()-lastPauseResumeAttemptAt>=PAUSE_RESUME_GAP_MS){
      lastPauseResumeAttemptAt=Date.now();
      recordPlaybackEvent('unexpected_pause_resume',{stalled_seconds:Math.round(stalledFor/1000)});
      void playElement(el).catch(e=>console.warn('[Clinic Signage] pause resume failed:',e));
      return;
    }
    if(stalledFor<STALL_MS)return;
    if(!freezeStartedAt||freezeClipIndex!==index){freezeStartedAt=lastVerifiedProgressAt;freezeClipIndex=index;sameClipReloadAttempted=false;}
    const totalFreezeMs=Date.now()-freezeStartedAt;
    if(Date.now()-lastRecoveryAt<RETRY_GAP_MS)return;
    // Seek/end handling is separate. A media decoder error is an explicit
    // failure; a stalled clock alone is not evidence a clip is corrupt.
    if(el?.error){recordPlaybackEvent('watchdog_media_error',{code:el.error.code});await handleMediaFailure(desired,index);return;}
    stallRecovering=true;lastRecoveryAt=Date.now();
    recoveryIndex=index;
    recoveryAttempts++;
    recoveryStage=Math.min(3,recoveryAttempts);
    recordPlaybackEvent('progress_stalled',{stalled_seconds:Math.round(stalledFor/1000),recovery_stage:recoveryStage,ready_state:el?.readyState??null,buffered_seconds:Math.round(bufferedAhead(el)*10)/10});
    try{
      if(totalFreezeMs>=STALL_SKIP_MS){
        // Only after three minutes with no playhead progress: treat as an
        // unrecoverable freeze, not ordinary buffering. Record the reason.
        recordPlaybackEvent('skip_prolonged_freeze',{stalled_seconds:Math.round(totalFreezeMs/1000)});
        await handleMediaFailure(desired,index);
      }else if(totalFreezeMs>=90000&&recoveryAttempts>=2&&!sameClipReloadAttempted){
        sameClipReloadAttempted=true;
        // A fresh slot is a last resort; unlike normal buffer retries this
        // may restart the current clip, so never do it for a short stall.
        recordPlaybackEvent('reload_same_video',{stalled_seconds:Math.round(stalledFor/1000)});
        cancelPreroll();resetSlot(slots[inactiveSlotIndex()]);
        await switchToIndex(index,{force:true});
      }else if(el&&!mismatched){
        // Same element, same time position; no jump to another playlist item.
        if(el.paused){await playElement(el);}
        // An unpaused element waiting for network data should not be replayed
        // or seeked; the browser will resume when R2 delivers more bytes.
        // Retain the 90s same-clip reload as the bounded last resort.
      }else if(mismatched){
        await switchToIndex(index,{force:true});
      }
    }catch(e){console.warn('[Clinic Signage] non-destructive recovery failed:',e?.message||e);}
    finally{stallRecovering=false;scheduleReport(0);}
  }
  function pushHeartbeatNow(){clearTimeout(heartbeatTimer);heartbeatTimer=null;void heartbeat();}
  /* The analytics heartbeat (row lock on rooms + daily upsert + event insert) runs on its
     60s interval. An early heartbeat is sent only when the status class changed
     (playing -> paused/error/closed/mode change), not on every video transition. */
  function queueHeartbeat(immediate=false){
    if(immediate&&lastHeartbeatKey!==null&&state?.room&&statusClassKey(buildLiveStatus())===lastHeartbeatKey)return;
    /* Early heartbeats are spaced at least 10s apart so a flapping state cannot hammer the
       analytics write path; the latest status is what gets sent when the timer fires. */
    clearTimeout(heartbeatTimer);const wait=immediate?Math.max(0,10000-(Date.now()-lastHeartbeatAt)):1200;heartbeatTimer=setTimeout(heartbeat,wait);
  }
  async function acquireWake(){try{if(navigator.wakeLock&&document.visibilityState==='visible'){try{await wakeLock?.release();}catch(_){}wakeLock=await navigator.wakeLock.request('screen');}}catch(_){}}

  let realtimeRoomId=null,realtimeDbChannel=null,roomBroadcastChannel=null,realtimeFetchTimer=null,statePollTimer=null,realtimeControlReady=false,realtimeControlWasReady=false;
  let reportWakePending=false,fetchQueuedUrgent=false;
  function requestRealtimeState(){
    clearTimeout(realtimeFetchTimer);
    /* room:{key} and player_control_signals can fire for one action; 150ms coalesces
       them into a single player_get_state call. */
    realtimeFetchTimer=setTimeout(()=>fetchState(),150);
  }
  function subscribePlayerRealtime(){
    // Default scale profile: do not open two persistent Realtime channels per TV.
    // Polling still catches remote configuration changes; first boot loads immediately.
    if(Signage.cfg.enablePlayerRealtime!==true)return;
    if(!db)return;
    const roomId=state?.room?.id||null;
    if(!roomBroadcastChannel){
      roomBroadcastChannel=db.channel(`room:${key}`).on('broadcast',{event:'refresh'},requestRealtimeState).subscribe();
    }
    if(!roomId||realtimeRoomId===roomId)return;
    if(realtimeDbChannel)db.removeChannel(realtimeDbChannel);
    realtimeRoomId=roomId;realtimeControlReady=false;
    // Canonical control wake-up channel. This table has a public SELECT policy by design,
    // so anonymous player screens can receive its Realtime UPDATE even though rooms and
    // other admin tables remain protected by RLS.
    realtimeDbChannel=db.channel(`clinic-player-control-${roomId}`)
      .on('postgres_changes',{event:'*',schema:'public',table:'player_control_signals',filter:`room_id=eq.${roomId}`},requestRealtimeState)
      .subscribe(status=>{
        const ready=status==='SUBSCRIBED';
        if(ready===realtimeControlReady)return;
        const reconnected=ready&&realtimeControlWasReady;
        realtimeControlReady=ready;if(ready)realtimeControlWasReady=true;
        /* Reconnected: catch up on anything missed while the socket was down. */
        if(reconnected)requestRealtimeState();else if(!ready)scheduleStatePoll();
      });
  }


  const PLAYER_FALLBACK_MS=Math.max(15000,Number(Signage.cfg.pollMs)||20000);
  const LIVE_PRESENCE_MS=Math.max(30000,Number(Signage.cfg.livePresenceMs)||300000);
  /* Admin (common.js) marks a room "delayed" after 7 min and offline after onlineThresholdMs
     (10 min) and polls every 60s, so a ~5-min presence write leaves one missed report of margin. */
  const PLAYBACK_PRESENCE_STALE_MS=Math.max(25000,LIVE_PRESENCE_MS-5000);
  const PLAYBACK_PRESENCE_RETRY_MS=10000;
  const ANALYTICS_HEARTBEAT_MS=Math.max(60000,Number(Signage.cfg.heartbeatMs)||300000);
  const CLOSED_FALLBACK_MS=10*60*1000;
  /* While the Realtime control channel is subscribed it is the primary path, so the
     full-state fallback poll backs off. If the socket drops, the short interval returns. */
  const PLAYER_REALTIME_FALLBACK_MS=Math.max(PLAYER_FALLBACK_MS,Number(Signage.cfg.pollMsRealtime)||60000);
  let consecutivePollFailures=0;
  function scheduleStatePoll(){
    clearTimeout(statePollTimer);
    if(credentialRevoked)return;
    const base=state?.mode==='closed'?CLOSED_FALLBACK_MS:(realtimeControlReady?PLAYER_REALTIME_FALLBACK_MS:PLAYER_FALLBACK_MS);
    // Per-device jitter disperses startup/reconnect storms across 100 hospitals.
    // Failed requests back off (max 10min); successful polls reset the delay.
    const backoff=Math.min(600000,base*Math.pow(2,Math.min(consecutivePollFailures,4)));
    const wait=Math.round(backoff*(0.85+Math.random()*0.30));
    statePollTimer=setTimeout(()=>void fetchState({fromPoll:true}),wait);
  }

  function onPlayerBackground(){
    // Do not cancel a running transition or stop the active video when hidden.
    // Pause only error/stall judgements; ended events still advance the playlist.
    clearTimeout(pauseConfirmTimer);
    lastProgressAt=Date.now();
    backgroundRetryAt=0;
  }
  async function resumePlayerForeground(){
    if(backgrounded()||foregroundResumeBusy||!canAutoPlay())return;
    if(playlistAdvanceBusy||mediaFailureBusy){
      clearTimeout(foregroundResumeTimer);
      foregroundResumeTimer=setTimeout(()=>void resumePlayerForeground(),750);return;
    }
    foregroundResumeBusy=true;
    try{
      const el=activeVideoEl(),v=current();
      if(!el||!v){await renderFull();return;}
      if(!slotMatches(el,v)||el.error){
        await handleMediaFailure(v,index);return;
      }
      if(el.ended||(el.paused&&Number.isFinite(el.duration)&&el.duration>0&&el.currentTime>=el.duration-0.3)){
        await advanceSeamless();return;
      }
      if(el.paused&&!state.room?.paused){
        const ok=await playElement(el);
        if(!ok&&!backgrounded()){recordPlaybackEvent('foreground_resume_deferred');scheduleReport(0);}
        return;
      }
      // Do not turn a covered window into a permanent 'error' alert.
      if(!el.paused&&!el.error){lastError=null;confirmedPlaybackState='playing';}
      prepareNext();
      if(!el.paused&&!el.ended)watchForPreroll(el,activeSlot);
      pushLiveStatusNow();
    }finally{
      lastProgressAt=Date.now();lastProgressTime=activeVideoEl()?.currentTime||0;
      foregroundResumeBusy=false;
    }
  }
  function onPlayerForeground(){
    foregroundGraceUntil=Date.now()+FOREGROUND_GRACE_MS;
    lastProgressAt=Date.now();
    clearTimeout(foregroundResumeTimer);
    foregroundResumeTimer=setTimeout(()=>void resumePlayerForeground(),350);
  }

  async function startPlayer(){
    if(credentialRevoked){stopRevokedPlayer();return;}
    ensureSurface();
    // Offline media requests must be intercepted BEFORE <video> loads its source.
    // Without this ordering a reboot without network can show a blank player.
    if(!PREVIEW)await Promise.race([registerPlayerServiceWorker(),new Promise(resolve=>setTimeout(resolve,5000))]);
    await loadSaved();
    if(!PREVIEW){updateCacheGuard();setInterval(updateCacheGuard,30000);}
    acquireWake();
    void fetchState();
  }
  void startPlayer();
  document.addEventListener('visibilitychange',()=>{acquireWake();if(backgrounded()){onPlayerBackground();return;}onPlayerForeground();scheduleReport();void checkForPlayerUpdate(true);});
  window.addEventListener('focus',()=>{if(!backgrounded())onPlayerForeground();scheduleReport();void checkForPlayerUpdate();});
  window.addEventListener('blur',()=>{scheduleReport(200,false);});
  window.addEventListener('online',()=>{fetchState();scheduleOfflinePlaylistCache(true);void checkForPlayerUpdate(true);});
  window.addEventListener('offline',()=>{cancelOfflineCacheTimer();clearPendingPlaylist();offlineCacheSyncToken++;void (async()=>{
    const cached=await verifiedOfflineReadyState();
    if(!credentialRevoked&&state?.mode!=='closed'&&cached&&playlistSignature(cached)!==playlistSignature(state)&&
       (!activeVideoEl()?.dataset?.videoId||activeVideoEl()?.error)){
      state=cached;lastPlaylistSig=playlistSignature(cached);lastStateSig=stateSignature(cached);index=restoredIndex(cached);await renderFull();
    }
  })();});
  // Best-effort shutdown notice. A covered/background window does not trigger pagehide.
  // The browser may drop requests during a crash/power loss; server-side TTL is still authoritative.
  window.addEventListener('pagehide',()=>{
    /* Skip for our own reloads (update/remote reload/stall recovery): the new page reports
       within seconds, and a late keepalive "stopped" could overwrite that fresh status. */
    if(PREVIEW||intentionalNavigation||!state?.room?.id||!db)return;
    try{
      const cfg=Signage.cfg;
      const url=`${String(cfg.supabaseUrl).replace(/\/+$/,'')}/rest/v1/rpc/player_report`;
      const payload={p_key:key,p_status:{...buildLiveStatus(),playback_state:'stopped',online:false}};
      void fetch(url,{method:'POST',keepalive:true,cache:'no-store',headers:{apikey:cfg.supabaseAnonKey,Authorization:`Bearer ${cfg.supabaseAnonKey}`,'Content-Type':'application/json'},body:JSON.stringify(payload)}).catch(()=>{});
    }catch(_){}
  });
  window.addEventListener('beforeunload',()=>{clearTimeout(wakeRetryTimer);clearEmergencyObjectUrl();clearTimeout(realtimeFetchTimer);clearTimeout(statePollTimer);clearTimeout(reportTimer);cancelOfflineCacheTimer();[realtimeDbChannel,roomBroadcastChannel].forEach(ch=>{if(ch)db?.removeChannel(ch);});});
  setTimeout(()=>void checkForPlayerUpdate(true),8000);
  /* Fallback only: Realtime wake-ups are primary. Closed rooms back off to 10 minutes. */
  scheduleStatePoll();
  /* Presence: skipped when an event-driven report already went out recently. */
  setInterval(presenceTick,LIVE_PRESENCE_MS);
  /* Analytics heartbeat (재생률 통계). Not the source of online truth. */
  setInterval(heartbeat,ANALYTICS_HEARTBEAT_MS);
  setInterval(playbackWatchdog,3000);
  setInterval(()=>{void checkForPlayerUpdate();if(updatePendingVersion)updateAtSafePoint();},60000);
})();

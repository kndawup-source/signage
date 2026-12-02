(async function () {
  'use strict';
  // TV 업데이트 상태 (common.js 버전과 무관하게 동작하도록 이 파일 안에 둔다)
  // 'pending'은 TV가 현재 영상이 끝나면 알아서 적용하는 정상 대기라 문제로 세지 않는다.
  function playerUpdateState(st){
    const err=String(st?.update_error||'');
    if(err.startsWith('version_mismatch'))return {key:'mismatch',issue:true,label:'배포 버전 불일치',detail:'새로고침해도 이전 버전이 실행됨 · 배포 파일 확인 필요'};
    if(err)return {key:'error',issue:true,label:'업데이트 확인 실패',detail:'버전 확인이 계속 실패함 · 네트워크 확인'};
    if(st?.update_pending_version)return {key:'pending',issue:false,label:'업데이트 대기',detail:`v${st.update_pending_version} · 현재 영상이 끝나면 자동 적용`};
    return null;
  }

  const { db, qs, esc, toast } = Signage;
  await Signage.requireAuth('admin');
  qs('#signOut')?.addEventListener('click', Signage.signOut);

  const monitor=Signage.createLiveMonitor({onUpdate:()=>load().catch(()=>{})});
  let state={sites:[],rooms:[],groups:[]};
  let selectedSiteId=null;
  let searchTerm='';
  let billing=null,billingLoading=false,toggling=false;
  const categories=['live','standby','unpaired','issue','manual'];
  const categoryLabels={live:'정상 송출',standby:'대기 중',unpaired:'미연결',issue:'확인 필요',manual:'직접 관리'};

  const siteSlug=(s)=>String(s?.code||s?.slug||s?.id||'').trim();
  const sitePath=(s)=>`/hospital.html?site=${encodeURIComponent(siteSlug(s))}`;
  let siteSettingsById=new Map();
  const isManual=(r)=>String(r?.display_control_mode||'remote')==='manual';
  const isRemoteDisplay=(r)=>!isManual(r);
  const healthOf=(r)=>isManual(r)?(r.manual_check_status==='checked'?'manual-ok':'manual-issue'):Signage.roomHealth(r,monitor.serverNow());
  const isOffline=(r)=>isRemoteDisplay(r)&&healthOf(r)==='offline';
  // 병원 관리자 화면과 같은 공통 판정(Signage.tvStatus). 직접 관리·대기 중·미연결 TV는 장애로 세지 않는다.
  const tvStatusOf=(r)=>Signage.tvStatus(r,{now:monitor.serverNow(),settings:siteSettingsById.get(r.site_id)||(state.sites.find(s=>s.id===r.site_id)?.active===false?{weekday_enabled:false,saturday_enabled:false,sunday_enabled:false}:null)});
  const roomIssueReason=(r)=>{
    const t=tvStatusOf(r);
    if(t.cat!=='issue')return '';
    const h=healthOf(r),st=r.player_status||{};
    if(h==='offline')return '연결 안 됨';
    const upd=playerUpdateState(st);
    if(upd?.issue)return upd.label;
    if(st.offline_cache_error)return '캐시 오류';
    if(Number(st.failed_video_count||0)>0)return `재생 실패 ${Number(st.failed_video_count||0)}건`;
    if(st.error)return String(st.error).slice(0,50);
    return '';
  };
  const roomHasIssue=(r)=>tvStatusOf(r).cat==='issue';
  function roomDiagnosticSummary(r){
    const st=r.player_status||{};
    const pending=Number(st.pending_total||0),done=Number(st.pending_count||0);
    const failures=(Array.isArray(st.failed_videos)?st.failed_videos:[]).slice(0,5)
      .map(x=>`${String(x.title||x.id||'영상').slice(0,60)} (${String(x.code||'오류').slice(0,40)})`);
    const preparing=st.pending_hash&&st.pending_hash!==st.active_hash?
      `새 목록 준비 ${done}/${pending}`:'새 목록 대기 없음';
    return [preparing,st.offline_cache_error||'',...failures].filter(Boolean).join(' · ');
  }
  const isOnline=(r)=>isRemoteDisplay(r)&&Boolean(r.last_seen_at)&&!isOffline(r);

  function loadRisk(onlineRemote){
    const n=Number(onlineRemote||0);
    if(n>=80)return {label:'주의',cls:'risk-alert',note:'원격 디스플레이가 매우 많음'};
    if(n>=40)return {label:'높음',cls:'risk-high',note:'송출 부하가 높은 편'};
    if(n>=15)return {label:'보통',cls:'risk-normal',note:'일반적인 송출 규모'};
    return {label:'낮음',cls:'risk-low',note:'현재 송출 부하가 낮음'};
  }
  function siteRooms(siteId){return state.rooms.filter(r=>r.site_id===siteId);}
  function siteGroups(siteId){return state.groups.filter(g=>g.site_id===siteId);}
  async function fetchAllRows(table,columns){
    const pageSize=1000,rows=[];
    for(let from=0;;from+=pageSize){
      const {data,error}=await db.from(table).select(columns).order('id').range(from,from+pageSize-1);
      if(error)throw error;rows.push(...(data||[]));
      if(!data||data.length<pageSize)break;
    }
    return rows;
  }
  function siteStats(site){
    const rooms=siteRooms(site.id);
    const issues=rooms.filter(roomHasIssue);
    const online=rooms.filter(isOnline).length;
    const offline=rooms.filter(isOffline).length;
    const manual=rooms.filter(isManual).length;
    const risk=loadRisk(online);
    return {total:rooms.length,issues:issues.length,issueRooms:issues,online,offline,manual,risk};
  }
  function floorRows(site){
    const groups=siteGroups(site.id), byId=new Map(groups.map(g=>[g.id,g])), floors=new Map();
    const number=g=>g?.floor_number!=null&&String(g.floor_number).trim()!==''&&Number.isInteger(Number(g.floor_number))&&Number(g.floor_number)!==0?Number(g.floor_number):null;
    function ensure(g){const floor=number(g),key=floor===null?'unassigned':String(floor);if(!floors.has(key))floors.set(key,{floor,name:floor===null?'층 미지정':String(g?.name||''),rooms:[],issues:0,total:0});return floors.get(key);}
    for(const g of groups)if(g.kind==='floor'&&number(g)!==null)ensure(g);
    for(const r of siteRooms(site.id)){const g=byId.get(r.group_id),row=ensure(g);row.rooms.push(r);row.total++;if(roomHasIssue(r))row.issues++;}
    return [...floors.values()].sort((a,b)=>a.floor===null?1:b.floor===null?-1:b.floor-a.floor);
  }
  function floorDots(rooms){return rooms.map(r=>{const t=tvStatusOf(r);return `<span class="sa-tv-dot sa-${esc(t.cat)}" title="${esc((r.name||'TV')+' · '+t.catLabel+' · '+t.label)}" aria-label="${esc((r.name||'TV')+' · '+t.catLabel)}"></span>`;}).join('');}
  function legend(){return `<div class="sa-legend">${categories.map(c=>`<span><i class="sa-tv-dot sa-${c}"></i>${categoryLabels[c]}</span>`).join('')}</div>`;}
  function money(n,c){return new Intl.NumberFormat('ko-KR',{style:'currency',currency:c,minimumFractionDigits:2,maximumFractionDigits:4}).format(n);}
  function billingPanel(){
    const b=billing, label=billingLoading?'조회 중…':!b?'비용 조회':b.status==='not_configured'?'연동 필요':b.status==='ok'?b.amounts.map(x=>money(x.total,x.currency)).join(' / '):b.status==='no_data'?'집계 데이터 없음':'조회 실패';
    return `<section class="sa-cost"><div class="sa-cost-head"><div><h2>운영 비용</h2><p>Vercel · Clinic Signage 프로젝트 직접 과금</p></div><div class="sa-cost-value"><b>${esc(label)}</b><button type="button" class="btn quiet" id="billingRefresh" ${billingLoading?'disabled':''}>${billingLoading?'조회 중':'비용 확인'}</button></div></div>${b?.status==='ok'?`<div class="sa-cost-meta">조회 기간 ${esc(b.from.slice(0,10))} ~ ${esc(b.to.slice(0,10))} (UTC, 종료일 제외) · 마지막 조회 ${esc(new Date(b.checkedAt).toLocaleString('ko-KR'))}<br>과금 기록 범위 ${esc(b.coverageStart||'—')} ~ ${esc(b.coverageEnd||'—')}<br>팀 공통 요금·다른 프로젝트·세금 등 미포함. 최종 청구액 아님.</div><details class="superadmin-maintenance"><summary>Vercel 항목별 비용</summary><div class="sa-billing-lines">${b.amounts.map(c=>c.services.map(v=>`<div><span>${esc(v.name)}</span><b>${esc(money(v.amount,c.currency))}</b></div>`).join('')).join('')}</div></details>`:b?.status==='unavailable'?'<p class="sa-cost-meta">과금 정보를 가져오지 못했습니다. 권한 또는 연결 상태를 확인하세요.</p>':b?.status==='no_data'?'<p class="sa-cost-meta">해당 기간에 프로젝트 식별자가 있는 과금 기록이 없습니다. 0원으로 확정하지 않습니다.</p>':'<p class="sa-cost-meta">실제 과금 API를 연결하면 조회됩니다. 미연동 항목은 0원으로 계산하지 않습니다.</p>'}<div class="sa-cost-providers"><span>Supabase <small>미연동</small></span><span>Cloudflare R2 <small>미연동</small></span><span>GitHub <small>미연동</small></span></div><p class="sa-cost-meta">전체 운영 비용은 모든 서비스가 연동되기 전까지 산출하지 않습니다.</p></section>`;
  }
  async function refreshBilling(){if(billingLoading)return;billingLoading=true;updateBilling();try{const res=await fetch('/api/operating-cost',{headers:{'x-signage-session':Signage.getPinSession?.()?.token||''},cache:'no-store'});const data=await res.json();billing=res.ok?data:{status:'unavailable'};}catch{billing={status:'unavailable'};}finally{billingLoading=false;updateBilling();}}
  function updateBilling(){const el=qs('#saBilling');if(el){el.innerHTML=billingPanel();qs('#billingRefresh')?.addEventListener('click',refreshBilling);}}
  function issueHeadline(stats){
    if(!stats.issues)return '현재 확인할 문제가 없습니다.';
    const first=stats.issueRooms[0],reason=first?roomIssueReason(first):'';
    if(stats.issues===1)return `${first?.name||'디스플레이'} · ${reason||'확인 필요'}`;
    return `${first?.name||'디스플레이'} · ${reason||'확인 필요'} 외 ${stats.issues-1}건`;
  }

  async function load(){
    const [sitesRes,rooms,groups,liveRes,settingsRes]=await Promise.all([
      db.from('sites').select('*').order('created_at'),
      fetchAllRows('rooms','id,site_id,group_id,name,paused,display_control_mode,manual_check_status,last_seen_at,player_status,operating_override,operating_weekday_enabled,operating_weekday_start,operating_weekday_end,operating_saturday_enabled,operating_saturday_start,operating_saturday_end,operating_sunday_enabled,operating_sunday_start,operating_sunday_end'),
      fetchAllRows('signage_groups','id,site_id,name,kind,floor_number,sort_order'),
      monitor.loadAll().then(data=>({data,error:null}),error=>({data:null,error})),
      db.from('site_settings').select('site_id,operating_config').then(r=>r,error=>({data:null,error}))
    ]);
    if(sitesRes.error)throw sitesRes.error;
    // 운영시간을 못 읽으면(권한·네트워크) 꺼진 TV를 보수적으로 '확인 필요'로 둔다
    siteSettingsById=new Map((settingsRes?.error?[]:(settingsRes?.data||[])).map(x=>[x.site_id,x.operating_config||{}]));
    const live=new Map((liveRes.data?.rows||[]).map(x=>[x.room_id,x]));
    const mergedRooms=rooms.map(r=>{const x=live.get(r.id);return x?{...r,last_seen_at:x.last_seen_at||r.last_seen_at,player_status:x.player_status||r.player_status}:r;});
    state={sites:(sitesRes.data||[]),rooms:mergedRooms,groups};
    if(selectedSiteId&&!state.sites.some(s=>s.id===selectedSiteId))selectedSiteId=null;
    if(!toggling&&!qs('#addHospitalDialog')?.open&&!document.activeElement?.matches('#adminRoot input,#adminRoot textarea,#adminRoot select'))render();
  }

  function render(){
    const allRows=state.sites.map(site=>({site,stats:siteStats(site)})).sort((a,b)=>Number(a.site.active===false)-Number(b.site.active===false)||b.stats.issues-a.stats.issues||String(a.site.name||'').localeCompare(String(b.site.name||''),'ko'));
    const filtered=allRows.filter(({site})=>!searchTerm||`${site.name||''} ${siteSlug(site)}`.toLowerCase().includes(searchTerm));
    const activeRows=allRows.filter(x=>x.site.active!==false),totalDisplays=activeRows.reduce((n,x)=>n+x.stats.total,0),issues=activeRows.reduce((n,x)=>n+x.stats.issues,0),online=activeRows.reduce((n,x)=>n+x.stats.online,0);
    const overallRisk=loadRisk(online);

    const previous=qs('.superadmin-inline-summary');
    const sameSelection=previous?.dataset.siteId===selectedSiteId;
    const openDetails=sameSelection?[...previous.querySelectorAll('details')].map(d=>d.open):[];
    const costOpen=Boolean(qs('#saBilling details')?.open);
    qs('#adminRoot').innerHTML=`
      <section class="superadmin-home">
        <div class="hospital-overview-head"><div><span class="eyebrow">SUPER ADMIN</span><h1>전체 현황</h1><p>병원별 TV 상태와 운영 비용을 확인합니다.</p></div><div class="superadmin-head-actions"><button type="button" class="btn quiet" id="retryVideoCleanup">영상 파일 정리</button><button type="button" class="btn quiet" id="changeAdminPin">PIN 변경</button><button type="button" class="btn primary" id="openAddHospital">병원 추가</button></div></div>
        <div class="hospital-overview-summary superadmin-summary"><span><b>${activeRows.length}</b><small>활성 병원</small></span><span><b>${totalDisplays}</b><small>TV</small></span><span class="${issues?'has-issue':''}"><b>${issues}</b><small>확인 필요</small></span><span class="${overallRisk.cls}"><b>${overallRisk.label}</b><small>송출 부하 · 연결 ${online}대 기준</small></span></div>
        <div id="saBilling">${billingPanel()}</div>
        <div class="superadmin-hospital-section">
          <div class="superadmin-list-head"><h2>병원 현황</h2><div class="superadmin-search"><input id="hospitalSearch" type="search" aria-label="병원명 검색" placeholder="병원명 검색" value="${esc(searchTerm)}"></div></div>
          <div class="hospital-overview-list">${filtered.map(({site,stats})=>`<div class="hospital-overview-item ${site.active===false?'is-inactive':stats.issues?'has-issue':''} ${selectedSiteId===site.id?'is-selected':''}"><button type="button" class="hospital-overview-row" data-site-summary="${site.id}" aria-expanded="${selectedSiteId===site.id?'true':'false'}"><span class="hospital-overview-identity"><b>${esc(site.name||'병원')}</b><small>${site.active===false?'비활성':!stats.total?'등록된 TV 없음':stats.issues?'점검 대상 있음':'확인 필요 없음'}</small></span><span class="hospital-overview-stat"><b>${stats.total}</b><small>TV</small></span><span class="hospital-overview-stat ${stats.issues?'has-issue':''}"><b>${site.active===false?'—':stats.issues}</b><small>확인 필요</small></span><span title="최근 연결 TV ${stats.online}대 기준 · 실제 과금 아님" class="hospital-overview-risk ${site.active===false?'risk-inactive':stats.risk.cls}">${site.active===false?'중지':!stats.total?'—':stats.risk.label}</span><span class="hospital-overview-arrow sa-chevron" aria-hidden="true"></span></button>${selectedSiteId===site.id?`<div class="superadmin-inline-summary ${sameSelection?'sa-stable':''}" data-site-id="${esc(site.id)}">${renderSiteSummary(site)}</div>`:''}</div>`).join('')||'<div class="empty-state">조건에 맞는 병원이 없습니다.</div>'}</div>
        </div>
      </section>
      <dialog id="addHospitalDialog" class="simple-dialog"><form method="dialog" class="simple-dialog-card"><div class="simple-dialog-head"><div><span class="eyebrow">NEW HOSPITAL</span><h2>병원 추가</h2></div><button class="text-btn dark" value="cancel">닫기</button></div><label class="field"><span>병원명</span><input id="newHospitalName" maxlength="60" placeholder="예: 강남 본원"></label><label class="field"><span>고유 주소</span><div class="slug-input"><i>/</i><input id="newHospitalSlug" maxlength="32" autocomplete="off" spellcheck="false" placeholder="gangnam"></div></label><label class="field"><span>건물명 (선택)</span><input id="newHospitalBuilding" maxlength="60" placeholder="본원"></label><label class="field"><span>초기 층 수</span><input id="newHospitalFloors" type="number" min="0" max="30" step="1" value="1"><small>1층부터 연속으로 만듭니다. 나중에 변경할 수 있습니다.</small></label><label class="field"><span>병원 관리자 PIN</span><input id="newHospitalPin" type="password" inputmode="numeric" maxlength="6" placeholder="4~6자리"></label><div class="inline top-gap"><button type="button" class="btn primary" id="createHospital">추가</button></div></form></dialog>`;

    if(sameSelection)qs('.superadmin-inline-summary')?.querySelectorAll('details').forEach((d,i)=>{d.open=Boolean(openDetails[i]);});
    if(costOpen&&qs('#saBilling details'))qs('#saBilling details').open=true;
    qs('#billingRefresh')?.addEventListener('click',refreshBilling);
    qs('#openAddHospital')?.addEventListener('click',()=>qs('#addHospitalDialog')?.showModal());qs('#changeAdminPin')?.addEventListener('click',changeAdminPin);
    qs('#createHospital')?.addEventListener('click',createHospital);
    qs('#retryVideoCleanup')?.addEventListener('click',retryVideoCleanup);
    qs('#hospitalSearch')?.addEventListener('input',e=>{searchTerm=String(e.target.value||'').trim().toLowerCase();render();requestAnimationFrame(()=>{const el=qs('#hospitalSearch');if(el){el.focus();try{el.setSelectionRange(el.value.length,el.value.length);}catch{}}});});
    document.querySelectorAll('[data-site-summary]').forEach(el=>el.addEventListener('click',async()=>{const id=el.dataset.siteSummary||null;if(!id||toggling)return;toggling=true;const old=qs('.superadmin-inline-summary');const next=selectedSiteId===id?null:id;if(old&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches){old.getAnimations().forEach(a=>a.cancel());const a=old.animate([{height:old.offsetHeight+'px',opacity:1},{height:'0px',opacity:0}],{duration:180,easing:'ease-in-out'});old.style.overflow='hidden';try{await a.finished;}catch{}}selectedSiteId=next;toggling=false;render();document.querySelectorAll('[data-site-summary]').forEach(b=>{if(b.dataset.siteSummary===id)b.focus({preventScroll:true});});}));
    qs('[data-save-site-pin]')?.addEventListener('click',saveSelectedSitePin);
    qs('[data-export-site]')?.addEventListener('click',exportSelectedSite);
    qs('[data-import-site]')?.addEventListener('change',importSelectedSite);
    qs('[data-prune-logs]')?.addEventListener('click',pruneLogs);
    qs('[data-toggle-site]')?.addEventListener('click',toggleSelectedSite);
    qs('[data-delete-site]')?.addEventListener('click',deleteSelectedSite);
  }

  function renderSiteSummary(site){
    const stats=siteStats(site),isActive=site.active!==false,floors=floorRows(site);
    const floorHtml=floors.map(f=>`<div class="superadmin-floor-row sa-floor ${f.issues?'has-issue':''}"><b>${f.floor===null?'층 미지정':f.floor<0?'B'+Math.abs(f.floor):f.floor+'F'}</b><div class="sa-floor-dots">${floorDots(f.rooms)||'<small>등록된 TV 없음</small>'}</div><small>${f.total}대</small><span>${f.issues?`확인 필요 ${f.issues}대`:f.total?'확인 필요 없음':'—'}</span></div>`).join('');
    return `<aside class="superadmin-site-summary">
      <div class="superadmin-site-metrics"><div><small>최근 연결</small><b>${isActive?stats.online:'—'}대</b></div><div><small>정상 송출</small><b>${isActive?siteRooms(site.id).filter(r=>tvStatusOf(r).cat==='live').length:'—'}대</b></div><div class="${stats.issues?'has-issue':''}"><small>확인 필요</small><b>${isActive?stats.issues:'—'}대</b></div></div>
      ${stats.issues&&isActive?`<div class="superadmin-attention has-issue"><b>${esc(issueHeadline(stats))}</b></div>`:''}
      <div class="superadmin-floor-summary"><div class="superadmin-subhead"><b>층별 TV 현황</b><small>전체 등록 층 · TV ${stats.total}대</small></div>${legend()}${floorHtml||'<p class="muted">등록된 층 또는 TV가 없습니다.</p>'}</div>
      <details class="superadmin-maintenance"><summary><b>TV 진단 상세</b></summary><div class="superadmin-maintenance-body">${siteRooms(site.id).map(r=>`<p><b>${esc(r.name||'TV')}</b> · ${esc(roomDiagnosticSummary(r))}</p>`).join('')||'TV 없음'}</div></details>
      <div class="superadmin-site-actions">${isActive?`<a class="btn primary superadmin-open-hospital" href="${esc(sitePath(site))}">병원 관리자 페이지 열기</a>`:''}<button type="button" class="btn quiet" data-toggle-site="${site.id}" data-next-active="${isActive?'false':'true'}">${isActive?'병원 비활성화':'병원 활성화'}</button></div>
      <details class="superadmin-maintenance"><summary><span><b>관리 도구</b><small>PIN, 백업, 삭제</small></span></summary><div class="superadmin-maintenance-body"><label class="field"><span>병원 관리자 PIN</span><div class="inline"><input id="selectedHospitalPin" type="password" inputmode="numeric" maxlength="6" placeholder="4~6자리" ${isActive?'':'disabled'}><button type="button" class="btn" data-save-site-pin="${site.id}" ${isActive?'':'disabled'}>PIN 변경</button></div></label><div class="inline"><button type="button" class="btn" data-export-site="${site.id}">설정 백업</button><label class="btn"><input type="file" accept="application/json" data-import-site="${site.id}" hidden>설정 복원</label><button type="button" class="btn" data-prune-logs>오래된 로그 정리</button></div>${!isActive?`<div class="danger-zone"><div><b>병원 삭제</b><small>비활성 병원만 삭제할 수 있습니다. 병원 소속 층·디스플레이·플레이리스트·환자 세션이 함께 삭제됩니다.</small></div><button type="button" class="btn danger" data-delete-site="${site.id}">병원 삭제</button></div>`:''}</div></details>
    </aside>`;
  }

  async function toggleSelectedSite(){
    const el=qs('[data-toggle-site]'),siteId=el?.dataset.toggleSite,next=el?.dataset.nextActive==='true',site=state.sites.find(x=>x.id===siteId);
    if(!siteId||!site)return;
    const msg=next?`${site.name}을(를) 다시 활성화할까요?`:`${site.name}을(를) 비활성화할까요?\n\n병원 관리자 로그인과 환자 화면 송출이 즉시 중지됩니다.`;
    if(!confirm(msg))return;
    const {error}=await db.rpc('admin_set_site_active',{p_site:siteId,p_active:next});
    if(error)return toast(error.message||'병원 상태를 변경하지 못했습니다.','error');
    toast(next?'병원을 활성화했습니다.':'병원을 비활성화했습니다.');await load();
  }
  async function deleteSelectedSite(){
    const el=qs('[data-delete-site]'),siteId=el?.dataset.deleteSite,site=state.sites.find(x=>x.id===siteId);
    if(!siteId||!site)return;
    if(site.active!==false)return toast('병원을 먼저 비활성화하세요.','error');
    const typed=prompt(`병원을 영구 삭제합니다.\n삭제하면 복구할 수 없습니다.\n\n확인을 위해 병원명을 입력하세요.\n${site.name}`);
    if(typed===null)return;if(typed.trim()!==String(site.name||'').trim())return toast('병원명이 일치하지 않아 삭제하지 않았습니다.','error');
    if(!confirm('정말 삭제할까요? 병원 소속 데이터가 함께 삭제됩니다.'))return;
    const token=Signage.getPinSession?.()?.token||'';
    const response=await fetch('/api/site-delete',{method:'POST',headers:{'Content-Type':'application/json','x-signage-session':token},body:JSON.stringify({siteId,confirmName:typed.trim()})});
    const result=await response.json().catch(()=>({}));
    if(!response.ok)return toast(result.error||'병원을 삭제하지 못했습니다.','error');
    selectedSiteId=null;if(Array.isArray(result.r2_cleanup_failed)&&result.r2_cleanup_failed.length)toast(`병원은 삭제됐지만 R2 파일 ${result.r2_cleanup_failed.length}개 정리가 남았습니다.`,'error');else if(result.video_cleanup_deferred)toast('병원 삭제 완료. 남은 영상 파일은 영상 파일 정리에서 재시도하세요.');else if(result.retained_video_assets>0)toast(`병원 삭제 완료. 공용 또는 소유권 확인이 필요한 영상 ${result.retained_video_assets}개는 보존했습니다.`);else toast('병원과 병원 전용 파일을 삭제했습니다.');await load();
  }


  async function changeAdminPin(){const pin=prompt('새 슈퍼어드민 PIN 6자리를 입력하세요.');if(pin===null)return;const clean=String(pin).replace(/\D/g,'');if(clean.length!==6)return toast('슈퍼어드민 PIN은 숫자 6자리여야 합니다.','error');const again=prompt('확인을 위해 새 PIN을 다시 입력하세요.');if(again===null||String(again).replace(/\D/g,'')!==clean)return toast('PIN이 일치하지 않습니다.','error');const {error}=await db.rpc('admin_change_pin',{p_role:'admin',p_pin:clean});if(error)return toast(error.message||'PIN 변경에 실패했습니다.','error');toast('슈퍼어드민 PIN을 변경했습니다. 다시 로그인할 때 새 PIN을 사용하세요.');}
  async function saveSelectedSitePin(){const siteId=qs('[data-save-site-pin]')?.dataset.saveSitePin,pin=(qs('#selectedHospitalPin')?.value||'').replace(/\D/g,'');if(!siteId||pin.length<4||pin.length>6)return toast('PIN은 4~6자리 숫자로 입력하세요.','error');const {error}=await db.rpc('admin_set_site_staff_pin',{p_site:siteId,p_pin:pin});if(error)return toast(error.message,'error');qs('#selectedHospitalPin').value='';toast('병원 관리자 PIN을 변경했습니다.');}
  async function exportSelectedSite(){const siteId=qs('[data-export-site]')?.dataset.exportSite;if(!siteId)return;const {data,error}=await db.rpc('admin_export_site_config',{p_site:siteId});if(error)return toast(error.message,'error');const site=state.sites.find(x=>x.id===siteId),blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`signage-${siteSlug(site)||siteId}-backup.json`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
  async function importSelectedSite(e){const file=e.target.files?.[0],siteId=e.target.dataset.importSite;e.target.value='';if(!file||!siteId)return;if(!confirm('이 병원의 설정을 백업 파일 기준으로 복원할까요?'))return;try{const config=JSON.parse(await file.text());if(String(config?.site?.id||'')!==String(siteId))throw new Error('선택한 병원과 백업 파일의 병원이 다릅니다.');const {error}=await db.rpc('admin_import_site_config',{p_config:config});if(error)throw error;toast('병원 설정을 복원했습니다.');await load();}catch(err){toast(err.message||'복원 파일을 확인하세요.','error');}}
  let cleanupRunning=false;
  async function retryVideoCleanup(){
    if(cleanupRunning)return;
    if(!confirm('모든 병원의 대기 중인 영상 파일 삭제를 최대 20건 재시도합니다. 계속할까요?'))return;
    cleanupRunning=true;
    try{
      const token=Signage.getPinSession?.()?.token||'';
      const response=await fetch('/api/video-delete',{method:'POST',headers:{'Content-Type':'application/json','x-signage-session':token},body:JSON.stringify({action:'retry'})});
      const result=await response.json();if(!response.ok)throw Error(result.error||'영상 파일 정리 실패');
      const rows=Array.isArray(result.results)?result.results:[],failed=rows.filter(r=>r.cleanup_pending).length;
      toast(rows.length?`정리 ${rows.length-failed}건 · 재시도 필요 ${failed}건${rows.length>=20?' · 추가 작업이 있을 수 있습니다.':''}`:'대기 중인 영상 파일이 없습니다.',failed?'error':'info');
    }catch(e){toast(e.message||'영상 파일 정리 실패','error');}finally{cleanupRunning=false;}
  }
  async function pruneLogs(){if(!confirm('30일이 지난 플레이어 이벤트를 정리할까요?'))return;const {data,error}=await db.rpc('admin_prune_player_events',{p_days:30});if(error)return toast(error.message,'error');toast(`오래된 로그 ${Number(data||0)}건을 정리했습니다.`);}
  async function createHospital(){
    const name=(qs('#newHospitalName')?.value||'').trim(),code=(qs('#newHospitalSlug')?.value||'').trim().toLowerCase(),pin=(qs('#newHospitalPin')?.value||'').trim();
    const building=(qs('#newHospitalBuilding')?.value||'').trim()||'본원',floorText=qs('#newHospitalFloors')?.value??'',floors=Number(floorText);
    if(!name||!code)return toast('병원명과 고유 주소를 입력하세요.','error');
    if(!/^[0-9]{4,6}$/.test(pin))return toast('병원 관리자 PIN은 4~6자리 숫자로 입력하세요.','error');
    if(floorText===''||!Number.isInteger(floors)||floors<0||floors>30)return toast('초기 층 수는 0~30 사이의 정수여야 합니다.','error');
    const button=qs('#createHospital');if(button?.disabled)return;if(button)button.disabled=true;
    try{
      const {data,error}=await db.rpc('admin_onboard_site',{p_name:name,p_code:code,p_pin:pin,p_building:building,p_floors:floors});
      if(error){if(Signage.isMissingFunction?.(error))throw new Error('신규 병원 개설 기능을 사용하려면 supabase/v2.36.0-site-catalog.sql을 먼저 실행하세요.');throw error;}
      if(data?.ok===false)throw new Error(data.message||'병원을 추가하지 못했습니다.');
      if(data?.existing)throw new Error('이미 사용 중인 고유 주소입니다. 다른 주소를 입력하세요.');
      const siteId=data?.site?.id;if(!siteId)throw new Error('병원 식별자를 확인하지 못했습니다. 목록을 새로고침하세요.');
      qs('#addHospitalDialog')?.close();selectedSiteId=siteId;toast('병원, 관리자 PIN, 초기 층을 등록했습니다. 병원 관리자 페이지에서 TV를 추가하세요.');await load();
    }catch(err){toast(err.message||'병원을 추가하지 못했습니다.','error');}
    finally{if(button)button.disabled=false;}
  }
  await load().catch(e=>{console.error(e);qs('#adminRoot').innerHTML='<div class="loading error">병원 현황을 불러오지 못했습니다.</div>';});
})();

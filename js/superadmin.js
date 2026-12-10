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
  let state={sites:[],rooms:[],groups:[],spaces:[]};
  let selectedSiteId=null;
  let searchTerm='',regionFilter=null,regionsExpanded=false;
  let toggling=false, refreshPending=false;
  const categories=['live','standby','unpaired','issue','manual'];
  const categoryLabels={live:'정상 송출',standby:'대기 중',unpaired:'미연결',issue:'확인 필요',manual:'직접 관리'};

  const siteSlug=(s)=>String(s?.code||s?.slug||s?.id||'').trim();
  const sitePath=(s)=>`/hospital.html?site=${encodeURIComponent(siteSlug(s))}`;
  let siteSettingsById=new Map();
  let contracts=new Map(), contractError=true, contractSaving=false;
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
    if(st.offline_cache_error)return '캐시 오류';
    if(Number(st.failed_video_count||0)>0)return `재생 실패 ${Number(st.failed_video_count||0)}건`;
    if(st.error)return '재생 오류';
    return t.label||'상태 확인 필요';
  };
  const roomHasIssue=(r)=>tvStatusOf(r).cat==='issue';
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
  async function fetchAllRows(table,columns,orderBy='id'){
    const pageSize=1000,rows=[];
    for(let from=0;;from+=pageSize){
      const {data,error}=await db.from(table).select(columns).order(orderBy).range(from,from+pageSize-1);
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
    const risk=loadRisk(online),updates=rooms.filter(r=>!isManual(r)&&playerUpdateState(r.player_status)?.issue).length;
    return {updates,total:rooms.length,issues:issues.length,issueRooms:issues,online,offline,manual,risk};
  }
  function floorRows(site){
    const groups=siteGroups(site.id), byId=new Map(groups.map(g=>[g.id,g])), spaces=new Map(state.spaces.filter(s=>s.site_id===site.id).map(s=>[s.id,s])),floors=new Map();
    function ensure(floor,name=''){const key=floor===null?'unassigned':String(floor);if(!floors.has(key))floors.set(key,{floor,name:floor===null?'층 미지정':name,rooms:[],issues:0,total:0});return floors.get(key);}
    for(const g of groups)if(g.kind==='floor'&&SignageFloor.groupFloor(g)!==null)ensure(SignageFloor.groupFloor(g),g.name);
    for(const r of siteRooms(site.id)){const row=ensure(SignageFloor.resolve(r,byId,spaces));row.rooms.push(r);row.total++;if(roomHasIssue(r))row.issues++;}
    return [...floors.values()].sort((a,b)=>a.floor===null?1:b.floor===null?-1:b.floor-a.floor);
  }
  function floorDots(rooms){return rooms.map(r=>{const t=tvStatusOf(r);return `<span class="sa-tv-dot sa-${esc(t.cat)}" title="${esc((r.name||'TV')+' · '+t.catLabel+' · '+t.label)}" aria-label="${esc((r.name||'TV')+' · '+t.catLabel)}"></span>`;}).join('');}
  function legend(){return `<div class="sa-legend">${categories.map(c=>`<span><i class="sa-tv-dot sa-${c}"></i>${categoryLabels[c]}</span>`).join('')}</div>`;}
  function issueHeadline(stats){
    if(!stats.issues)return '현재 확인할 문제가 없습니다.';
    const first=stats.issueRooms[0],reason=first?roomIssueReason(first):'';
    if(stats.issues===1)return `${first?.name||'디스플레이'} · ${reason||'확인 필요'}`;
    return `${first?.name||'디스플레이'} · ${reason||'확인 필요'} 외 ${stats.issues-1}건`;
  }

  async function load(){
    const [sitesRes,rooms,groups,spaces,liveRes,settingsRes,contractRes]=await Promise.all([
      db.from('sites').select('*').order('created_at'),
      fetchAllRows('rooms','id,site_id,group_id,floor_space_id,name,paused,display_control_mode,manual_check_status,last_seen_at,player_status,operating_override,operating_weekday_enabled,operating_weekday_start,operating_weekday_end,operating_saturday_enabled,operating_saturday_start,operating_saturday_end,operating_sunday_enabled,operating_sunday_start,operating_sunday_end'),
      fetchAllRows('signage_groups','id,site_id,name,kind,floor_number,sort_order'),
      fetchAllRows('floor_spaces','id,site_id,group_id'),
      monitor.loadAll().then(data=>({data,error:null}),error=>({data:null,error})),
      db.from('site_settings').select('site_id,operating_config').then(r=>r,error=>({data:null,error})),
      fetchAllRows('site_contracts','*','site_id').then(data=>({data,error:null}),error=>({data:null,error}))
    ]);
    if(sitesRes.error)throw sitesRes.error;
    contractError=!!contractRes.error; if(!contractError)contracts=new Map(contractRes.data.map(c=>[c.site_id,c]));
    // 운영시간을 못 읽으면(권한·네트워크) 꺼진 TV를 보수적으로 '확인 필요'로 둔다
    siteSettingsById=new Map((settingsRes?.error?[]:(settingsRes?.data||[])).map(x=>[x.site_id,x.operating_config||{}]));
    const live=new Map((liveRes.data?.rows||[]).map(x=>[x.room_id,x]));
    const mergedRooms=rooms.map(r=>{const x=live.get(r.id);return x?{...r,last_seen_at:x.last_seen_at||r.last_seen_at,player_status:x.player_status||r.player_status}:r;});
    state={sites:(sitesRes.data||[]),rooms:mergedRooms,groups,spaces};
    if(selectedSiteId&&!state.sites.some(s=>s.id===selectedSiteId))selectedSiteId=null;
    if(toggling){refreshPending=true;return;}
    if(!qs('#contractDialog')?.open&&!qs('#addHospitalDialog')?.open&&!document.activeElement?.matches('#adminRoot input,#adminRoot textarea,#adminRoot select'))render();
  }

  function registrationDate(site){
    const d=new Date(site.created_at||'');
    return Number.isFinite(d.getTime())?new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(d).replace(/\s/g,'').replace(/\.$/,''):'미등록';
  }
  function statusBreakdown(rooms){
    const counts=Object.fromEntries(categories.map(c=>[c,0]));
    for(const r of rooms){const c=tvStatusOf(r).cat;if(Object.hasOwn(counts,c))counts[c]++;}
    return counts;
  }
  function statusBar(counts,total){
    if(!total)return '<div class="sa-no-tv">등록된 TV 없음</div>';
    const description=categories.filter(c=>counts[c]>0).map(c=>categoryLabels[c]+' '+counts[c]+'대 ('+(counts[c]/total*100).toFixed(1)+'%)').join(' · ');
    return `<span class="sa-status-bar" role="img" aria-label="${esc(description)}">${categories.filter(c=>counts[c]>0).map(c=>{
      const percent=counts[c]/total*100;
      return `<span class="sa-segment sa-segment-${c}" style="flex:${counts[c]} 0 0%" title="${esc(categoryLabels[c]+' '+counts[c]+'대 · '+percent.toFixed(1)+'%')}"></span>`;
    }).join('')}</span>`;
  }
  function operationSummary(site,stats){
    if(site.active===false)return ['비활성','neutral'];
    if(!stats.total)return ['미설치','neutral'];
    const counts=statusBreakdown(siteRooms(site.id));
    if(counts.issue)return ['확인 필요 '+counts.issue,'issue'];
    if(counts.unpaired)return ['미연결 '+counts.unpaired,'neutral'];
    if(counts.live)return ['정상 송출','live'];
    if(counts.manual===stats.total)return ['직접 관리','manual'];
    return ['대기 중','neutral'];
  }
  function tvComposition(rooms){
    const counts=statusBreakdown(rooms);
    return '<div class="sa-composition"><div class="sa-composition-head"><h3>TV 운영 현황</h3><span>TV '+rooms.length+'대</span></div>'+statusBar(counts,rooms.length)+'<div class="sa-composition-legend">'+categories.filter(c=>counts[c]>0).map(c=>'<span class="sa-composition-'+c+'"><i class="sa-tv-dot sa-'+c+'" aria-hidden="true"></i>'+categoryLabels[c]+' <b>'+counts[c]+'</b></span>').join('')+'</div></div>';
  }
  // 기존 region 컬럼을 "광역지역 시·군·구" 형식으로 사용하여 DB 변경 없이 호환한다.
  const regionAliases={
    서울:['서울특별시','서울시'], 부산:['부산광역시','부산시'], 대구:['대구광역시','대구시'],
    인천:['인천광역시','인천시'], 광주:['광주광역시','광주시'], 대전:['대전광역시','대전시'],
    울산:['울산광역시','울산시'], 세종:['세종특별자치시','세종시'], 경기:['경기도'],
    강원:['강원특별자치도','강원도'], 충북:['충청북도'], 충남:['충청남도'],
    전북:['전북특별자치도','전라북도'], 전남:['전라남도'], 경북:['경상북도'],
    경남:['경상남도'], 제주:['제주특별자치도','제주도']
  };
  function splitRegion(value){
    const raw=String(value||'').trim().replace(/\s+/g,' ');
    for(const [province,aliases] of Object.entries(regionAliases)){
      for(const alias of [...aliases,province]){
        if(raw===alias)return {province,district:''};
        if(raw.startsWith(alias+' '))return {province,district:raw.slice(alias.length+1).trim()};
      }
    }
    return {province:'',district:raw};
  }
  function regionOf(site){return splitRegion(contracts.get(site.id)?.region).province;}
  function regionGroups(rows){
    const groups=new Map();
    for(const {site,stats} of rows){
      const {province:key,district}=splitRegion(contracts.get(site.id)?.region);
      const group=groups.get(key)||{key,label:key||'지역 미등록',count:0,tv:0,districts:new Map()};
      group.count++;group.tv+=stats.total;
      const sub=group.districts.get(district)||{label:district||'세부 지역 미등록',count:0,tv:0};
      sub.count++;sub.tv+=stats.total;group.districts.set(district,sub);groups.set(key,group);
    }
    return [...groups.values()].sort((a,b)=>Number(!a.key)-Number(!b.key)||b.count-a.count||a.label.localeCompare(b.label,'ko'));
  }
  const expandedRegionDetails=new Set();
  function regionOverview(rows){
    if(contractError)return '<section class="sa-region-panel"><h2>지역별 서비스 현황</h2><p>지역 정보를 불러오지 못했습니다.</p></section>';
    const groups=regionGroups(rows),shown=regionsExpanded?groups:groups.slice(0,4);
    const chart=shown.map(g=>{
      const ratio=g.count/rows.length*100;
      const details=[...g.districts.values()].sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'ko')).map(d=>'<div class="sa-region-district"><span>'+esc(d.label)+'</span><b>'+d.count+'</b><b>'+d.tv+'</b></div>').join('');
      return '<details class="sa-region-disclosure" data-region-detail="'+esc(g.key)+'" '+(expandedRegionDetails.has(g.key)?'open':'')+'><summary class="sa-region-row"><span class="sa-region-name">'+esc(g.label)+'</span><b>'+g.count+'</b><b>'+g.tv+'</b><span class="sa-region-ratio"><span class="sa-region-track" aria-hidden="true"><span class="'+(!g.key?'is-unknown':'')+'" style="width:'+ratio+'%"></span></span><small>'+Math.round(ratio)+'%</small></span></summary><div class="sa-region-districts"><div class="sa-region-district-head"><span>시·군·구</span><span>병원</span><span>TV</span></div>'+details+'</div></details>';
    }).join('');
    return '<section class="sa-region-panel"><div class="sa-region-heading"><h2>지역별 서비스 현황</h2><small>등록 지역 '+groups.filter(g=>g.key).length+'</small></div><p>활성 병원 기준 · 지역을 누르면 세부 지역을 확인할 수 있습니다.</p><div class="sa-region-table-head"><span>지역</span><span>병원</span><span>TV</span><span>병원 비율</span></div><div id="saRegionChart" class="sa-region-chart'+(regionsExpanded?' is-expanded':'')+'">'+(chart||'<p>활성 병원 없음</p>')+'</div>'+(groups.length>4?'<button type="button" class="sa-region-more" id="toggleRegions" aria-expanded="'+regionsExpanded+'" aria-controls="saRegionChart">'+(regionsExpanded?'접기':'전체 지역 보기 · '+groups.length)+'</button>':'')+'</section>';
  }
  function regionButtons(rows){
    if(contractError)return '';
    const groups=regionGroups(rows);
    const btn=(key,label,count)=>'<button type="button" class="sa-region-filter" data-region-index="'+key+'" aria-pressed="'+(key===-1?regionFilter===null:regionFilter===groups[key].key)+'">'+esc(label)+' <span>'+count+'</span></button>';
    return '<div class="sa-region-filters" role="group" aria-label="지역 필터">'+btn(-1,'전체',rows.length)+groups.map((g,i)=>btn(i,g.label,g.count)).join('')+'</div>';
  }
  const contractTypes={unregistered:'미등록',monthly:'월간',annual:'연간',free:'무상',trial:'체험'};
  const todayKst=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  function contractStatus(c,today=todayKst()){
    if(!c||c.contract_type==='unregistered'||!c.starts_on||!c.ends_on)return {label:'계약 미등록',key:'neutral'};
    const days=Math.round((Date.parse(c.ends_on)-Date.parse(today))/86400000);
    if(days<0)return {label:'계약 만료',key:'expired',days};
    if(c.starts_on>today)return {label:'시작 예정',key:'neutral',days};
    if(days<=30)return {label:'갱신 예정',key:'renew',days};
    return {label:c.contract_type==='trial'?'체험 이용':c.contract_type==='free'?'무상 이용':'계약 중',key:'active',days};
  }
  function contractTiming(status){
    if(status.key==='expired')return '만료 '+Math.abs(status.days)+'일 경과';
    if(status.key==='renew')return status.days===0?'오늘 만료':'D-'+status.days;
    return '';
  }
  const dateLabel=d=>d?String(d).replaceAll('-','.'):'—';
  function remaining(status){return contractTiming(status)||(status.key==='active'?'D-'+status.days:'');}
  function contractListLabel(site){
    if(contractError)return '<span class="sa-table-contract"><span class="sa-state-badge sa-badge-outline">조회 불가</span></span><span class="sa-table-expiry">—</span>';
    const c=contracts.get(site.id),status=contractStatus(c);
    const label=c&&['monthly','annual','free','trial'].includes(c.contract_type)?contractTypes[c.contract_type]:'미등록';
    const warning=status.label==='시작 예정';
    const badge=label==='미등록'?'sa-badge-outline':'sa-badge-neutral';
    const timing=contractTiming(status);
    return '<span class="sa-table-contract"><span class="sa-state-badge '+badge+'">'+esc(label)+'</span>'+(warning?'<small class="sa-contract-'+status.key+'">'+esc(status.label)+'</small>':'')+'</span><span class="sa-table-expiry">'+(c?.ends_on&&c.contract_type!=='unregistered'?'<span>'+esc(dateLabel(c.ends_on))+'</span>'+(timing?'<small class="sa-contract-'+status.key+'">'+esc(timing)+'</small>':''):'—')+'</span>';
  }
  function hospitalRow(site,stats){
    const inactive=site.active===false,selected=selectedSiteId===site.id;
    const [label,key]=operationSummary(site,stats);
    return '<div class="hospital-overview-item '+(inactive?'is-inactive ':'')+(selected?'is-selected':'')+'"><button type="button" class="hospital-overview-row sa-table-row" data-site-summary="'+esc(site.id)+'" aria-expanded="'+selected+'"><span class="hospital-overview-identity"><b>'+esc(site.name||'병원')+'</b></span><span class="sa-table-operation"><span class="sa-state-badge sa-operation-label sa-op-'+key+'">'+esc(label)+'</span></span><span class="sa-table-number"><small>TV</small><b>'+stats.total+'</b></span>'+contractListLabel(site)+'<span class="hospital-overview-arrow sa-chevron" aria-hidden="true"></span></button>'+(selected?'<div class="superadmin-inline-summary" data-site-id="'+esc(site.id)+'">'+renderSiteSummary(site)+'</div>':'')+'</div>';
  }
  const money=n=>n==null?'미등록':Number(n).toLocaleString('ko-KR')+'원';
  function contractOverview(){
    if(contractError)return '<section class="sa-contract-overview"><h2>계약 현황</h2><p>계약 정보를 불러오지 못했습니다. 연결 상태를 확인하세요.</p></section>';
    const rows=state.sites.map(site=>({site,c:contracts.get(site.id)})),today=todayKst();
    const current=rows.filter(({c})=>c&&c.contract_type!=='unregistered'&&c.starts_on<=today&&c.ends_on>=today);
    const paid=current.filter(({c})=>['monthly','annual'].includes(c.contract_type));
    const free=current.filter(({c})=>c.contract_type==='free'),trial=current.filter(({c})=>c.contract_type==='trial');
    const renew=rows.filter(({c})=>contractStatus(c,today).key==='renew'),expired=rows.filter(({c})=>contractStatus(c,today).key==='expired');
    const unregistered=rows.filter(({c})=>!c||c.contract_type==='unregistered'),future=rows.filter(({c})=>c&&c.contract_type!=='unregistered'&&c.starts_on>today);
    const missing=paid.filter(({c})=>c.monthly_fee==null).length;
    const metric=(label,value,cls='')=>'<div><small>'+label+'</small><b class="'+cls+'">'+value+'</b></div>';
    const upcoming=[...expired,...renew].sort((a,b)=>a.c.ends_on.localeCompare(b.c.ends_on));
    return '<section class="sa-contract-overview"><div class="sa-contract-heading"><h2>계약 현황</h2><div class="sa-revenue"><small>월 약정 이용료</small><b>'+money(paid.reduce((n,{c})=>n+(c.monthly_fee||0),0))+'</b>'+(missing?'<small>이용료 미등록 '+missing+'개 병원 제외</small>':'')+'</div></div><div class="sa-contract-metrics">'+metric('유료',paid.length)+metric('무상',free.length)+metric('체험',trial.length)+metric('시작 예정',future.length)+metric('계약 미등록',unregistered.length)+metric('계약 만료',expired.length,expired.length?'sa-contract-expired':'')+'</div><div class="sa-renewal-note"><b>30일 내 만료 <span class="'+(renew.length?'sa-contract-renew':'')+'">'+renew.length+'</span></b></div>'+(upcoming.length?'<div class="sa-contract-renewals">'+upcoming.map(({site,c})=>'<div><b>'+esc(site.name)+'</b><span>'+esc(dateLabel(c.ends_on))+' · '+esc(remaining(contractStatus(c,today)))+'</span></div>').join('')+'</div>':'')+'</section>';
  }
  function contractSection(site){
    if(contractError)return '';
    const c=contracts.get(site.id),status=contractStatus(c),today=todayKst();
    const hasPeriod=c?.contract_type!=='unregistered'&&c?.starts_on&&c?.ends_on;
    const span=hasPeriod?Date.parse(c.ends_on)-Date.parse(c.starts_on):0;
    const progress=hasPeriod?(span?Math.max(0,Math.min(100,(Date.parse(today)-Date.parse(c.starts_on))/span*100)):(today>=c.ends_on?100:0)):0;
    const fee=c?.contract_type==='free'&&c.monthly_fee==null?'0원 (무상)':money(c?.monthly_fee);
    const actual=siteRooms(site.id).length;
    const period=hasPeriod?'<b class="sa-contract-'+status.key+'">'+esc(remaining(status)||status.label)+'</b><div class="sa-period-track" role="progressbar" aria-label="계약 기간 경과" aria-valuenow="'+Math.round(progress)+'" aria-valuemin="0" aria-valuemax="100"><span style="width:'+progress+'%"></span></div>':'';
    return '<section class="sa-contract-detail"><div class="sa-contract-heading"><h3>계약 및 고객 정보 <span class="sa-contract-'+status.key+'">'+status.label+'</span></h3><button type="button" class="btn small" data-edit-contract="'+esc(site.id)+'">'+(c?'정보 수정':'정보 등록')+'</button></div><div class="sa-contract-period"><div><small>계약 기간'+(hasPeriod?' · '+contractTypes[c.contract_type]:'')+'</small><b>'+(hasPeriod?esc(dateLabel(c.starts_on)+' – '+dateLabel(c.ends_on)):'미등록')+'</b></div>'+period+'</div><div class="sa-contract-grid"><div><small>월 이용료</small><b>'+fee+'</b></div><div><small>등록 TV</small><b>'+actual+'대</b><small>'+(c?.contracted_tvs==null?'계약 수량 미등록':'계약 '+c.contracted_tvs+'대'+(actual>c.contracted_tvs?' · '+(actual-c.contracted_tvs)+'대 초과':''))+'</small></div><div><small>지역 및 주소</small><b>'+esc([c?.region,c?.address].filter(Boolean).join(' · ')||'미등록')+'</b></div><div><small>담당자</small><b>'+esc([c?.contact_name,c?.contact_phone].filter(Boolean).join(' · ')||'미등록')+'</b></div>'+(c?.memo?'<div class="sa-contract-memo"><small>메모</small><b>'+esc(c.memo)+'</b></div>':'')+'</div></section>';
  }
  function openContract(siteId){
    const site=state.sites.find(s=>s.id===siteId); if(!site||contractError)return;
    const c=contracts.get(siteId)||{},d=qs('#contractDialog');
    const location=splitRegion(c.region);
    const regionFields='<label class="field"><span>광역지역</span><select name="province"><option value="">선택 안 함</option>'+Object.keys(regionAliases).map(r=>'<option value="'+r+'" '+(location.province===r?'selected':'')+'>'+r+'</option>').join('')+'</select></label><label class="field"><span>시·군·구</span><input name="district" maxlength="90" value="'+esc(location.district)+'" placeholder="예: 강남구, 고양시 일산동구"></label>';
    const field=(key,label,type='text',attr='')=>`<label class="field"><span>${label}</span><input name="${key}" type="${type}" value="${esc(c[key]??'')}" ${attr}></label>`;
    d.innerHTML=`<form class="simple-dialog-card"><div class="simple-dialog-head"><div><h2>계약 및 고객 정보</h2><p>${esc(site.name)}</p></div><button type="button" class="text-btn" data-contract-close>닫기</button></div><label class="field"><span>계약 유형</span><select name="contract_type">${Object.entries(contractTypes).map(([key,label])=>`<option value="${key}" ${(c.contract_type||'unregistered')===key?'selected':''}>${label}</option>`).join('')}</select></label><div class="sa-contract-form-grid">${field('starts_on','계약 시작일','date')}${field('ends_on','계약 만료일','date')}${field('monthly_fee','월 이용료 (원)','number','min="0" max="2000000000" step="1"')}${field('contracted_tvs','계약 TV 수','number','min="0" max="100000" step="1"')}${regionFields}${field('address','주소','text','maxlength="300"')}${field('contact_name','담당자','text','maxlength="100"')}${field('contact_phone','연락처','tel','maxlength="100"')}</div><label class="field"><span>메모</span><textarea name="memo" maxlength="2000">${esc(c.memo||'')}</textarea></label><div class="inline"><button type="button" class="btn" data-contract-close>취소</button><button class="btn primary" type="submit">저장</button></div><p class="sa-contract-error" role="alert"></p></form>`;
    d.querySelectorAll('[data-contract-close]').forEach(b=>b.onclick=()=>{if(!contractSaving)d.close();});
    d.oncancel=e=>{if(contractSaving)e.preventDefault();};
    d.querySelector('form').onsubmit=async e=>{
      e.preventDefault();if(contractSaving)return;
      const data=Object.fromEntries(new FormData(e.currentTarget)),errorEl=d.querySelector('.sa-contract-error');
      if((data.contract_type!=='unregistered'&&(!data.starts_on||!data.ends_on))||(data.starts_on&&data.ends_on&&data.starts_on>data.ends_on)){errorEl.textContent='계약 시작일과 만료일을 확인하세요.';return;}
      data.region=[data.province,String(data.district||'').trim()].filter(Boolean).join(' ');delete data.province;delete data.district;
      if(data.region.length>100){errorEl.textContent='지역명은 100자 이내로 입력하세요.';return;}
      contractSaving=true;const submit=d.querySelector('[type=submit]');submit.disabled=true;errorEl.textContent='';
      try{const {data:saved,error}=await db.rpc('admin_save_site_contract',{p_site:siteId,p_revision:c.revision||0,p_data:data});if(error)throw error;if(saved?.site_id)contracts.set(siteId,saved);d.close();render();toast('계약 정보를 저장했습니다.');load().catch(console.error);}
      catch(err){errorEl.textContent=String(err.message).includes('CONTRACT_CONFLICT')?'다른 곳에서 수정되었습니다. 닫고 새로고침 후 다시 열어주세요.':'저장하지 못했습니다. 입력값과 연결 상태를 확인하세요.';}
      finally{contractSaving=false;submit.disabled=false;}
    };
    d.showModal();
  }

  function filterHospitals(rows){
    const term=searchTerm.trim().toLowerCase().normalize('NFC');
    return rows.filter(({site})=>(regionFilter===null||regionOf(site)===regionFilter)&&(!term||[site.name,siteSlug(site),contractError?'':regionOf(site),contractError?'':contracts.get(site.id)?.region,contractError?'':contracts.get(site.id)?.address].join(' ').toLowerCase().normalize('NFC').includes(term)));
  }
  function hospitalEmpty(rows){
    const hasFilter=Boolean(searchTerm.trim()||regionFilter!==null);
    const noHospitals=rows.length===0;
    const title=noHospitals?'등록된 병원이 없습니다':'검색 결과가 없습니다';
    const description=noHospitals?'병원을 추가하면 이곳에서 운영 상태와 계약 정보를 관리할 수 있습니다.':hasFilter?'다른 검색어를 입력하거나 지역 필터를 초기화해 주세요.':'표시할 병원이 없습니다.';
    const action=noHospitals?'<button type="button" class="btn primary" data-empty-add-hospital>병원 추가</button>':hasFilter?'<button type="button" class="btn quiet" data-reset-hospital-search>검색·필터 초기화</button>':'';
    return '<div class="sa-list-empty"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><div role="status"><strong>'+title+'</strong><p>'+description+'</p></div>'+action+'</div>';
  }
  function bindHospitalEmpty(){
    qs('[data-reset-hospital-search]')?.addEventListener('click',()=>{searchTerm='';regionFilter=null;render();qs('#hospitalSearch')?.focus();});
    qs('[data-empty-add-hospital]')?.addEventListener('click',()=>qs('#addHospitalDialog')?.showModal());
  }
  function renderHospitalResults(rows){
    const filtered=filterHospitals(rows),box=qs('#hospitalResults');
    if(!box)return;
    const previous=qs('.superadmin-inline-summary');
    const openDetails=previous?.dataset.siteId===selectedSiteId?[...previous.querySelectorAll('details')].map(d=>d.open):[];
    if(selectedSiteId&&!filtered.some(({site})=>site.id===selectedSiteId))selectedSiteId=null;
    box.innerHTML=filtered.map(({site,stats})=>hospitalRow(site,stats)).join('')||hospitalEmpty(rows);
    box.parentElement.classList.toggle('is-empty',filtered.length===0);
    bindHospitalEmpty();
    qs('.sa-list-count').textContent=searchTerm.trim()||regionFilter!==null?filtered.length+' / '+rows.length:rows.length;
    qs('.superadmin-inline-summary')?.querySelectorAll('details').forEach((d,i)=>{d.open=Boolean(openDetails[i]);});
    box.querySelectorAll('[data-site-summary]').forEach(el=>el.addEventListener('click',()=>toggleSummary(el)));
    bindSummaryActions();
  }
  function render(){
    const allRows=state.sites.map(site=>({site,stats:siteStats(site)})).sort((a,b)=>Number(a.site.active===false)-Number(b.site.active===false)||b.stats.issues-a.stats.issues||String(a.site.name||'').localeCompare(String(b.site.name||''),'ko'));
    if(regionFilter!==null&&(contractError||!allRows.some(({site})=>regionOf(site)===regionFilter)))regionFilter=null;
    const filtered=filterHospitals(allRows);
    const activeRows=allRows.filter(x=>x.site.active!==false),totalDisplays=activeRows.reduce((n,x)=>n+x.stats.total,0),issues=activeRows.reduce((n,x)=>n+x.stats.issues,0),online=activeRows.reduce((n,x)=>n+x.stats.online,0);

    const previous=qs('.superadmin-inline-summary');
    const sameSelection=previous?.dataset.siteId===selectedSiteId;
    const openDetails=sameSelection?[...previous.querySelectorAll('details')].map(d=>d.open):[];
    qs('#adminRoot').innerHTML=`
      <section class="superadmin-home">
        <div class="hospital-overview-head"><div><span class="eyebrow">SUPER ADMIN</span><h1>전체 현황</h1><p>병원별 운영 상태와 계약 현황을 확인합니다.</p></div><div class="superadmin-head-actions"><button type="button" class="btn quiet" id="retryVideoCleanup">영상 파일 정리</button><button type="button" class="btn quiet" id="changeAdminPin">PIN 변경</button><button type="button" class="btn primary" id="openAddHospital">병원 추가</button></div></div>
        <div class="hospital-overview-summary superadmin-summary"><span><b>${activeRows.length}</b><small>활성 병원</small></span><span><b>${totalDisplays}</b><small>등록 TV</small></span><span><b>${online}</b><small>연결 TV</small></span><span class="${issues?'has-issue':''}"><b>${issues}</b><small>확인 필요</small></span></div>
        <section class="sa-global-composition">${tvComposition(activeRows.flatMap(({site})=>siteRooms(site.id)))}</section>
        <div class="sa-business-grid">${contractOverview()}${regionOverview(activeRows)}</div>
        <div class="superadmin-hospital-section">
          <div class="superadmin-list-head"><h2>병원 현황 <small class="sa-list-count">${searchTerm||regionFilter!==null?filtered.length+" / "+allRows.length:allRows.length}</small></h2></div><div class="sa-list-toolbar">${regionButtons(allRows)}<div class="superadmin-search"><input id="hospitalSearch" type="search" aria-label="병원명·지역 검색" placeholder="병원명·지역 검색" value="${esc(searchTerm)}"></div></div><div class="hospital-overview-list sa-hospital-table ${filtered.length?'':'is-empty'}"><div class="sa-table-head" aria-hidden="true"><span>병원명</span><span>운영 상태</span><span>TV</span><span>계약</span><span>만료일</span><span></span></div><div id="hospitalResults">${filtered.map(({site,stats})=>hospitalRow(site,stats)).join('')||hospitalEmpty(allRows)}</div></div>
        </div>
      </section>
      <dialog id="contractDialog" class="simple-dialog sa-contract-dialog"></dialog><dialog id="addHospitalDialog" class="simple-dialog"><form method="dialog" class="simple-dialog-card"><div class="simple-dialog-head"><div><span class="eyebrow">NEW HOSPITAL</span><h2>병원 추가</h2></div><button class="text-btn dark" value="cancel">닫기</button></div><label class="field"><span>병원명</span><input id="newHospitalName" maxlength="60" placeholder="예: 강남 본원"></label><label class="field"><span>고유 주소</span><div class="slug-input"><i>/</i><input id="newHospitalSlug" maxlength="32" autocomplete="off" spellcheck="false" placeholder="gangnam"></div></label><label class="field"><span>건물명 (선택)</span><input id="newHospitalBuilding" maxlength="60" placeholder="본원"></label><label class="field"><span>초기 층 수</span><input id="newHospitalFloors" type="number" min="0" max="30" step="1" value="1"><small>1층부터 연속으로 만듭니다. 나중에 변경할 수 있습니다.</small></label><label class="field"><span>병원 관리자 PIN</span><input id="newHospitalPin" type="password" inputmode="numeric" maxlength="6" placeholder="4~6자리"></label><div class="inline top-gap"><button type="button" class="btn primary" id="createHospital">추가</button></div></form></dialog>`;

    if(sameSelection)qs('.superadmin-inline-summary')?.querySelectorAll('details').forEach((d,i)=>{d.open=Boolean(openDetails[i]);});
    bindHospitalEmpty();
    qs('#openAddHospital')?.addEventListener('click',()=>qs('#addHospitalDialog')?.showModal());qs('#changeAdminPin')?.addEventListener('click',changeAdminPin);
    qs('#createHospital')?.addEventListener('click',createHospital);
    qs('#retryVideoCleanup')?.addEventListener('click',retryVideoCleanup);
    const search=qs('#hospitalSearch');
    let composing=false;
    const updateSearch=()=>{searchTerm=search.value;renderHospitalResults(allRows);};
    search?.addEventListener('compositionstart',()=>{composing=true;});
    search?.addEventListener('compositionend',()=>{composing=false;updateSearch();});
    search?.addEventListener('input',e=>{searchTerm=search.value;if(!composing&&!e.isComposing)updateSearch();});

    document.querySelectorAll('[data-region-detail]').forEach(el=>el.addEventListener('toggle',()=>{if(el.open)expandedRegionDetails.add(el.dataset.regionDetail);else expandedRegionDetails.delete(el.dataset.regionDetail);}));
    qs('#toggleRegions')?.addEventListener('click',()=>{regionsExpanded=!regionsExpanded;render();qs('#toggleRegions')?.focus();});
    document.querySelectorAll('[data-region-index]').forEach(el=>el.addEventListener('click',()=>{
      const i=Number(el.dataset.regionIndex);
      regionFilter=i===-1?null:regionGroups(allRows)[i]?.key??null;
      if(selectedSiteId&&!allRows.some(({site})=>site.id===selectedSiteId&&(regionFilter===null||regionOf(site)===regionFilter)))selectedSiteId=null;
      render();qs('[data-region-index="'+i+'"]')?.focus();
    }));
    document.querySelectorAll('[data-site-summary]').forEach(el=>el.addEventListener('click',()=>toggleSummary(el)));
    bindSummaryActions();
  }
  function bindSummaryActions(){
    qs('[data-edit-contract]')?.addEventListener('click',e=>openContract(e.currentTarget.dataset.editContract));
    qs('[data-save-site-pin]')?.addEventListener('click',saveSelectedSitePin);
    qs('[data-export-site]')?.addEventListener('click',exportSelectedSite);
    qs('[data-import-site]')?.addEventListener('change',importSelectedSite);
    qs('[data-prune-logs]')?.addEventListener('click',pruneLogs);
    qs('[data-toggle-site]')?.addEventListener('click',toggleSelectedSite);
    qs('[data-delete-site]')?.addEventListener('click',deleteSelectedSite);
  }

  async function toggleSummary(button){
    const id=button.dataset.siteSummary, site=state.sites.find(s=>s.id===id);
    if(!site||toggling)return;
    toggling=true;
    const next=selectedSiteId===id?null:id;
    const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const old=qs('.superadmin-inline-summary');
    try{
      if(old){
        const item=old.parentElement;
        item.classList.remove('is-selected');
        item.querySelector('[data-site-summary]').setAttribute('aria-expanded','false');
        if(!reduced){old.style.overflow='hidden';await old.animate([{height:old.getBoundingClientRect().height+'px',opacity:1},{height:'0px',opacity:0}],{duration:240,easing:'cubic-bezier(.4,0,.2,1)',fill:'forwards'}).finished.catch(()=>{});}
        old.remove();
      }
      selectedSiteId=next;
      if(next){
        const item=button.parentElement;
        const panel=document.createElement('div');
        panel.className='superadmin-inline-summary';panel.dataset.siteId=id;
        panel.innerHTML=renderSiteSummary(site);item.append(panel);
        item.classList.add('is-selected');button.setAttribute('aria-expanded','true');
        bindSummaryActions();
        if(!reduced){panel.style.overflow='hidden';const height=panel.getBoundingClientRect().height;await panel.animate([{height:'0px',opacity:0},{height:height+'px',opacity:1}],{duration:280,easing:'cubic-bezier(.2,.75,.25,1)'}).finished.catch(()=>{});panel.style.overflow='';}
      }
    }finally{toggling=false;if(refreshPending){refreshPending=false;render();}}
  }

  function renderSiteSummary(site){
    const stats=siteStats(site),isActive=site.active!==false,floors=floorRows(site);
    const floorHtml=floors.map(f=>`<div class="superadmin-floor-row sa-floor ${f.issues?'has-issue':''}"><b>${f.floor===null?'층 미지정':f.floor<0?'B'+Math.abs(f.floor):f.floor+'F'}</b><div class="sa-floor-dots">${floorDots(f.rooms)||'<small>등록된 TV 없음</small>'}${f.floor===null?`<small>${f.rooms.slice(0,30).map(r=>esc(r.name||'TV')).join(' · ')}${f.rooms.length>30?' · 외 '+(f.rooms.length-30)+'대':''}</small>`:''}</div><small>${f.total}대</small><span>${f.issues?`확인 필요 ${f.issues}대`:f.total?'확인 필요 없음':'—'}</span></div>`).join('');
    return `<aside class="superadmin-site-summary">
      ${isActive?'<section class="sa-detail-composition">'+tvComposition(siteRooms(site.id))+'</section>':''}
      ${contractSection(site)}
      <div class="sa-detail-status"><span>등록일 <b>${esc(registrationDate(site))}</b></span><span>연결 <b>${isActive?stats.online:'—'}대</b></span><span>정상 송출 <b>${isActive?siteRooms(site.id).filter(r=>tvStatusOf(r).cat==='live').length:'—'}대</b></span><span>송출 부하 <b>${isActive?stats.risk.label:'—'}</b></span>${isActive&&stats.updates?`<span class="sa-update-count">업데이트 확인 <b>${stats.updates}대</b></span>`:''}</div>
      ${stats.issues&&isActive?`<div class="superadmin-attention has-issue"><b>${esc(issueHeadline(stats))}</b></div>`:''}
      <div class="superadmin-floor-summary"><div class="superadmin-subhead"><b>층별 TV 현황</b><small>전체 등록 층</small></div>${legend()}${floorHtml||'<p class="sa-detail-empty">등록된 층 또는 TV가 없습니다.</p>'}</div>
      <details class="superadmin-maintenance sa-diagnostics"><summary><b>점검 필요 TV · ${stats.issues}대</b></summary><div class="superadmin-maintenance-body"><div class="sa-diagnostic-table"><div class="sa-diagnostic-head"><span>TV 이름</span><span>확인 사유</span></div>${stats.issueRooms.map(r=>`<div class="sa-diagnostic-row"><b>${esc(r.name||'TV')}</b><span>${esc(roomIssueReason(r)||'병원 관리자에서 확인')}</span></div>`).join('')||'<p class="sa-detail-empty">점검이 필요한 TV가 없습니다.</p>'}</div></div></details>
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
  async function exportSelectedSite(){const siteId=qs('[data-export-site]')?.dataset.exportSite;if(!siteId)return;const {data:version,error:ve}=await db.rpc('app_db_version');if(ve||!version?.features?.includes('safe_backup_v1'))return toast('안전한 백업 SQL을 먼저 적용하세요.','error');const {data,error}=await db.rpc('admin_export_site_config',{p_site:siteId});if(error)return toast(error.message,'error');if(data?.backup_format!==2)return toast('안전한 백업 형식 확인 실패','error');const site=state.sites.find(x=>x.id===siteId),blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`signage-${siteSlug(site)||siteId}-backup.json`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
  async function importSelectedSite(e){const file=e.target.files?.[0],siteId=e.target.dataset.importSite;e.target.value='';if(!file||!siteId)return;if(!confirm('이 병원의 기존 설정에 백업 내용을 병합할까요? 백업에 없는 TV와 공간은 삭제하지 않습니다.'))return;try{const {data:version,error:ve}=await db.rpc('app_db_version');if(ve||!version?.features?.includes('safe_backup_v1'))throw new Error('안전한 백업 SQL을 먼저 적용하세요.');const config=JSON.parse(await file.text());if(String(config?.site?.id||'')!==String(siteId))throw new Error('선택한 병원과 백업 파일의 병원이 다릅니다.');const {error}=await db.rpc('admin_import_site_config',{p_config:config});if(error)throw error;toast('병원 설정을 복원했습니다.');await load();}catch(err){toast(err.message||'복원 파일을 확인하세요.','error');}}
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

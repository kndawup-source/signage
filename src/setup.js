'use strict';
(async () => {
  const $ = (id) => document.getElementById(id);
  const api = window.signageApp;
  const cfg = await api.getConfig();
  $('current').textContent = `v${cfg.version} · ${cfg.playerUrl ? '현재 연결된 디스플레이가 있습니다' : '아직 연결된 디스플레이가 없습니다'}`;
  $('playerUrl').value = cfg.playerUrl || '';
  $('baseUrl').value = cfg.baseUrl || cfg.defaultBaseUrl;
  $('autoStart').checked = cfg.autoStart !== false;
  $('hint').textContent = cfg.hint ? `송출 중 단축키 — ${cfg.hint} (작업표시줄 아이콘 메뉴에서도 가능)` : '모니터가 여러 대인 PC에서는 업무 화면을 방해하지 않도록 단축키 대신 작업표시줄(메뉴 막대) 아이콘 메뉴를 사용합니다.';
  $('logPath').textContent = `로그: ${cfg.logPath}`;

  if (cfg.displayIndex === -1) $('displayIndex').add(new Option('기존 지정 화면 (현재 연결되지 않음)', '-1', true, true));
  $('presentationMode').value = cfg.presentationMode || 'background';
  for (const d of cfg.displays) $('displayIndex').add(new Option(d.label, String(d.index), false, d.index === Number(cfg.displayIndex || 0)));
  const hours = (sel, label) => {
    $(sel).add(new Option('사용 안 함', ''));
    for (let h = 0; h < 24; h++) $(sel).add(new Option(label(h), String(h)));
  };
  const hh = (h) => String(h).padStart(2, '0');
  hours('dailyReloadHour', (h) => `${hh(h)}:00 ~ ${hh(h)}:30 사이`);
  hours('updateHour', (h) => `${hh(h)}:00 ~ ${hh((h + 2) % 24)}:00 사이 (영업시간 외에는 언제든)`);
  const setSel = (id, v) => { $(id).value = v === null || v === undefined ? '' : String(v); };
  setSel('dailyReloadHour', cfg.dailyReloadHour);
  setSel('updateHour', cfg.updateHour);

  const PHASE = {
    idle: '최신 상태 확인 대기', checking: '확인 중', downloading: '내려받는 중', ready: '설치 준비 완료 (설치 시각 또는 영상 경계에 설치)',
    applying: '설치 중', verifying: '새 버전 확인 중', succeeded: '최신 버전', failed: '실패', rolled_back: '이전 버전으로 복구됨', unsupported: '자동 업데이트 불가'
  };
  const showUpdate = (u) => {
    if (!u) { $('updateState').textContent = '정보 없음'; return; }
    const parts = [`현재 v${u.current}`, PHASE[u.phase] || u.phase];
    if (u.target) parts.push(`대상 v${u.target}`);
    if (u.phase === 'downloading' && typeof u.progress === 'number') parts.push(`${Math.round(u.progress * 100)}%`);
    if (u.latest) parts.push(`서버 최신 v${u.latest}`);
    if (u.error) parts.push(`(${u.error})`);
    if (u.unsupported_reason) parts.push(`(${u.unsupported_reason})`);
    $('updateState').textContent = parts.join(' · ');
  };
  showUpdate(cfg.update);
  $('checkUpdate').addEventListener('click', async () => {
    $('checkUpdate').disabled = true;
    $('updateState').textContent = '확인 중…';
    try { showUpdate(await api.checkUpdate()); } catch (e) { $('updateState').textContent = String(e?.message || e); }
    finally { $('checkUpdate').disabled = false; }
  });

  const common = () => ({
    baseUrl: $('baseUrl').value,
    autoStart: $('autoStart').checked,
    dailyReloadHour: $('dailyReloadHour').value,
    updateHour: $('updateHour').value,
    presentationMode: $('presentationMode').value,
    displayIndex: $('displayIndex').value
  });
  const showError = (err) => { $('error').textContent = String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); };

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('error').textContent = '';
    if (!$('playerUrl').value.trim()) { showError('주소를 입력하거나, 위의 "연결 코드 화면으로"를 누르세요.'); return; }
    $('save').disabled = true;
    try { await api.save({ ...common(), playerUrl: $('playerUrl').value }); }
    catch (err) { showError(err); $('save').disabled = false; }
  });
  $('pair').addEventListener('click', async () => {
    $('error').textContent = '';
    try { await api.pairWithCode(common()); } catch (err) { showError(err); }
  });
  $('cancel').addEventListener('click', () => api.cancel());
  $('quit').addEventListener('click', () => api.quit());
})();

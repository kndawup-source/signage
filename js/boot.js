(() => {
  'use strict';
  const current = document.currentScript;
  const entry = String(current?.dataset?.entry || '').trim();
  const appVersion = String(current?.dataset?.version || '2.35.21').trim();
  const playerVersion = String(current?.dataset?.playerVersion || appVersion).trim();
  // TV 화면 리소스 리비전(서비스워커 캐시 키). 웹 버전 표기와 분리되어 있다.
  const assetRev = /^\d{1,4}$/.test(String(current?.dataset?.assetRev || '')) ? `&r=${current.dataset.assetRev}` : '';

  // Supabase JS 2.118.0 (npm @supabase/supabase-js@2.118.0 dist/umd/supabase.js).
  // SRI 해시는 npm 레지스트리 무결성(sha512)으로 검증한 원본 파일에서 계산했다.
  // 모든 화면이 같은 서버의 /vendor 사본을 먼저 쓰고(외부 CDN 의존 없음), 실패할 때만 CDN(같은 SRI)으로 재시도한다.
  // 예전 boot.js 를 캐시한 TV 를 위해 CSP 는 CDN 의 이 경로만 계속 허용한다.
  const supabaseVersion = '2.118.0';
  const supabaseIntegrity = 'sha384-TcHRA3zBbn+Lexh5n+Oil4guNPOS3rjNDpGRAN46u/s/mB2IZ50ceC6TYDU2yvgK';
  const supabaseCdn = `https://cdn.jsdelivr.net/npm/@supabase/supabase-js@${supabaseVersion}/dist/umd/supabase.js`;
  const supabaseVendor = `/vendor/supabase-js-${supabaseVersion}.umd.js`;

  const loadScript = (src, attrs = {}) => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    Object.entries(attrs).forEach(([k, v]) => script.setAttribute(k, v));
    script.onload = () => resolve();
    script.onerror = () => { script.remove(); reject(new Error(`SCRIPT_LOAD_FAILED:${src}`)); };
    document.head.appendChild(script);
  });
  const loadSupabase = async () => {
    const attrs = { integrity: supabaseIntegrity, crossorigin: 'anonymous' };
    // 동봉본을 먼저 쓴다. TV 화면은 서비스워커(asset revision 2 이상)가 동봉본을 오프라인 캐시에 보관한다.
    const order = [supabaseVendor, supabaseCdn];
    let lastError = null;
    for (const src of order) {
      try {
        await loadScript(src, attrs);
        if (window.supabase?.createClient) return;
      } catch (error) { lastError = error; console.warn('[Clinic Signage] Supabase 스크립트 재시도:', src); }
    }
    throw lastError || new Error('SUPABASE_LOAD_FAILED');
  };

  window.__CLINIC_SIGNAGE_BOOT__ = (async () => {
    try {
      if (!window.supabase?.createClient) await loadSupabase();
      const version = entry === 'player' ? playerVersion : appVersion;
      if (!window.CLINIC_SIGNAGE_CONFIG) await loadScript(`/js/config.js?v=${version}${assetRev}`);
      await loadScript(`/js/version.js?v=${playerVersion}${assetRev}`);
      await loadScript(`/js/common.js?v=${version}${assetRev}`);
      if (entry) await loadScript(`/js/${entry}.js?v=${version}${assetRev}`);
    } catch (error) {
      console.error('[Clinic Signage] boot failed', error);
      const root = document.querySelector('#adminRoot,#hospitalRoot,#playerRoot,.auth-panel');
      if (root) root.innerHTML = '<div class="loading error">필수 모듈을 불러오지 못했습니다. 네트워크를 확인한 뒤 새로고침하세요.</div>';
    }
  })();
})();

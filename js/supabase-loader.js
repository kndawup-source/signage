(() => {
  "use strict";

  // (레거시) 현재 화면들은 js/boot.js가 Supabase를 불러온다. 이 파일은 예전 페이지 호환용으로만 남겨 둔다.
  // Pinned Supabase JS build + SRI. 해시는 npm 원본 dist/umd/supabase.js 기준.
  const VERSION = "2.118.0";
  const INTEGRITY = "sha384-TcHRA3zBbn+Lexh5n+Oil4guNPOS3rjNDpGRAN46u/s/mB2IZ50ceC6TYDU2yvgK";
  const src = location.protocol === "https:"
    ? `/vendor/supabase-js-${VERSION}.umd.js`
    : `https://cdn.jsdelivr.net/npm/@supabase/supabase-js@${VERSION}/dist/umd/supabase.js`;

  // NOTE: this file is external JS, so a plain closing tag is safe here.
  document.write(`<script src="${src}" integrity="${INTEGRITY}" crossorigin="anonymous"></` + `script>`);
})();

'use strict';
// electron-builder afterPack 훅: macOS 앱을 ad-hoc 서명한다.
// 애플 실리콘 맥은 서명이 전혀 없거나 깨진 앱을 실행하지 않는다. (Developer ID 서명이 아니므로 Gatekeeper 경고는 남는다)
//  - macOS 빌드 머신: /usr/bin/codesign --force --deep --sign -
//  - 그 외(리눅스 CI 등): 환경변수 RCODESIGN 에 rcodesign(apple-codesign) 경로가 있으면 ad-hoc 서명
const path = require('node:path');
const { execFileSync } = require('node:child_process');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK || process.env.CSC_NAME) return; // 정식 Developer ID 서명은 electron-builder가 처리
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
    console.log('  • ad-hoc 서명 완료', appPath);
  } else if (process.env.RCODESIGN) {
    execFileSync(process.env.RCODESIGN, ['sign', appPath], { stdio: 'inherit' });
    console.log('  • rcodesign ad-hoc 서명 완료', appPath);
  } else {
    console.warn('  • 경고: macOS 앱이 서명되지 않았습니다. 애플 실리콘에서는 설치 후 codesign --force --deep -s - 필요');
  }
};

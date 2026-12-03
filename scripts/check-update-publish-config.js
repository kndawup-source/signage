'use strict';
const crypto = require('node:crypto');
const keys = require('../desktop-player/src/update-keys.json').keys;
function validate(pem, base, trusted = keys) {
  let derived;
  try {
    const privateKey = crypto.createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw Error();
    derived = crypto.createPublicKey(privateKey).export({type:'spki',format:'der'});
  } catch (_) { throw Error('CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY: 올바른 Ed25519 PEM 비밀키 필요'); }
  // The manifest generator uses the first bundled key unless --key-id is given.
  if (!derived.equals(crypto.createPublicKey(trusted[0].public_key_pem).export({type:'spki',format:'der'}))) {
    throw Error('CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY: 플레이어의 기존 공개키와 일치하지 않음');
  }
  let u;
  try { u = new URL(base); } catch (_) { throw Error('UPDATE_DOWNLOAD_BASE_URL: 유효한 HTTPS 공개 주소 필요'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw Error('UPDATE_DOWNLOAD_BASE_URL: 인증정보·쿼리·프래그먼트 없는 HTTPS 공개 주소 필요');
}
if (require.main === module) {
  try { validate(process.env.CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY, process.env.PUBLIC_BASE); console.log('업데이트 서명키 및 공개 주소 형식 확인 완료'); }
  catch (e) { console.error('::error::' + e.message); process.exitCode = 1; }
}
module.exports = {validate};

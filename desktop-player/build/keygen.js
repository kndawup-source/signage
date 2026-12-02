#!/usr/bin/env node
'use strict';
// 새 업데이트 서명 키 만들기 (키 교체용).
//   node build/keygen.js <key-id> <비밀키 저장 경로> [epoch]
// 출력된 공개키 항목을 src/update-keys.json 에 넣거나, 키 교체 시 --trusted-keys 파일로 매니페스트에 포함한다.
const crypto = require('node:crypto');
const fs = require('node:fs');
const [id, out, epochArg] = process.argv.slice(2);
const epoch = Number(epochArg || 2);
if (!id || !out) { console.error('usage: node build/keygen.js <key-id> <private-key-output.pem>'); process.exit(1); }
if (fs.existsSync(out)) { console.error('이미 파일이 있습니다:', out); process.exit(1); }
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
console.log(JSON.stringify({ id, epoch, public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }, null, 2));
console.log(`비밀키 저장: ${out}  (저장소·메신저·이메일에 올리지 마세요)`);

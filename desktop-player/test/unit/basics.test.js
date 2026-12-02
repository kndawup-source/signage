'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const urls = require('../../src/lib/urls');
const displays = require('../../src/lib/displays');
const { createLogger } = require('../../src/lib/logger');
const { createJsonStore } = require('../../src/lib/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'csp-'));
const KEY = '0b6f3a52-8f7e-4c1d-9a3b-2c4d5e6f7a8b';

test('urls: https만 허용하고 주소를 표준화한다', () => {
  assert.equal(urls.normalizeBaseUrl('https://a.example.com/x/y'), 'https://a.example.com');
  assert.throws(() => urls.normalizeBaseUrl('http://a.example.com'), /https/);
  assert.throws(() => urls.normalizeBaseUrl('https://u:p@a.example.com'), /계정/);
  assert.equal(urls.normalizePlayerUrl(KEY, 'https://s.example.com'), `https://s.example.com/player.html?key=${KEY}`);
  assert.equal(urls.normalizePlayerUrl(`https://s.example.com/player.html?key=${KEY.toUpperCase()}&_reload=1`), `https://s.example.com/player.html?key=${KEY}`);
  assert.throws(() => urls.normalizePlayerUrl(`http://s.example.com/player.html?key=${KEY}`), /https/);
  assert.throws(() => urls.normalizePlayerUrl(`https://s.example.com/admin.html?key=${KEY}`), /player\.html/);
  assert.throws(() => urls.normalizePlayerUrl('https://s.example.com/player.html?key=nope'), /TV 키/);
});
test('urls: v1.2.1 의 http 주소는 https 로 올린다', () => {
  assert.equal(urls.upgradeLegacyUrl(`http://s.example.com/player.html?key=${KEY}`), `https://s.example.com/player.html?key=${KEY}`);
  assert.equal(urls.keyFromPlayerUrl(`https://s.example.com/player.html?key=${KEY}`), KEY);
  assert.equal(urls.upgradeLegacyUrl('::bad'), null);
});

const D = (id, x, w, h, label = '') => ({ id, label, bounds: { x, y: 0, width: w, height: h }, size: { width: w, height: h } });
test('displays: 저장된 TV 모니터를 id/이름/위치로 다시 찾는다', () => {
  const work = D(1, 0, 1920, 1080, 'DELL'), tv = D(2, 1920, 3840, 2160, 'SAMSUNG TV');
  const saved = displays.snapshot([work, tv], 1, 1);
  assert.equal(saved.primary, false);
  assert.equal(displays.chooseTarget([work, tv], saved, 1).display.id, 2);
  // 재연결 후 id 가 바뀜 → 이름으로
  assert.equal(displays.chooseTarget([work, D(7, 1920, 3840, 2160, 'SAMSUNG TV')], saved, 1).reason, 'label');
  // 이름도 없음 → 위치+크기
  assert.equal(displays.chooseTarget([work, D(8, 1920, 3840, 2160)], { ...saved, label: '' }, 1).reason, 'geometry');
  // TV 를 뽑음 → 업무용 모니터를 덮지 않는다
  assert.equal(displays.chooseTarget([work], saved, 1).display, null);
});
test('displays: 주 모니터(단일 모니터 PC) 송출은 항상 주 모니터', () => {
  const only = D(1, 0, 1920, 1080);
  const saved = displays.snapshot([only], 1, 0);
  assert.equal(displays.chooseTarget([D(9, 0, 1280, 720)], saved, 9).display.id, 9);
  assert.equal(displays.chooseTarget([only], null, 1, 0).reason, 'legacy_primary');
  assert.equal(displays.chooseTarget([only], null, 1, 3).display, null);
});

test('logger: 용량 상한을 지키고 같은 메시지 반복은 묶는다', () => {
  const dir = tmp();
  const log = createLogger({ dir, maxBytes: 2000, keep: 2 });
  for (let i = 0; i < 400; i++) log('line', i, 'x'.repeat(40));
  for (let i = 0; i < 50; i++) log('same message');
  log('other');
  const files = fs.readdirSync(dir);
  assert.ok(files.length <= 3, files.join(','));
  const total = files.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  assert.ok(total <= 2000 * 3 + 200, `total ${total}`);
  const cur = fs.readFileSync(path.join(dir, 'player.log'), 'utf8');
  assert.match(cur, /49회 반복/);
});

test('store: 깨진 설정 파일은 직전 정상본(.bak)으로 복구', () => {
  const dir = tmp();
  const s = createJsonStore(path.join(dir, 'c.json'), () => ({ a: 0 }));
  s.write({ a: 1, playerUrl: 'x' });
  s.write({ a: 2, playerUrl: 'x' });
  fs.writeFileSync(path.join(dir, 'c.json'), '{"a":3,'); // 전원 차단으로 잘린 파일
  assert.equal(s.read().a, 1);
  assert.equal(s.read().playerUrl, 'x');
  fs.rmSync(path.join(dir, 'c.json.bak'));
  assert.equal(s.read().a, 1, '마지막으로 읽은 정상값 유지');
});

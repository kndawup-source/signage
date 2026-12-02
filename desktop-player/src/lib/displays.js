'use strict';
// 송출 대상 모니터 선택. 모니터가 빠졌다 다시 꽂혀도 원래 TV를 찾고,
// 찾지 못하면 다른 모니터(업무용 화면)를 덮지 않도록 null 을 돌려준다.

function describe(d, primaryId, index) {
  return {
    id: d.id, label: String(d.label || ''), index,
    bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
    primary: d.id === primaryId
  };
}

/** 설정 화면·명령줄에서 고른 모니터를 저장용 정보로 만든다 */
function snapshot(displays, primaryId, index) {
  const i = Math.max(0, Math.min(displays.length - 1, Math.trunc(Number(index) || 0)));
  const d = displays[i];
  if (!d) return null;
  return { ...describe(d, primaryId, i), countAtSave: displays.length };
}

const sameSize = (a, b) => a && b && a.width === b.width && a.height === b.height;
const samePos = (a, b) => a && b && a.x === b.x && a.y === b.y;

/**
 * @param displays screen.getAllDisplays()
 * @param saved    저장된 대상(snapshot) — 없으면 v1.2.1 displayIndex 사용
 * @returns {{display, reason}}
 */
function chooseTarget(displays, saved, primaryId, legacyIndex = 0) {
  if (!Array.isArray(displays) || !displays.length) return { display: null, reason: 'no_display' };
  const primary = displays.find(d => d.id === primaryId) || displays[0];
  if (!saved || typeof saved !== 'object') {
    const i = Math.trunc(Number(legacyIndex) || 0);
    if (i === 0) return { display: primary, reason: 'legacy_primary' };
    return displays[i] ? { display: displays[i], reason: 'legacy_index' } : { display: null, reason: 'target_missing' };
  }
  const byId = displays.find(d => d.id === saved.id);
  if (byId) return { display: byId, reason: 'id' };
  // 원래 주 모니터(또는 모니터가 하나뿐이던 PC)에 송출하던 경우: 지금의 주 모니터로 송출
  if (saved.primary) return { display: primary, reason: 'primary' };
  if (saved.label) {
    const byLabel = displays.filter(d => String(d.label || '') === saved.label && d.id !== primaryId);
    if (byLabel.length === 1) return { display: byLabel[0], reason: 'label' };
  }
  const byGeom = displays.filter(d => d.id !== primaryId && samePos(d.bounds, saved.bounds) && sameSize(d.bounds, saved.bounds));
  if (byGeom.length === 1) return { display: byGeom[0], reason: 'geometry' };
  const secondaries = displays.filter(d => d.id !== primaryId);
  const bySize = secondaries.filter(d => sameSize(d.bounds, saved.bounds));
  if (secondaries.length === 1 && bySize.length === 1) return { display: bySize[0], reason: 'size' };
  if (secondaries.length === 1 && displays.length >= (saved.countAtSave || 2)) return { display: secondaries[0], reason: 'only_secondary' };
  return { display: null, reason: 'target_missing' };
}

module.exports = { describe, snapshot, chooseTarget };

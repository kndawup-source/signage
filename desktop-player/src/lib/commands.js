'use strict';
// 원격 명령 기록 (userData/commands.json).
// 같은 명령 ID 는 한 번만 실행한다 — 재시작 명령을 받고 재시작한 뒤 서버가 다시 보내도 또 재시작하지 않는다.
// 상태: received → running → done | failed. 서버가 결과를 받았다고 확인(command_result_ack)할 때까지 매 보고에 결과를 싣는다.
const MAX = 50;

function createCommandStore(store, { now = () => Date.now() } = {}) {
  const read = () => { const s = store.read(); return { items: s.items && typeof s.items === 'object' ? s.items : {}, order: Array.isArray(s.order) ? s.order : [] }; };
  const save = (s) => {
    while (s.order.length > MAX) { const old = s.order.shift(); delete s.items[old]; }
    store.write(s);
  };
  return {
    clear() { save({ items: {}, order: [] }); },
    get(id) { return read().items[id] || null; },
    has(id) { return !!read().items[id]; },
    /** 새 명령이면 기록하고 true, 이미 받은 명령이면 false */
    receive(id, type) {
      const s = read();
      if (s.items[id]) return false;
      // The server has one active command slot. A new command supersedes earlier ones.
      for (const previous of s.order) {
        const it = s.items[previous]; if (!it) continue;
        if (['received','running'].includes(it.status)) { it.status = 'failed'; it.error = 'superseded'; it.failed_at = new Date(now()).toISOString(); }
        it.acked = true;
      }
      s.items[id] = { type, status: 'received', received_at: new Date(now()).toISOString(), acked: false };
      s.order.push(id);
      save(s);
      return true;
    },
    mark(id, status, extra = {}) {
      const s = read();
      if (!s.items[id]) return;
      s.items[id] = { ...s.items[id], ...extra, status, acked: false, [`${status}_at`]: new Date(now()).toISOString() };
      save(s);
    },
    ack(id, status) {
      const s = read();
      if (s.items[id] && (!status || s.items[id].status === status)) { s.items[id].acked = true; save(s); }
    },
    unfinished() { const s = read(); return s.order.filter(id => ['received','running'].includes(s.items[id]?.status)).map(id => ({ id, ...s.items[id] })); },
    /** 서버에 아직 확인받지 못한 가장 최근 결과 */
    pendingResult() {
      const s = read();
      for (let i = s.order.length - 1; i >= 0; i--) {
        const it = s.items[s.order[i]];
        if (it && !it.acked) return { id: s.order[i], status: it.status, error: it.error || undefined, type: it.type };
      }
      return null;
    }
  };
}

function evaluateCommand(cmd, { now, bootStartedAt, lastLoadAt, pageHealthy, appVersion, update = {} }) {
  const age = now - Number(cmd.requestedAt || Date.parse(cmd.received_at));
  if (cmd.status === 'received' || !cmd.requestedAt) return { status:'failed', error:'interrupted_before_execution' };
  if (cmd.type === 'restart_app' && bootStartedAt > cmd.bootStartedAt && pageHealthy) return { status:'done' };
  if (cmd.type === 'reload' && lastLoadAt > cmd.requestedAt && pageHealthy) return { status:'done' };
  if (cmd.type === 'check_update' && update.lastCheckAt && update.lastCheckAt !== cmd.previousCheckAt && !['checking','failed','unsupported'].includes(update.phase)) return { status:'done' };
  if (cmd.type === 'update_now' && appVersion !== cmd.fromVersion && update.phase === 'succeeded' && !update.localOnly) return { status:'done' };
  if (['check_update','update_now'].includes(cmd.type) && ['failed','rolled_back','unsupported','held'].includes(update.phase)) return { status:'failed', error:update.error || update.phase };
  if (cmd.type === 'update_now' && update.phase === 'idle' && update.lastCheckAt && update.lastCheckAt !== cmd.previousCheckAt && update.latestVersion === appVersion && !update.error) return { status:'done', detail:'already_current' };
  if (age > (cmd.type === 'update_now' ? 55 : 5) * 60 * 1000) return { status:'failed', error:'command_timeout' };
  return null;
}
module.exports = { createCommandStore, evaluateCommand };

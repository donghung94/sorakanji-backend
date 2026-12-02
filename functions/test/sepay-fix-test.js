'use strict';
/**
 * sepay-fix-test.js — regression tests for the 2026-12-02 SePay fixes.
 * The fake transaction ENFORCES Firestore's reads-before-writes rule
 * (throws exactly like the real client), which the older fakes did not —
 * that is why the read-after-write bug shipped on 2026-11-26.
 *   A. activateOrder (SK month 59k): activates without throwing.
 *   B. activateTkOrder (TK lifetime 499k): activates, sets users premium.
 *   C. TK order via _activateTkOrder with wrong amount -> amount_mismatch.
 *   D. Regexes: SK + TK codes both extracted from real memos.
 */
const assert = require('assert');
const admin = require('firebase-admin');
const index = require('../index');
const { _activateOrder, _activateTkOrder, _orderCodeRe, _tkOrderCodeRe } = index;

const SERVER_TS = admin.firestore.FieldValue.serverTimestamp();
function resolve(v) {
  if (v instanceof admin.firestore.FieldValue) {
    if (v.isEqual(SERVER_TS)) return Date.now();
    return undefined;
  }
  return v;
}
function makeDb(store) {
  const ref = (col, id) => ({ col, id, path: col + '/' + id });
  return {
    collection: (col) => ({ doc: (id) => ref(col, id) }),
    runTransaction: async (fn) => {
      let wrote = false;
      const tx = {
        get: async (r) => {
          if (wrote) throw new Error('Firestore transactions require all reads to be executed before all writes.');
          const data = store[r.path];
          return { exists: data !== undefined, data: () => data };
        },
        update: (r, obj) => {
          wrote = true;
          const cur = store[r.path] || {};
          for (const [k, v] of Object.entries(obj)) { const rv = resolve(v); if (rv !== undefined) cur[k] = rv; }
          store[r.path] = cur;
        },
        set: (r, obj) => {
          wrote = true;
          const cur = store[r.path] || {};
          for (const [k, v] of Object.entries(obj)) { const rv = resolve(v); if (rv !== undefined) cur[k] = rv; }
          store[r.path] = cur;
        },
      };
      return fn(tx);
    },
  };
}
const nowTs = () => admin.firestore.Timestamp.now();

(async () => {
  // A. SK month
  {
    const store = {
      'sk_orders/SKTEST59K1': { status: 'pending', amount: 59000, package: 'month', uid: 'u-sk-1', createdAt: nowTs() },
    };
    const r = await _activateOrder.activateOrder(makeDb(store), { code: 'SKTEST59K1', amount: 59000, ref: 'R1', date: '2026-12-02', extra: { sepayId: '1', sepayGateway: 'VietinBank' } });
    assert.strictEqual(r.outcome, 'activated', 'SK outcome');
    assert.strictEqual(store['sk_orders/SKTEST59K1'].status, 'paid');
    const prem = store['kanji_progress/u-sk-1'].premium;
    assert.ok(prem && prem.plan === 'month' && prem.until, 'SK premium month set');
    console.log('A OK — SK month activated, read-before-write enforced');
  }
  // B. TK lifetime
  {
    const store = {
      'tk_orders/TKTEST499K': { status: 'pending', amount: 499000, package: 'lifetime', uid: 'u-tk-1', createdAt: nowTs() },
      'users/u-tk-1': { email: 't@example.com', isPremium: false },
    };
    const r = await _activateTkOrder.activateTkOrder(makeDb(store), { code: 'TKTEST499K', amount: 499000, ref: 'R2', date: '2026-12-02', extra: { sepayId: '2', sepayGateway: 'VietinBank' } });
    assert.strictEqual(r.outcome, 'activated', 'TK outcome');
    assert.strictEqual(store['tk_orders/TKTEST499K'].status, 'paid');
    assert.strictEqual(store['users/u-tk-1'].isPremium, true);
    assert.strictEqual(store['users/u-tk-1'].premiumUntil, null);
    console.log('B OK — TK lifetime activated, users premium set');
  }
  // C. TK wrong amount
  {
    const store = {
      'tk_orders/TKTEST499K': { status: 'pending', amount: 499000, package: 'lifetime', uid: 'u-tk-1', createdAt: nowTs() },
      'users/u-tk-1': { email: 't@example.com' },
    };
    const r = await _activateTkOrder.activateTkOrder(makeDb(store), { code: 'TKTEST499K', amount: 10000, ref: null, date: null });
    assert.strictEqual(r.outcome, 'amount_mismatch');
    assert.strictEqual(store['tk_orders/TKTEST499K'].status, 'pending');
    console.log('C OK — TK wrong amount rejected');
  }
  // D. Regexes on real-world memos
  {
    const m1 = 'CT DEN:470T26C02GEP6PN6 SEVQR TKD1ZCQFHG';
    const m2 = '470D61202TKYXQ1F SEVQR TKJVCX57WT';
    const m3 = 'CT DEN:123 SEVQR SKLKUCRZAR';
    assert.strictEqual(m1.match(_tkOrderCodeRe)[0], 'TKD1ZCQFHG');
    assert.strictEqual(m2.match(_tkOrderCodeRe)[0], 'TKJVCX57WT');
    assert.strictEqual(m3.match(_orderCodeRe)[0], 'SKLKUCRZAR');
    assert.strictEqual(m1.match(_orderCodeRe), null);
    console.log('D OK — SK/TK regexes match real memos');
  }
  console.log('sepay-fix-test: ALL PASSED');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });

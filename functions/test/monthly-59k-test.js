'use strict';
/**
 * monthly-59k-test.js — gate tests for the Monthly plan (Gói Tháng 59k,
 * 2026-11-26). No Firebase emulator, no credentials, no Apple account:
 * Firestore is faked in memory (same pattern as test/iap-test.js) and
 * processVerifiedTransaction takes a decoded payload directly.
 *
 * Run:  node test/monthly-59k-test.js   (from functions/)
 *       npm test                        (runs the whole suite incl. this file)
 *
 * Covers:
 *   A. expectedPrice('month'): 59.000đ in sale, 69.000đ after sale end,
 *      boundary at SALE_END_MS, unknown package -> null.
 *   B. mergePremiumGrant with month: lifetime wins, later-until wins
 *      regardless of plan, expired refused, month->year upgrade.
 *   C. processVerifiedTransaction with the month product: grants month
 *      with until=expiresDate; month without expiresDate -> IAP_BAD_EXPIRY.
 *   D. activateOrder with month: activation sets until = now + 1 calendar
 *      month; wrong amount -> invalid_amount; no-downgrade merge (lifetime
 *      stays, later year stays, expired year replaced by month).
 */

const assert = require('assert');
const admin = require('firebase-admin');
const index = require('../index');
const { _iap, _activateOrder } = index;
const { expectedPrice, SALE_END_MS } = require('../src/pricing');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const MONTH_MS = NOW + 30 * DAY;
const YEAR_MS = NOW + 365 * DAY;

// ---------------------------------------------------------------------------
// Fake Firestore (in-memory). Supports exactly what activateOrder /
// processVerifiedTransaction use: collection(name).doc(id),
// runTransaction, tx.get(doc), tx.set(doc,data,{merge}), tx.update(doc,data).
// FieldValue sentinels are resolved: serverTimestamp -> Date.now().
// Timestamps are kept as real admin objects.
// ---------------------------------------------------------------------------
const SERVER_TS = admin.firestore.FieldValue.serverTimestamp();

function isFieldValue(v) {
  return v instanceof admin.firestore.FieldValue;
}

function resolveValue(v) {
  if (isFieldValue(v)) {
    if (v.isEqual(SERVER_TS)) return Date.now();
    return undefined;
  }
  if (Array.isArray(v)) return v.map(resolveValue);
  if (v && typeof v === 'object' && v.constructor === Object) {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      const r = resolveValue(val);
      if (r !== undefined) out[k] = r;
    }
    return out;
  }
  return v; // primitives + Timestamp + anything else: keep as-is
}

class FakeRef {
  constructor(db, coll, id) {
    this.db = db;
    this.coll = coll;
    this.id = id;
  }
  get key() {
    return `${this.coll}/${this.id}`;
  }
}

class FakeCollection {
  constructor(db, name) {
    this.db = db;
    this.name = name;
  }
  doc(id) {
    return new FakeRef(this.db, this.name, id);
  }
}

class FakeTx {
  constructor(db) {
    this.db = db;
  }
  async get(ref) {
    const data = this.db.store.get(ref.key);
    return {
      exists: data !== undefined,
      id: ref.id,
      data: () => (data === undefined ? undefined : resolveValue(data)),
    };
  }
  set(ref, data, opts) {
    const resolved = resolveValue(data);
    if (opts && opts.merge) {
      const prev = this.db.store.get(ref.key) || {};
      this.db.store.set(ref.key, { ...prev, ...resolved });
    } else {
      this.db.store.set(ref.key, resolved);
    }
  }
  update(ref, data) {
    const prev = this.db.store.get(ref.key);
    if (prev === undefined) throw new Error(`fake update: ${ref.key} does not exist`);
    this.db.store.set(ref.key, { ...prev, ...resolveValue(data) });
  }
}

class FakeDb {
  constructor() {
    this.store = new Map();
  }
  collection(name) {
    return new FakeCollection(this, name);
  }
  async runTransaction(fn) {
    return fn(new FakeTx(this));
  }
  getDoc(coll, id) {
    const d = this.store.get(`${coll}/${id}`);
    return d === undefined ? null : resolveValue(d);
  }
  putDoc(coll, id, data) {
    this.store.set(`${coll}/${id}`, resolveValue(data));
  }
}

function premiumOf(db, uid) {
  const doc = db.getDoc('kanji_progress', uid);
  return doc ? doc.premium : undefined;
}

function ts(ms) {
  return admin.firestore.Timestamp.fromMillis(ms);
}

let passed = 0;
function check(name, cond) {
  assert.ok(cond, name);
  passed += 1;
  // eslint-disable-next-line no-console
  console.log(`  PASS ${name}`);
}

async function main() {
  // eslint-disable-next-line no-console
  console.log('A. expectedPrice month');
  {
    check('A1 month in sale = 59000', expectedPrice('month', SALE_END_MS - 1000) === 59000);
    check('A2 month after sale = 69000', expectedPrice('month', SALE_END_MS) === 69000);
    check('A3 month long after sale = 69000', expectedPrice('month', SALE_END_MS + 365 * DAY) === 69000);
    check('A4 unknown package -> null', expectedPrice('weekly', NOW) === null);
    check('A5 year/lifetime unchanged', expectedPrice('year', SALE_END_MS - 1000) === 360000
      && expectedPrice('lifetime', SALE_END_MS - 1000) === 999000);
  }

  // eslint-disable-next-line no-console
  console.log('B. mergePremiumGrant with month');
  {
    let m = _iap.mergePremiumGrant(null, 'month', MONTH_MS, 'iap', 'm1', NOW);
    check('B1 no current -> month grant', m && m.plan === 'month' && m.until.toMillis() === MONTH_MS);
    m = _iap.mergePremiumGrant(
      { plan: 'lifetime', since: ts(NOW), until: null }, 'month', MONTH_MS, 'iap', 'm2', NOW);
    check('B2 lifetime beats month', m === null);
    m = _iap.mergePremiumGrant(
      { plan: 'year', since: ts(NOW), until: ts(YEAR_MS) }, 'month', MONTH_MS, 'iap', 'm3', NOW);
    check('B3 later year beats month', m === null);
    m = _iap.mergePremiumGrant(
      { plan: 'year', since: ts(NOW), until: ts(NOW + 10 * DAY) }, 'month', MONTH_MS, 'iap', 'm4', NOW);
    check('B4 month beats sooner-expiring year', m && m.plan === 'month');
    m = _iap.mergePremiumGrant(
      { plan: 'month', since: ts(NOW), until: ts(NOW + 10 * DAY) }, 'year', YEAR_MS, 'iap', 'm5', NOW);
    check('B5 year beats sooner-expiring month', m && m.plan === 'year');
    m = _iap.mergePremiumGrant(
      { plan: 'month', since: ts(NOW), until: ts(NOW + 10 * DAY) }, 'month', MONTH_MS, 'iap', 'm6', NOW);
    check('B6 later month replaces sooner month', m && m.plan === 'month' && m.until.toMillis() === MONTH_MS);
    m = _iap.mergePremiumGrant(
      { plan: 'month', since: ts(NOW), until: ts(NOW + 30 * DAY) }, 'month', MONTH_MS, 'iap', 'm7', NOW);
    check('B7 equal until keeps existing', m === null);
    m = _iap.mergePremiumGrant(
      { plan: 'month', since: ts(NOW - 40 * DAY), until: ts(NOW - 10 * DAY) }, 'month', MONTH_MS, 'iap', 'm8', NOW);
    check('B8 expired month replaced', m && m.plan === 'month');
    m = _iap.mergePremiumGrant(null, 'month', NOW - 1000, 'iap', 'm9', NOW);
    check('B9 already-expired month refused', m === null);
  }

  // eslint-disable-next-line no-console
  console.log('C. processVerifiedTransaction month product');
  {
    const db = new FakeDb();
    check('C0 month product mapped', _iap.IAP_PRODUCT_TO_PLAN['com.sorakanji.app.premium.month'] === 'month');
    const r = await _iap.processVerifiedTransaction(db, {
      transactionId: 'tx-month-1',
      originalTransactionId: 'orig-month-1',
      bundleId: 'com.sorakanji.app',
      productId: 'com.sorakanji.app.premium.month',
      purchaseDate: NOW,
      expiresDate: MONTH_MS,
      environment: 'Production',
    }, 'uid-m1');
    check('C1 month granted', r.ok && r.plan === 'month' && r.untilMs === MONTH_MS);
    const p = premiumOf(db, 'uid-m1');
    check('C2 stored premium is month', p && p.plan === 'month' && p.until.toMillis() === MONTH_MS);
    let threw = null;
    try {
      await _iap.processVerifiedTransaction(db, {
        transactionId: 'tx-month-2',
        originalTransactionId: 'orig-month-2',
        bundleId: 'com.sorakanji.app',
        productId: 'com.sorakanji.app.premium.month',
        purchaseDate: NOW,
        environment: 'Production',
      }, 'uid-m2');
    } catch (e) {
      threw = e;
    }
    check('C3 month without expiry rejected', threw && threw.code === 'IAP_BAD_EXPIRY');
    check('C4 rejected month wrote nothing', premiumOf(db, 'uid-m2') === undefined);
  }

  // eslint-disable-next-line no-console
  console.log('D. activateOrder month');
  {
    const saleCreatedAt = ts(SALE_END_MS - 10 * DAY); // 2026-11-26: trong đợt giảm
    // (sau mốc đổi giá Năm 19/11) nên đơn Năm = 360.000đ, đơn Tháng = 59.000đ.
    const afterSaleCreatedAt = ts(SALE_END_MS + DAY);
    function mkOrder(db, code, pkg, amount, createdAt, uid) {
      db.putDoc('sk_orders', code, {
        uid: uid || 'uid-d1', package: pkg, amount, status: 'pending', createdAt,
      });
    }
    // D1: fresh user, month order in sale -> activated, until = now + 1 month.
    let db = new FakeDb();
    mkOrder(db, 'SKMONTH001', 'month', 59000, saleCreatedAt);
    let r = await _activateOrder.activateOrder(db, { code: 'SKMONTH001', amount: 59000 });
    check('D1 month activated', r.outcome === 'activated' && r.plan === 'month');
    let p = premiumOf(db, 'uid-d1');
    const untilMs = p && p.until && p.until.toMillis ? p.until.toMillis() : 0;
    check('D2 month until is +1 calendar month (27-32d)',
      p && p.plan === 'month' && untilMs - Date.now() > 27 * DAY && untilMs - Date.now() < 32 * DAY);
    check('D3 order marked paid', db.getDoc('sk_orders', 'SKMONTH001').status === 'paid');
    // D4: month order at 69000 during sale -> invalid_amount (B-1).
    db = new FakeDb();
    mkOrder(db, 'SKMONTH002', 'month', 69000, saleCreatedAt);
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH002', amount: 69000 });
    check('D4 month 69000 in sale rejected', r.outcome === 'invalid_amount');
    check('D5 rejected order stays pending', db.getDoc('sk_orders', 'SKMONTH002').status === 'pending');
    // D6: month order at 59000 after sale -> invalid_amount.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH003', 'month', 59000, afterSaleCreatedAt);
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH003', amount: 59000 });
    check('D6 month 59000 after sale rejected', r.outcome === 'invalid_amount');
    // D7: month order at 69000 after sale -> activated.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH004', 'month', 69000, afterSaleCreatedAt);
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH004', amount: 69000 });
    check('D7 month 69000 after sale activated', r.outcome === 'activated');
    // D8: lifetime user buys month -> order paid, premium stays lifetime.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH005', 'month', 59000, saleCreatedAt, 'uid-life');
    db.putDoc('kanji_progress', 'uid-life', {
      premium: { plan: 'lifetime', since: ts(NOW - 100 * DAY), until: null },
    });
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH005', amount: 59000 });
    check('D8 lifetime user month order paid', r.outcome === 'activated');
    p = premiumOf(db, 'uid-life');
    check('D9 lifetime not downgraded', p && p.plan === 'lifetime' && p.until === null);
    // D10: year user (until +300d) buys month -> premium stays year.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH006', 'month', 59000, saleCreatedAt, 'uid-year');
    db.putDoc('kanji_progress', 'uid-year', {
      premium: { plan: 'year', since: ts(NOW - 60 * DAY), until: ts(NOW + 300 * DAY) },
    });
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH006', amount: 59000 });
    check('D10 later year not downgraded by month', r.outcome === 'activated'
      && premiumOf(db, 'uid-year').plan === 'year');
    // D11: month user (until +10d) buys year -> upgraded to year.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH007', 'year', 360000, saleCreatedAt, 'uid-month');
    db.putDoc('kanji_progress', 'uid-month', {
      premium: { plan: 'month', since: ts(NOW - 20 * DAY), until: ts(NOW + 10 * DAY) },
    });
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH007', amount: 360000 });
    check('D11 year replaces sooner month', r.outcome === 'activated'
      && premiumOf(db, 'uid-month').plan === 'year');
    // D12: expired year user buys month -> replaced by month.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH008', 'month', 59000, saleCreatedAt, 'uid-exp');
    db.putDoc('kanji_progress', 'uid-exp', {
      premium: { plan: 'year', since: ts(NOW - 400 * DAY), until: ts(NOW - 30 * DAY) },
    });
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH008', amount: 59000 });
    check('D12 expired year replaced by month', r.outcome === 'activated'
      && premiumOf(db, 'uid-exp').plan === 'month');
    // D13: amount mismatch + already paid + invalid package.
    db = new FakeDb();
    mkOrder(db, 'SKMONTH009', 'month', 59000, saleCreatedAt);
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH009', amount: 69000 });
    check('D13 amount mismatch', r.outcome === 'amount_mismatch');
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH009', amount: 59000 });
    check('D14 month activated after mismatch retry', r.outcome === 'activated');
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH009', amount: 59000 });
    check('D15 already paid', r.outcome === 'already_paid');
    db = new FakeDb();
    mkOrder(db, 'SKMONTH010', 'weekly', 10000, saleCreatedAt);
    r = await _activateOrder.activateOrder(db, { code: 'SKMONTH010', amount: 10000 });
    check('D16 unknown package rejected', r.outcome === 'invalid_state');
  }

  // eslint-disable-next-line no-console
  console.log(`monthly-59k-test: ${passed} checks passed`);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('FAIL:', e);
  process.exit(1);
});

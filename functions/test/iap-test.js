'use strict';
/**
 * iap-test.js — unit tests for the IAP backend v1 + the small fixes shipped
 * in the same deploy (m-41 logVisit throttle, m-43 premiumUntilMs seconds
 * rule, m-46 order-code word boundaries). No Firebase emulator, no
 * credentials, no Apple account needed: Firestore is faked in memory and
 * the Apple JWS verifier is mocked (the real library only verifies
 * Apple-signed JWS, so a real transaction cannot be tested without a
 * sandbox purchase — see BACKEND-REPORT.md "not testable yet").
 *
 * Run:  node test/iap-test.js   (from functions/)
 *       npm test                (runs the whole suite incl. this file)
 *
 * Covers:
 *   A. mergePremiumGrant: lifetime wins, later-until wins, expired refused.
 *   B. processVerifiedTransaction: production grant, idempotent replay,
 *      sandbox never grants (but records), revoked/expired never grant,
 *      bad bundle/product/ids/expiry rejected.
 *   C. processAppleNotification: dedupe by notificationUUID, DID_RENEW
 *      extends, REFUND revokes (origTx match) / skips (mismatch),
 *      EXPIRED revokes, revoke re-grants another valid purchase,
 *      unmapped originalTransactionId, log-only types, bad nested JWS,
 *      sandbox SUBSCRIBED never grants.
 *   D. premiumUntilMs (m-43): seconds vs millis resolve to the same instant.
 *   E. ORDER_CODE_RE (m-46): matches real memos, rejects longer codes.
 *   F. logVisit throttle (m-41): 10/min/IP pass, 11th throttled, per-IP.
 */

const assert = require('assert');
const admin = require('firebase-admin');
const index = require('../index');
const { _iap, _logVisitThrottle, _premiumUntilMs, _orderCodeRe } = index;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const YEAR_MS = NOW + 365 * DAY;
const LATER_MS = NOW + 400 * DAY;

// ---------------------------------------------------------------------------
// Fake Firestore (in-memory). Supports exactly what the IAP code uses:
// collection(name).doc(id), where(field,'==',value).limit(n), runTransaction,
// tx.get(doc|query), tx.set(doc,data,{merge}), tx.update(doc,data).
// FieldValue sentinels are resolved: serverTimestamp -> Date.now(),
// delete() -> key removed. Timestamps are kept as real admin objects.
// ---------------------------------------------------------------------------
const SERVER_TS = admin.firestore.FieldValue.serverTimestamp();
const DELETE = admin.firestore.FieldValue.delete();

function isFieldValue(v) {
  return v instanceof admin.firestore.FieldValue;
}

function resolveValue(v) {
  if (isFieldValue(v)) {
    if (v.isEqual(SERVER_TS)) return Date.now();
    if (v.isEqual(DELETE)) return undefined; // handled by caller (delete key)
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

class FakeQuery {
  constructor(db, coll, field, value, limitN) {
    this.db = db;
    this.coll = coll;
    this.field = field;
    this.value = value;
    this.limitN = limitN;
  }
  limit(n) {
    return new FakeQuery(this.db, this.coll, this.field, this.value, n);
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
  where(field, op, value) {
    if (op !== '==') throw new Error(`fake where: unsupported op ${op}`);
    return new FakeQuery(this.db, this.name, field, value, null);
  }
}

class FakeTx {
  constructor(db) {
    this.db = db;
  }
  async get(refOrQuery) {
    if (refOrQuery instanceof FakeQuery) {
      const docs = [];
      for (const [key, data] of this.db.store) {
        if (!key.startsWith(`${refOrQuery.coll}/`)) continue;
        if (data[refOrQuery.field] === refOrQuery.value) {
          const id = key.slice(refOrQuery.coll.length + 1);
          docs.push({ id, exists: true, data: () => resolveValue(data) });
          if (refOrQuery.limitN && docs.length >= refOrQuery.limitN) break;
        }
      }
      return { empty: docs.length === 0, docs };
    }
    const data = this.db.store.get(refOrQuery.key);
    return {
      exists: data !== undefined,
      id: refOrQuery.id,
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
    const next = { ...prev };
    for (const [k, v] of Object.entries(data)) {
      if (isFieldValue(v) && v.isEqual(DELETE)) delete next[k];
      else next[k] = resolveValue(v);
    }
    this.db.store.set(ref.key, next);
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
  // Test helpers ---------------------------------------------------------
  getDoc(coll, id) {
    const d = this.store.get(`${coll}/${id}`);
    return d === undefined ? null : resolveValue(d);
  }
  putDoc(coll, id, data) {
    this.store.set(`${coll}/${id}`, resolveValue(data));
  }
}

// ---------------------------------------------------------------------------
// Mock verifier: JWS strings are keys into a canned payload table.
// ---------------------------------------------------------------------------
const MOCK_TXNS = {
  JWS_YEAR_1: {
    transactionId: 'tx-year-1',
    originalTransactionId: 'orig-year-1',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
    environment: 'Production',
  },
  JWS_YEAR_1_RENEWAL: {
    transactionId: 'tx-year-1-renewal',
    originalTransactionId: 'orig-year-1',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: YEAR_MS,
    expiresDate: YEAR_MS + 365 * DAY,
    environment: 'Production',
  },
  JWS_YEAR_LATER: {
    transactionId: 'tx-year-later',
    originalTransactionId: 'orig-year-later',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: LATER_MS,
    environment: 'Production',
  },
  JWS_LIFETIME_1: {
    transactionId: 'tx-life-1',
    originalTransactionId: 'orig-life-1',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.lifetime',
    purchaseDate: NOW,
    expiresDate: undefined,
    environment: 'Production',
  },
  JWS_SANDBOX_YEAR: {
    transactionId: 'tx-sbx-1',
    originalTransactionId: 'orig-sbx-1',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
    environment: 'Sandbox',
  },
  JWS_REVOKED_YEAR: {
    transactionId: 'tx-revoked-1',
    originalTransactionId: 'orig-revoked-1',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
    revocationDate: NOW,
    environment: 'Production',
  },
  JWS_EXPIRED_YEAR: {
    transactionId: 'tx-expired-1',
    originalTransactionId: 'orig-expired-1',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW - 400 * DAY,
    expiresDate: NOW - 30 * DAY,
    environment: 'Production',
  },
  JWS_WRONG_BUNDLE: {
    transactionId: 'tx-wrong-bundle',
    originalTransactionId: 'orig-wrong-bundle',
    bundleId: 'com.evil.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
    environment: 'Production',
  },
  JWS_UNKNOWN_PRODUCT: {
    transactionId: 'tx-unknown-product',
    originalTransactionId: 'orig-unknown-product',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.weekly',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
    environment: 'Production',
  },
};

_iap.setIapVerifierOverrideForTests(async (kind, jws) => {
  if (kind === 'transaction') {
    const p = MOCK_TXNS[jws];
    if (!p) {
      const e = new Error('mock verification failure');
      e.status = 1; // VERIFICATION_FAILURE
      throw e;
    }
    return { ...p };
  }
  if (kind === 'renewal') return { environment: 'Production' };
  throw new Error(`mock verifier: unexpected kind ${kind}`);
});

function notif(type, opts) {
  return {
    notificationType: type,
    subtype: (opts && opts.subtype) || undefined,
    notificationUUID: (opts && opts.uuid) || `uuid-${type}-${Math.random()}`,
    data: {
      environment: (opts && opts.environment) || 'Production',
      bundleId: 'com.sorakanji.app',
      signedTransactionInfo: opts && opts.jws,
      signedRenewalInfo: opts && opts.renewalJws,
    },
  };
}

function premiumOf(db, uid) {
  const doc = db.getDoc('kanji_progress', uid);
  return doc ? doc.premium : undefined;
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
  console.log('A. mergePremiumGrant');
  {
    const ts = (ms) => admin.firestore.Timestamp.fromMillis(ms);
    // No current grant -> new grant wins.
    let m = _iap.mergePremiumGrant(null, 'year', YEAR_MS, 'iap', 'o1', NOW);
    check('A1 no current -> grant', m && m.plan === 'year' && m.until.toMillis() === YEAR_MS);
    // Existing lifetime beats a year grant.
    m = _iap.mergePremiumGrant(
      { plan: 'lifetime', since: ts(NOW), until: null },
      'year',
      YEAR_MS,
      'iap',
      'o2',
      NOW
    );
    check('A2 lifetime beats year', m === null);
    // Existing lifetime beats a lifetime grant too (keep the old one).
    m = _iap.mergePremiumGrant(
      { plan: 'lifetime', since: ts(NOW), until: null },
      'lifetime',
      null,
      'iap',
      'o3',
      NOW
    );
    check('A3 lifetime beats lifetime', m === null);
    // Lifetime grant beats an existing year grant.
    m = _iap.mergePremiumGrant(
      { plan: 'year', since: ts(NOW), until: ts(YEAR_MS) },
      'lifetime',
      null,
      'iap',
      'o4',
      NOW
    );
    check('A4 lifetime grant beats year', m && m.plan === 'lifetime' && m.until === null);
    // Existing year with a LATER until wins.
    m = _iap.mergePremiumGrant(
      { plan: 'year', since: ts(NOW), until: ts(LATER_MS) },
      'year',
      YEAR_MS,
      'iap',
      'o5',
      NOW
    );
    check('A5 later year wins', m === null);
    // Existing year with an EARLIER until loses.
    m = _iap.mergePremiumGrant(
      { plan: 'year', since: ts(NOW), until: ts(YEAR_MS) },
      'year',
      LATER_MS,
      'iap',
      'o6',
      NOW
    );
    check('A6 earlier year loses', m && m.until.toMillis() === LATER_MS);
    // Expired current year loses to a fresh grant.
    m = _iap.mergePremiumGrant(
      { plan: 'year', since: ts(NOW - 400 * DAY), until: ts(NOW - 30 * DAY) },
      'year',
      YEAR_MS,
      'iap',
      'o7',
      NOW
    );
    check('A7 expired current loses', m && m.until.toMillis() === YEAR_MS);
    // A new grant that is already expired never wins.
    m = _iap.mergePremiumGrant(null, 'year', NOW - 1000, 'iap', 'o8', NOW);
    check('A8 expired new grant refused', m === null);
    // Extras are recorded.
    m = _iap.mergePremiumGrant(null, 'lifetime', null, 'iap', 'orig-9', NOW);
    check('A9 source+origTx recorded', m.source === 'iap' && m.origTx === 'orig-9');
  }

  // eslint-disable-next-line no-console
  console.log('B. processVerifiedTransaction');
  {
    const db = new FakeDb();
    // Production year grant.
    let r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_1, 'uid-1');
    check('B1 year granted', r.ok && r.granted && r.plan === 'year' && r.untilMs === YEAR_MS);
    let p = premiumOf(db, 'uid-1');
    check(
      'B2 premium doc written',
      p && p.plan === 'year' && p.until.toMillis() === YEAR_MS && p.source === 'iap' && p.origTx === 'orig-year-1'
    );
    const txnRec = db.getDoc('sk_iap_txns', 'tx-year-1');
    check(
      'B3 txn record written',
      txnRec && txnRec.uid === 'uid-1' && txnRec.environment === 'Production' && txnRec.originalTransactionId === 'orig-year-1'
    );
    // Idempotent replay: same result, no overwrite (since unchanged).
    const sinceBefore = p.since.toMillis();
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_1, 'uid-1');
    check('B4 replay ok', r.ok && r.replay && !r.granted);
    p = premiumOf(db, 'uid-1');
    check('B5 replay does not overwrite', p.since.toMillis() === sinceBefore);
    // Sandbox: recorded, never grants.
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_SANDBOX_YEAR, 'uid-2');
    check('B6 sandbox not ok', !r.ok && r.sandbox);
    check('B7 sandbox no premium', premiumOf(db, 'uid-2') === undefined);
    const sbxRec = db.getDoc('sk_iap_txns', 'tx-sbx-1');
    check('B8 sandbox recorded with env', sbxRec && sbxRec.environment === 'Sandbox');
    // Revoked: recorded, never grants.
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_REVOKED_YEAR, 'uid-3');
    check('B9 revoked not ok', !r.ok && r.revoked);
    check('B10 revoked no premium', premiumOf(db, 'uid-3') === undefined);
    // Expired: recorded, never grants.
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_EXPIRED_YEAR, 'uid-4');
    check('B11 expired not ok', !r.ok && r.expired);
    check('B12 expired no premium', premiumOf(db, 'uid-4') === undefined);
    // Lifetime grant.
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_LIFETIME_1, 'uid-5');
    check('B13 lifetime granted', r.ok && r.plan === 'lifetime' && r.untilMs === null);
    p = premiumOf(db, 'uid-5');
    check('B14 lifetime until null', p && p.plan === 'lifetime' && p.until === null);
    // Bad inputs rejected, nothing written.
    for (const [key, code] of [
      ['JWS_WRONG_BUNDLE', 'IAP_BAD_BUNDLE'],
      ['JWS_UNKNOWN_PRODUCT', 'IAP_BAD_PRODUCT'],
    ]) {
      let threw = null;
      try {
        await _iap.processVerifiedTransaction(db, MOCK_TXNS[key], 'uid-6');
      } catch (e) {
        threw = e;
      }
      check(`B15 ${key} rejected (${code})`, threw && threw.code === code);
    }
    check('B16 bad inputs wrote nothing', premiumOf(db, 'uid-6') === undefined);
    let threw = null;
    try {
      await _iap.processVerifiedTransaction(
        db,
        { ...MOCK_TXNS.JWS_YEAR_1, transactionId: undefined },
        'uid-6'
      );
    } catch (e) {
      threw = e;
    }
    check('B17 missing ids rejected', threw && threw.code === 'IAP_BAD_IDS');
    threw = null;
    try {
      await _iap.processVerifiedTransaction(
        db,
        { ...MOCK_TXNS.JWS_YEAR_1, transactionId: 'tx-noexp', expiresDate: undefined },
        'uid-6'
      );
    } catch (e) {
      threw = e;
    }
    check('B18 year without expiry rejected', threw && threw.code === 'IAP_BAD_EXPIRY');
  }

  // eslint-disable-next-line no-console
  console.log('C. processAppleNotification');
  {
    const db = new FakeDb();
    // Extra mocks with unique chains (one transaction chain per user — a
    // real transaction never belongs to two users).
    MOCK_TXNS.JWS_YEAR_3 = {
      ...MOCK_TXNS.JWS_YEAR_LATER,
      transactionId: 'tx-year-3',
      originalTransactionId: 'orig-year-3',
    };
    MOCK_TXNS.JWS_YEAR_4 = {
      ...MOCK_TXNS.JWS_YEAR_LATER,
      transactionId: 'tx-year-4',
      originalTransactionId: 'orig-year-4',
    };
    MOCK_TXNS.JWS_LIFE_4 = {
      ...MOCK_TXNS.JWS_LIFETIME_1,
      transactionId: 'tx-life-4',
      originalTransactionId: 'orig-life-4',
    };
    MOCK_TXNS.JWS_LIFE_4_REFUND = {
      ...MOCK_TXNS.JWS_LIFE_4,
      revocationDate: NOW,
    };
    MOCK_TXNS.JWS_YEAR_5 = {
      ...MOCK_TXNS.JWS_YEAR_1,
      transactionId: 'tx-year-5',
      originalTransactionId: 'orig-year-5',
    };

    // Seed: uid-1 has an active year grant (orig-year-1), uid-2 a lifetime.
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_1, 'uid-1');
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_LIFETIME_1, 'uid-2');

    // DID_RENEW extends the year grant.
    let o = await _iap.processAppleNotification(
      db,
      notif('DID_RENEW', { uuid: 'n-renew-1', jws: 'JWS_YEAR_1_RENEWAL' })
    );
    check('C1 DID_RENEW granted', o.outcome === 'granted' && o.granted);
    let p = premiumOf(db, 'uid-1');
    check('C2 DID_RENEW extends until', p && p.until.toMillis() === YEAR_MS + 365 * DAY);

    // Dedupe: same notificationUUID again -> duplicate, no change.
    const sinceBefore = p.since.toMillis();
    o = await _iap.processAppleNotification(
      db,
      notif('DID_RENEW', { uuid: 'n-renew-1', jws: 'JWS_YEAR_1_RENEWAL' })
    );
    check('C3 duplicate detected', o.outcome === 'duplicate');
    p = premiumOf(db, 'uid-1');
    check('C4 duplicate changes nothing', p.since.toMillis() === sinceBefore);

    // Log-only types: recorded, no premium change.
    for (const t of ['DID_FAIL_TO_RENEW', 'DID_CHANGE_RENEWAL_STATUS', 'CONSUMPTION_REQUEST']) {
      o = await _iap.processAppleNotification(db, notif(t, { uuid: `n-${t}`, jws: 'JWS_YEAR_1' }));
      check(`C5 ${t} logged`, o.outcome === 'logged');
    }
    check(
      'C6 log-only keeps premium',
      premiumOf(db, 'uid-1') && premiumOf(db, 'uid-1').until.toMillis() === YEAR_MS + 365 * DAY
    );

    // Refund of the ORIGINAL purchase while a renewal is still live:
    // the renewal is a separate paid transaction, so it is re-granted
    // (the user keeps access through the renewal period they paid for).
    o = await _iap.processAppleNotification(
      db,
      notif('REFUND', { uuid: 'n-refund-orig-renewal-live', jws: 'JWS_YEAR_1' })
    );
    check('C7 refund with live renewal re-grants', o.outcome === 'revoked_regranted');
    p = premiumOf(db, 'uid-1');
    check(
      'C8 renewal grant kept',
      p && p.plan === 'year' && p.until.toMillis() === YEAR_MS + 365 * DAY
    );
    const revokedRec = db.getDoc('sk_iap_txns', 'tx-year-1');
    check('C9 revocationDate recorded', revokedRec && revokedRec.revocationDate != null);

    // Plain REFUND flow on a user with no renewal (uid-3).
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_3, 'uid-3');
    o = await _iap.processAppleNotification(
      db,
      notif('REFUND', { uuid: 'n-refund-3', jws: 'JWS_YEAR_3' })
    );
    check('C10 REFUND matching origTx revokes', o.outcome === 'revoked');
    check('C11 uid-3 premium gone', premiumOf(db, 'uid-3') === undefined);
    check('C12 other users untouched', premiumOf(db, 'uid-1') !== undefined);

    // REFUND_REVERSED re-grants (clears the revocation marker).
    o = await _iap.processAppleNotification(
      db,
      notif('REFUND_REVERSED', { uuid: 'n-refund-reversed-3', jws: 'JWS_YEAR_3' })
    );
    check('C13 REFUND_REVERSED re-grants', o.outcome === 'granted' && o.granted);
    check('C14 premium back', premiumOf(db, 'uid-3') !== undefined);
    const unrevokedRec = db.getDoc('sk_iap_txns', 'tx-year-3');
    check('C15 revocation marker cleared', unrevokedRec && unrevokedRec.revocationDate == null);

    // EXPIRED revokes when origTx matches.
    o = await _iap.processAppleNotification(
      db,
      notif('EXPIRED', { uuid: 'n-expired-3', jws: 'JWS_YEAR_3' })
    );
    check('C16 EXPIRED revokes', o.outcome === 'revoked');
    check('C17 premium gone after expiry', premiumOf(db, 'uid-3') === undefined);

    // Revoke skipped when there is no current grant at all.
    o = await _iap.processAppleNotification(
      db,
      notif('GRACE_PERIOD_EXPIRED', { uuid: 'n-grace-3', jws: 'JWS_YEAR_3' })
    );
    check('C18 revoke skipped without grant', o.outcome === 'revoke_skipped');

    // Revoke with another valid grant: uid-4 has year + lifetime; refund the
    // lifetime -> the year grant is re-granted instead of leaving nothing.
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_4, 'uid-4');
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_LIFE_4, 'uid-4');
    check('C19 lifetime active before refund', premiumOf(db, 'uid-4').plan === 'lifetime');
    o = await _iap.processAppleNotification(
      db,
      notif('REFUND', { uuid: 'n-refund-life-4', jws: 'JWS_LIFE_4_REFUND' })
    );
    check('C20 revoke re-grants other purchase', o.outcome === 'revoked_regranted');
    p = premiumOf(db, 'uid-4');
    check(
      'C21 year grant restored',
      p && p.plan === 'year' && p.until.toMillis() === LATER_MS && p.origTx === 'orig-year-4'
    );

    // REFUND hits only the user owning the chain (uid-2's lifetime).
    o = await _iap.processAppleNotification(
      db,
      notif('REFUND', { uuid: 'n-refund-life-2', jws: 'JWS_LIFETIME_1' })
    );
    check('C22 REFUND hits the right user', o.outcome === 'revoked');
    check('C23 uid-2 lifetime revoked', premiumOf(db, 'uid-2') === undefined);
    check('C24 uid-4 untouched', premiumOf(db, 'uid-4').plan === 'year');

    // Unmapped: a transaction nobody ever verified.
    o = await _iap.processAppleNotification(
      db,
      notif('SUBSCRIBED', { uuid: 'n-unmapped', jws: 'JWS_EXPIRED_YEAR' })
    );
    check('C25 unmapped originalTransactionId', o.outcome === 'unmapped');

    // Bad nested JWS -> rejected before any state change.
    const notifsBefore = [...db.store.keys()].filter((k) => k.startsWith('sk_iap_notifs/')).length;
    o = await _iap.processAppleNotification(
      db,
      notif('DID_RENEW', { uuid: 'n-bad-jws', jws: 'JWS_DOES_NOT_EXIST' })
    );
    check('C26 bad nested JWS rejected', o.outcome === 'bad_transaction_jws');
    const notifsAfter = [...db.store.keys()].filter((k) => k.startsWith('sk_iap_notifs/')).length;
    check('C27 bad JWS writes nothing', notifsAfter === notifsBefore);

    // Sandbox SUBSCRIBED never grants (even through notifications).
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_SANDBOX_YEAR, 'uid-9');
    o = await _iap.processAppleNotification(
      db,
      notif('SUBSCRIBED', { uuid: 'n-sbx-sub', environment: 'Sandbox', jws: 'JWS_SANDBOX_YEAR' })
    );
    check('C28 sandbox SUBSCRIBED processed', o.outcome === 'granted');
    check('C29 sandbox notification grants nothing', premiumOf(db, 'uid-9') === undefined);

    // SUBSCRIBED as backup grant: uid-5's year was verified by the client,
    // then SUBSCRIBED arrives again -> replay, no double grant.
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_5, 'uid-5');
    const since5 = premiumOf(db, 'uid-5').since.toMillis();
    o = await _iap.processAppleNotification(
      db,
      notif('SUBSCRIBED', { uuid: 'n-sub-backup', jws: 'JWS_YEAR_5' })
    );
    check('C30 SUBSCRIBED backup is idempotent', o.outcome === 'granted' && o.replay);
    check('C31 no double grant', premiumOf(db, 'uid-5').since.toMillis() === since5);
  }

  // eslint-disable-next-line no-console
  console.log('D. premiumUntilMs (m-43)');
  {
    const sec = 1795000000; // seconds
    const ms = 1795000000000; // same instant in millis
    check('D1 seconds == millis', _premiumUntilMs(sec) === _premiumUntilMs(ms));
    check('D2 seconds converted', _premiumUntilMs(sec) === ms);
    check('D3 null stays null (lifetime)', _premiumUntilMs(null) === null);
    check('D4 undefined -> 0', _premiumUntilMs(undefined) === 0);
    const ts = admin.firestore.Timestamp.fromMillis(ms);
    check('D5 Timestamp -> ms', _premiumUntilMs(ts) === ms);
    check('D6 threshold edge (1e12-1 = seconds)', _premiumUntilMs(999999999999) === 999999999999000);
    check('D7 threshold edge (1e12 = millis)', _premiumUntilMs(1000000000000) === 1000000000000);
  }

  // eslint-disable-next-line no-console
  console.log('E. ORDER_CODE_RE (m-46)');
  {
    const re = _orderCodeRe;
    check('E1 memo match', 'SEVQR SKM5DED3HR'.match(re)[0] === 'SKM5DED3HR');
    check('E2 bare code match', 'SKRVVRXL7A'.match(re)[0] === 'SKRVVRXL7A');
    check('E3 trailing period match', 'SKM5DED3HR.'.match(re)[0] === 'SKM5DED3HR');
    check('E4 11-char code rejected', 'XSKM5DED3HR'.match(re) === null);
    check('E5 9-char suffix rejected', 'SKM5DED3HRX'.match(re) === null);
    check('E6 lowercase rejected', 'skm5ded3hr'.match(re) === null);
  }

  // eslint-disable-next-line no-console
  console.log('F. logVisit throttle (m-41)');
  {
    _logVisitThrottle.resetForTests();
    const ip = '203.0.113.7';
    let throttledAt = -1;
    for (let i = 1; i <= 15; i += 1) {
      if (_logVisitThrottle.logVisitThrottled(ip)) {
        throttledAt = i;
        break;
      }
    }
    check('F1 first 10 pass, 11th throttled', throttledAt === 11);
    check(
      'F2 other IP unaffected',
      _logVisitThrottle.logVisitThrottled('198.51.100.9') === false
    );
    check(
      'F3 X-Forwarded-For first entry used',
      _logVisitThrottle.logVisitClientIp({
        headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' },
      }) === '203.0.113.7'
    );
    check(
      'F4 falls back to req.ip',
      _logVisitThrottle.logVisitClientIp({ headers: {}, ip: '198.51.100.9' }) === '198.51.100.9'
    );
    _logVisitThrottle.resetForTests();
  }

  _iap.setIapVerifierOverrideForTests(null);
  // eslint-disable-next-line no-console
  console.log(`\nALL CHECKS PASSED (${passed} checks)`);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});

'use strict';
/**
 * minor-final-test.js — unit tests for the final minor-fix batch of the
 * 2026-11-21 re-audit (backend part): m-48 IAP replay wrong_account,
 * m-50 appleNotifications throttle, m-51 submitInbox callable.
 * No Firebase emulator, no credentials, no Apple account needed:
 * Firestore is faked in memory and the Apple JWS verifier is mocked.
 *
 * Run:  node test/minor-final-test.js   (from functions/)
 *       npm test                        (runs the whole suite incl. this file)
 *
 * Covers:
 *   G. m-48: replay by another uid -> ok:false + wrongAccount:true, no
 *      Premium for the replaying user, owner's record untouched;
 *      same-uid replay unchanged; first verify unchanged; notification
 *      path maps an inconsistent record to outcome 'wrong_account'.
 *   H. m-50: 60/min/IP pass, 61st throttled (429 + Retry-After: 60) at
 *      both helper and handler level; a valid TEST notification and an
 *      invalid-payload POST on a fresh IP still flow through (400/200);
 *      GET -> 405.
 *   I. m-51: valid report/feedback written with server createdAt, uid
 *      stripped, client createdAt overwritten; JSON body AND no-cors
 *      text/plain rawBody both accepted; invalid payloads -> 400 with a
 *      detail; burst 10/min + 30/hour per IP throttled (200 throttled,
 *      nothing written); GET -> 405.
 *   J. m-51 CORS (coordinator fix): allowed app origins get
 *      Access-Control-Allow-Origin on every response; OPTIONS -> 204;
 *      disallowed origins get no header.
 */

const assert = require('assert');
const admin = require('firebase-admin');
const index = require('../index');
const { _iap, _appleNotifThrottle, _submitInbox } = index;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const YEAR_MS = NOW + 365 * DAY;

// ---------------------------------------------------------------------------
// Fake Firestore (in-memory) — same shape as test/iap-test.js, plus
// collection.add() for the submitInbox tests. FieldValue sentinels are
// resolved: serverTimestamp -> Date.now(), delete() -> key removed.
// ---------------------------------------------------------------------------
const SERVER_TS = admin.firestore.FieldValue.serverTimestamp();
const DELETE = admin.firestore.FieldValue.delete();

function isFieldValue(v) {
  return v instanceof admin.firestore.FieldValue;
}

function resolveValue(v) {
  if (isFieldValue(v)) {
    if (v.isEqual(SERVER_TS)) return Date.now();
    if (v.isEqual(DELETE)) return undefined;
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
  return v;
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
  async add(data) {
    const id = `doc-${this.db.seq + 1}`;
    this.db.seq += 1;
    this.db.store.set(`${this.name}/${id}`, resolveValue(data));
    return { id };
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
    this.seq = 0;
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
  countDocs(coll) {
    let n = 0;
    for (const k of this.store.keys()) if (k.startsWith(`${coll}/`)) n += 1;
    return n;
  }
  firstDoc(coll) {
    for (const [k, v] of this.store) {
      if (k.startsWith(`${coll}/`)) return { id: k.slice(coll.length + 1), data: resolveValue(v) };
    }
    return null;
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
  JWS_YEAR_2: {
    transactionId: 'tx-year-2',
    originalTransactionId: 'orig-year-2',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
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
  JWS_NOTIF_1: {
    transactionId: 'tx-notif-1',
    originalTransactionId: 'orig-shared',
    bundleId: 'com.sorakanji.app',
    productId: 'com.sorakanji.app.premium.year',
    purchaseDate: NOW,
    expiresDate: YEAR_MS,
    environment: 'Production',
  },
};

_iap.setIapVerifierOverrideForTests(async (kind, jws) => {
  if (kind === 'notification') {
    if (jws === 'JWS_TEST_NOTIF') {
      return {
        notificationType: 'TEST',
        notificationUUID: 'uuid-test-1',
        data: { environment: 'Sandbox' },
      };
    }
    const e = new Error('mock verification failure');
    e.status = 1;
    throw e;
  }
  if (kind === 'transaction') {
    const p = MOCK_TXNS[jws];
    if (!p) {
      const e = new Error('mock verification failure');
      e.status = 1;
      throw e;
    }
    return { ...p };
  }
  if (kind === 'renewal') return { environment: 'Production' };
  throw new Error(`mock verifier: unexpected kind ${kind}`);
});

// ---------------------------------------------------------------------------
// Mock req/res for the onRequest handlers.
// ---------------------------------------------------------------------------
function mockReq(opts) {
  const o = opts || {};
  const headers = { 'x-forwarded-for': o.ip || '203.0.113.7' };
  if (o.origin) headers.origin = o.origin;
  return {
    method: o.method || 'POST',
    headers,
    body: o.body === undefined ? null : o.body,
    rawBody: o.rawBody === undefined ? null : o.rawBody,
  };
}

function mockRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.set = (k, v) => {
    res.headers[k] = v;
    return res;
  };
  res.json = (obj) => {
    res.body = obj;
    return res;
  };
  res.send = (b) => {
    res.body = b;
    return res;
  };
  return res;
}

function premiumOf(db, uid) {
  const doc = db.getDoc('kanji_progress', uid);
  return doc ? doc.premium : undefined;
}

function validReportDoc(overrides) {
  return {
    level: 'N5',
    test: 1,
    part: 1,
    qIndex: 3,
    question: '___ です。',
    options: ['A', 'B', 'C', 'D'],
    message: 'Đáp án này có vẻ sai.',
    deviceId: 'dev-123',
    ...(overrides || {}),
  };
}

function validFeedbackDoc(overrides) {
  return {
    text: 'Từ này dịch chưa đúng.',
    ctx: 'N5 Bài 9',
    deviceId: 'dev-123',
    ...(overrides || {}),
  };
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
  console.log('G. m-48 IAP replay wrong_account');
  {
    const db = new FakeDb();
    // First verify by A: unchanged behavior.
    let r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_1, 'uid-A');
    check('G1 first verify by A granted', r.ok && r.granted && !r.wrongAccount);
    const sinceBefore = premiumOf(db, 'uid-A').since.toMillis();
    // Same-uid replay: unchanged behavior (ok:true, no wrongAccount).
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_1, 'uid-A');
    check('G2 same-uid replay ok', r.ok && r.replay && !r.wrongAccount);
    // Replay by B: ok:false + wrongAccount, no Premium for B.
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_1, 'uid-B');
    check('G3 replay by B not ok', !r.ok && r.replay && r.wrongAccount === true);
    check('G4 B gains no premium', premiumOf(db, 'uid-B') === undefined);
    check(
      'G5 A premium untouched (first-verifier-wins)',
      premiumOf(db, 'uid-A').since.toMillis() === sinceBefore
    );
    const txnRec = db.getDoc('sk_iap_txns', 'tx-year-1');
    check('G6 txn record still owned by A', txnRec && txnRec.uid === 'uid-A');
    // B can still verify a DIFFERENT (own) transaction normally.
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_YEAR_2, 'uid-B');
    check('G7 B first verify of own txn granted', r.ok && r.granted && !r.wrongAccount);
    // Lifetime replay by another uid: same guard.
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_LIFETIME_1, 'uid-C');
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_LIFETIME_1, 'uid-D');
    check('G8 lifetime replay by other uid wrongAccount', !r.ok && r.wrongAccount === true);
    check('G9 D gains no premium', premiumOf(db, 'uid-D') === undefined);
    // Sandbox replay by another uid: the guard applies regardless of env.
    await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_SANDBOX_YEAR, 'uid-S1');
    r = await _iap.processVerifiedTransaction(db, MOCK_TXNS.JWS_SANDBOX_YEAR, 'uid-S2');
    check('G10 sandbox replay by other uid wrongAccount', !r.ok && r.wrongAccount === true);

    // Notification path with inconsistent data: the origTx lookup finds
    // uid-A's record, but the notification's own txn record belongs to
    // uid-B -> outcome 'wrong_account', never 'granted', no state change.
    // (Insertion order matters: the fake where() returns the first match,
    // so the uid-A record is seeded first.)
    const db2 = new FakeDb();
    db2.putDoc('sk_iap_txns', 'tx-other-chain', {
      uid: 'uid-A',
      productId: 'com.sorakanji.app.premium.year',
      originalTransactionId: 'orig-shared',
      purchaseDate: NOW,
      expiresDate: YEAR_MS,
      environment: 'Production',
    });
    db2.putDoc('sk_iap_txns', 'tx-notif-1', {
      uid: 'uid-B',
      productId: 'com.sorakanji.app.premium.year',
      originalTransactionId: 'orig-shared',
      purchaseDate: NOW,
      expiresDate: YEAR_MS,
      environment: 'Production',
    });
    const o = await _iap.processAppleNotification(db2, {
      notificationType: 'SUBSCRIBED',
      notificationUUID: 'uuid-wrong-acct',
      data: {
        environment: 'Production',
        bundleId: 'com.sorakanji.app',
        signedTransactionInfo: 'JWS_NOTIF_1',
      },
    });
    check('G11 notification wrong_account outcome', o.outcome === 'wrong_account');
    check(
      'G12 notification wrong_account grants nothing',
      premiumOf(db2, 'uid-A') === undefined && premiumOf(db2, 'uid-B') === undefined
    );
  }

  // eslint-disable-next-line no-console
  console.log('H. m-50 appleNotifications throttle');
  {
    _appleNotifThrottle.resetForTests();
    const ip = '203.0.113.50';
    let throttledAt = -1;
    for (let i = 1; i <= 65; i += 1) {
      if (_appleNotifThrottle.appleNotificationsThrottled(ip)) {
        throttledAt = i;
        break;
      }
    }
    check('H1 first 60 pass, 61st throttled', throttledAt === 61);
    check(
      'H2 other IP unaffected',
      _appleNotifThrottle.appleNotificationsThrottled('198.51.100.50') === false
    );

    // Handler-level flood: 61 garbage POSTs from one IP. The first 60
    // reach the verifier (400 verification_failed — throttle does not
    // block ordinary traffic); the 61st is throttled with 429.
    _appleNotifThrottle.resetForTests();
    const floodIp = '203.0.113.51';
    let firstStatus = null;
    let lastRes = null;
    for (let i = 1; i <= 61; i += 1) {
      const res = mockRes();
      await _appleNotifThrottle.appleNotificationsHandler(
        mockReq({ ip: floodIp, body: { signedPayload: 'JWS_GARBAGE' } }),
        res
      );
      if (i === 1) firstStatus = res.statusCode;
      if (i === 61) lastRes = res;
    }
    check('H3 flood: first POST still verified (400)', firstStatus === 400);
    check(
      'H4 flood: 61st POST throttled with 429',
      lastRes.statusCode === 429 &&
        lastRes.body &&
        lastRes.body.ok === false &&
        lastRes.body.error === 'throttled' &&
        lastRes.headers['Retry-After'] === '60'
    );
    // A valid TEST notification on a fresh IP flows through (200).
    const resTest = mockRes();
    await _appleNotifThrottle.appleNotificationsHandler(
      mockReq({ ip: '203.0.113.52', body: { signedPayload: 'JWS_TEST_NOTIF' } }),
      resTest
    );
    check(
      'H5 valid TEST notification passes throttle (200)',
      resTest.statusCode === 200 && resTest.body && resTest.body.ok === true
    );
    // Garbage payload on a fresh IP: 400 verification_failed, not throttled.
    const resBad = mockRes();
    await _appleNotifThrottle.appleNotificationsHandler(
      mockReq({ ip: '203.0.113.53', body: { signedPayload: 'JWS_GARBAGE' } }),
      resBad
    );
    check(
      'H6 invalid JWS on fresh IP -> 400 verification_failed',
      resBad.statusCode === 400 && resBad.body && resBad.body.error === 'verification_failed'
    );
    // Missing signedPayload -> 400 invalid_payload.
    const resNoPayload = mockRes();
    await _appleNotifThrottle.appleNotificationsHandler(
      mockReq({ ip: '203.0.113.54', body: {} }),
      resNoPayload
    );
    check(
      'H7 missing signedPayload -> 400 invalid_payload',
      resNoPayload.statusCode === 400 &&
        resNoPayload.body &&
        resNoPayload.body.error === 'invalid_payload'
    );
    // Non-POST -> 405.
    const resGet = mockRes();
    await _appleNotifThrottle.appleNotificationsHandler(
      mockReq({ method: 'GET', ip: '203.0.113.55' }),
      resGet
    );
    check(
      'H8 GET -> 405',
      resGet.statusCode === 405 && resGet.body && resGet.body.error === 'method_not_allowed'
    );
    _appleNotifThrottle.resetForTests();
  }

  // eslint-disable-next-line no-console
  console.log('I. m-51 submitInbox');
  {
    const db = new FakeDb();
    _submitInbox.setSubmitInboxDbOverrideForTests(db);
    _submitInbox.resetForTests();

    // Valid report via parsed JSON body (application/json caller).
    const t0 = Date.now();
    let res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.60', body: { kind: 'report', doc: validReportDoc() } }),
      res
    );
    check('I1 valid report -> 200 {ok:true, id}', res.statusCode === 200 && res.body.ok === true && typeof res.body.id === 'string');
    const report = db.firstDoc('sk_reports');
    check(
      'I2 report stored with all fields',
      report &&
        report.data.level === 'N5' &&
        report.data.qIndex === 3 &&
        report.data.message === 'Đáp án này có vẻ sai.' &&
        Array.isArray(report.data.options) &&
        report.data.options.length === 4
    );
    check(
      'I3 createdAt stamped server-side',
      report &&
        typeof report.data.createdAt === 'number' &&
        report.data.createdAt >= t0 &&
        report.data.createdAt <= Date.now()
    );

    // Client-sent createdAt is overwritten; client-sent uid is stripped.
    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({
        ip: '203.0.113.61',
        body: {
          kind: 'report',
          doc: validReportDoc({ createdAt: 12345, uid: 'uid-evil' }),
        },
      }),
      res
    );
    check('I4 report with uid+createdAt accepted', res.statusCode === 200 && res.body.ok === true);
    const report2 = db.getDoc('sk_reports', res.body.id);
    check(
      'I5 client createdAt overwritten (anti-backdate)',
      report2 && report2.createdAt !== 12345 && report2.createdAt >= t0
    );
    check('I6 client uid stripped', report2 && !('uid' in report2));

    // Valid feedback.
    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.62', body: { kind: 'feedback', doc: validFeedbackDoc() } }),
      res
    );
    check('I7 valid feedback -> 200 {ok:true, id}', res.statusCode === 200 && res.body.ok === true);
    const fb = db.getDoc('sk_feedback', res.body.id);
    check(
      'I8 feedback stored in sk_feedback',
      fb && fb.text === 'Từ này dịch chưa đúng.' && fb.ctx === 'N5 Bài 9'
    );

    // No-cors browser path: text/plain body arrives via rawBody only.
    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({
        ip: '203.0.113.63',
        body: {},
        rawBody: Buffer.from(
          JSON.stringify({ kind: 'feedback', doc: validFeedbackDoc({ text: 'Qua rawBody.' }) }),
          'utf8'
        ),
      }),
      res
    );
    check('I9 rawBody (no-cors text/plain) accepted', res.statusCode === 200 && res.body.ok === true);
    const fbRaw = db.getDoc('sk_feedback', res.body.id);
    check('I10 rawBody doc stored', fbRaw && fbRaw.text === 'Qua rawBody.');

    // Invalid payloads -> 400 {ok:false, error:'invalid', detail}.
    const invalidCases = [
      ['missing message', 'report', validReportDoc({ message: undefined })],
      ['message too long', 'report', validReportDoc({ message: 'x'.repeat(2001) })],
      ['question empty', 'report', validReportDoc({ question: '' })],
      ['question too long', 'report', validReportDoc({ question: 'x'.repeat(10001) })],
      ['qIndex negative', 'report', validReportDoc({ qIndex: -1 })],
      ['qIndex non-integer', 'report', validReportDoc({ qIndex: 1.5 })],
      ['options empty', 'report', validReportDoc({ options: [] })],
      ['options too many', 'report', validReportDoc({ options: new Array(11).fill('x') })],
      ['level too long', 'report', validReportDoc({ level: 'N5-EXTRA-LONG' })],
      ['deviceId empty', 'report', validReportDoc({ deviceId: '' })],
      ['missing test', 'report', validReportDoc({ test: undefined })],
      ['feedback text empty', 'feedback', validFeedbackDoc({ text: '' })],
      ['feedback text too long', 'feedback', validFeedbackDoc({ text: 'x'.repeat(2001) })],
      ['feedback ctx too long', 'feedback', validFeedbackDoc({ ctx: 'x'.repeat(501) })],
      ['feedback missing deviceId', 'feedback', validFeedbackDoc({ deviceId: undefined })],
      ['bad kind', 'spam', validReportDoc()],
      ['doc missing', 'report', undefined],
      ['doc not an object', 'report', 'not-an-object'],
    ];
    let invalidIp = 70;
    for (const [name, kind, doc] of invalidCases) {
      invalidIp += 1;
      const r2 = mockRes();
      // JSON.stringify drops undefined values, so build the body plainly.
      const body = { kind };
      if (doc !== undefined) body.doc = doc;
      await _submitInbox.submitInboxHandler(
        mockReq({ ip: `203.0.113.${invalidIp}`, body }),
        r2
      );
      check(
        `I11 invalid: ${name} -> 400`,
        r2.statusCode === 400 &&
          r2.body &&
          r2.body.ok === false &&
          r2.body.error === 'invalid' &&
          typeof r2.body.detail === 'string' &&
          r2.body.detail.length > 0
      );
    }
    // Non-JSON rawBody -> 400.
    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.99', body: {}, rawBody: Buffer.from('not json', 'utf8') }),
      res
    );
    check(
      'I12 non-JSON body -> 400 invalid',
      res.statusCode === 400 && res.body && res.body.error === 'invalid'
    );
    // Method GET -> 405.
    res = mockRes();
    await _submitInbox.submitInboxHandler(mockReq({ method: 'GET', ip: '203.0.113.100' }), res);
    check(
      'I13 GET -> 405',
      res.statusCode === 405 && res.body && res.body.error === 'method_not_allowed'
    );

    // Burst throttle via the handler: 11 valid reports from one IP —
    // first 10 written, 11th throttled (200, nothing written).
    _submitInbox.resetForTests();
    const burstIp = '203.0.113.110';
    const before = db.countDocs('sk_reports');
    let okCount = 0;
    let lastBurst = null;
    for (let i = 1; i <= 11; i += 1) {
      const r3 = mockRes();
      await _submitInbox.submitInboxHandler(
        mockReq({ ip: burstIp, body: { kind: 'report', doc: validReportDoc() } }),
        r3
      );
      if (r3.body && r3.body.ok === true) okCount += 1;
      if (i === 11) lastBurst = r3;
    }
    check('I14 burst: first 10 reports written', okCount === 10);
    check(
      'I15 burst: 11th throttled (200 {ok:false, error:throttled})',
      lastBurst.statusCode === 200 &&
        lastBurst.body &&
        lastBurst.body.ok === false &&
        lastBurst.body.error === 'throttled'
    );
    check('I16 throttled POST writes nothing', db.countDocs('sk_reports') === before + 10);
    // Another IP is unaffected by the burst.
    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.111', body: { kind: 'report', doc: validReportDoc() } }),
      res
    );
    check('I17 other IP unaffected after burst', res.statusCode === 200 && res.body.ok === true);

    // Hour limit via the helper with simulated time: 30 spread over 3
    // minutes pass, the 31st (fresh minute, same hour) is throttled, and
    // the next hour resets.
    _submitInbox.resetForTests();
    const hourIp = '203.0.113.120';
    const h0 = Date.now();
    let hourPass = 0;
    for (let m = 0; m < 3; m += 1) {
      for (let i = 0; i < 10; i += 1) {
        if (!_submitInbox.submitInboxThrottled(hourIp, h0 + m * 61 * 1000)) hourPass += 1;
      }
    }
    check('I18 30/hour spread over minutes all pass', hourPass === 30);
    check(
      'I19 31st in the hour throttled (minute window fresh)',
      _submitInbox.submitInboxThrottled(hourIp, h0 + 3 * 61 * 1000) === true
    );
    check(
      'I20 next hour resets',
      _submitInbox.submitInboxThrottled(hourIp, h0 + 3601 * 1000) === false
    );

    _submitInbox.setSubmitInboxDbOverrideForTests(null);
    _submitInbox.resetForTests();
  }

  // J. m-51 CORS (coordinator fix): the app must READ the response (ok vs
  // throttled vs invalid drives the UI), so allowed origins get
  // Access-Control-Allow-Origin on every response and OPTIONS gets 204.
  console.log('J. m-51 submitInbox CORS');
  {
    const db = new FakeDb();
    _submitInbox.setSubmitInboxDbOverrideForTests(db);
    _submitInbox.resetForTests();

    let res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.130', origin: 'https://sorakanji.com', body: { kind: 'report', doc: validReportDoc() } }),
      res
    );
    check('J1 allowed origin POST success carries Allow-Origin', res.statusCode === 200 && res.body.ok === true && res.headers['Access-Control-Allow-Origin'] === 'https://sorakanji.com');

    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.131', origin: 'https://donghung94.github.io', body: { kind: 'feedback', doc: validFeedbackDoc() } }),
      res
    );
    check('J2 github.io origin allowed', res.statusCode === 200 && res.headers['Access-Control-Allow-Origin'] === 'https://donghung94.github.io');

    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.132', origin: 'https://evil.example.com', body: { kind: 'report', doc: validReportDoc() } }),
      res
    );
    check('J3 disallowed origin gets NO Allow-Origin (write still happens — CORS is not auth)', res.statusCode === 200 && !('Access-Control-Allow-Origin' in res.headers));

    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ method: 'OPTIONS', ip: '203.0.113.133', origin: 'https://sorakanji.com' }),
      res
    );
    check('J4 OPTIONS preflight allowed origin -> 204 + methods/headers', res.statusCode === 204 && res.headers['Access-Control-Allow-Origin'] === 'https://sorakanji.com' && res.headers['Access-Control-Allow-Methods'] === 'POST, OPTIONS' && res.headers['Access-Control-Allow-Headers'] === 'Content-Type');

    // Throttled + invalid responses must ALSO carry the header, or the
    // browser cannot read the throttled/invalid body.
    _submitInbox.resetForTests();
    const floodIp = '203.0.113.134';
    for (let i = 0; i < 11; i += 1) {
      res = mockRes();
      await _submitInbox.submitInboxHandler(
        mockReq({ ip: floodIp, origin: 'https://sorakanji.com', body: { kind: 'report', doc: validReportDoc() } }),
        res
      );
    }
    check('J5 throttled response carries Allow-Origin', res.statusCode === 200 && res.body.error === 'throttled' && res.headers['Access-Control-Allow-Origin'] === 'https://sorakanji.com');

    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ ip: '203.0.113.135', origin: 'https://sorakanji.com', body: { kind: 'nope', doc: {} } }),
      res
    );
    check('J6 invalid 400 carries Allow-Origin', res.statusCode === 400 && res.headers['Access-Control-Allow-Origin'] === 'https://sorakanji.com');

    res = mockRes();
    await _submitInbox.submitInboxHandler(
      mockReq({ method: 'GET', ip: '203.0.113.136', origin: 'https://sorakanji.com' }),
      res
    );
    check('J7 GET 405 carries Allow-Origin', res.statusCode === 405 && res.headers['Access-Control-Allow-Origin'] === 'https://sorakanji.com');

    _submitInbox.setSubmitInboxDbOverrideForTests(null);
    _submitInbox.resetForTests();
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

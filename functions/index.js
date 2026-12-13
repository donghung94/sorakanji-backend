'use strict';
/**
 * index.js — Firebase Functions entry point.
 *
 * Two callable functions (same lesson JSON schema, different translate path):
 *
 *   makeLessonFromVideo     (gen 2) — paid path: Cloud Translation API,
 *                             needs Blaze + Translation API enabled (DEPLOY.md).
 *   makeLessonFromVideoFree (gen 1) — FREE path: unofficial Google Translate
 *                             web endpoint, no billing, runs on the Spark plan
 *                             (DEPLOY.md "Đường FREE"). Temporary: the free
 *                             endpoint is rate-limited aggressively and can
 *                             break at any time; a lesson is still returned
 *                             with vi: null + meta.translationStatus when
 *                             translation fails — never a fabricated translation.
 *
 * Both take:  call: { url } or { videoId }
 *        gen 2 also accepts { videoId, captions, title?, captionSource? } —
 *        client-supplied json3 from the native app (fetched on the user's
 *        phone); skips the server-side caption fetch + Gemini entirely.
 *        Invalid captions -> invalid-argument (400).
 *        returns: lesson JSON { videoId, title, durationSec, source, lines, meta }
 *        throws (Vietnamese messages, the app shows them as-is):
 *     invalid-argument   — link/ID sai định dạng
 *     not-found          — video không phát được (xóa / riêng tư / giới hạn tuổi)
 *     failed-precondition— video không có phụ đề tiếng Nhật
 *     unavailable        — không gọi được YouTube / không dịch được (tạm thời)
 *     internal           — lỗi khác
 *
 * Auth / paid-tier gate (M-13, enforced since 2026-11-21; M-17 fix):
 *   Both functions require auth (request.auth / context.auth) and then
 *   enforceLessonGate() BEFORE calling buildLesson / buildLessonFree:
 *   Premium (kanji_progress/{uid}.premium, still valid) creates unlimited
 *   videos; a free user may create at most 1 video, counted from the
 *   SERVER-OWNED counter sk_video_quotas/{uid}.createdCount (lifetime
 *   cap — deleting a video does NOT reopen the slot; see M-17 note in
 *   the gate section below). A video already in the sv_lessons cache
 *   costs no quota and is always allowed. The gate NEVER trusts any
 *   /sync/* doc (owner-writable, M-17 bypass).
 *   Never gate on users/{uid}.premium — stale path, and /users rules are
 *   unsafe (M-16).
 *
 * Deploy: see DEPLOY.md. Region asia-northeast1 (Tokyo), 1 GiB memory
 * (kuromoji dictionary), 300 s timeout (translation of long videos).
 *
 * NOTE on firebase-functions version: this file uses BOTH the v2 API (gen 2)
 * and the v1 API (gen 1). firebase-functions v6 removed the v1 API, so the
 * project pins firebase-functions ^5.1.1 (last version with both). Do NOT
 * upgrade to v6 without replacing the gen-1 export.
 */

const admin = require('firebase-admin');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const functionsV1 = require('firebase-functions/v1');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { defineSecret, defineString } = require('firebase-functions/params');
const {
  SignedDataVerifier,
  Environment,
  VerificationStatus,
} = require('@apple/app-store-server-library');
const { buildLesson, buildLessonFree, InputError } = require('./src/pipeline');
const { VideoIdError, extractVideoId } = require('./src/videoId');
const { CaptionError } = require('./src/captions');
const { expectedPrice, expectedTkPrice, toMillis } = require('./src/pricing');
const { COLLECTION: SV_LESSONS_COLLECTION, CACHE_VERSION } = require('./src/lesson-cache');

// Gemini API key (Secret Manager) — powers the Gemini transcription fallback
// in src/gemini.js. Set with: firebase functions:secrets:set GEMINI_API_KEY
// Without it the fallback is skipped and caption failures surface as before.
const geminiApiKey = defineSecret('GEMINI_API_KEY');

// Activation secret (Secret Manager) — shared secret the email-watch cron
// sends when it has confirmed a bank transfer. Set with:
//   firebase functions:secrets:set PAY_ACTIVATION_SECRET
// Same value is kept in the repo-root .activation-secret (gitignored) for
// the cron. NEVER log this value.
const payActivationSecret = defineSecret('PAY_ACTIVATION_SECRET');

// SePay webhook key (Secret Manager) — API Key SePay sends as
// `Authorization: Apikey <key>` on every webhook delivery. Set with:
//   firebase functions:secrets:set SEPAY_WEBHOOK_KEY
// Same value is kept in the repo-root .sepay-webhook-key (gitignored) so
// the owner can paste it into the SePay dashboard webhook config.
// NEVER log this value.
const sepayWebhookKey = defineSecret('SEPAY_WEBHOOK_KEY');

// App Store Connect API private key (Secret Manager) — used ONLY by the
// Tokutei verifyApplePurchase callable to mint App Store Server API JWTs
// (key ID 79GG7FGR7A). Set with:
//   firebase functions:secrets:set APPLE_API_PRIVATE_KEY
// NEVER log this value.
const appleApiPrivateKey = defineSecret('APPLE_API_PRIVATE_KEY');

admin.initializeApp();

/** Shared error mapping: pipeline errors -> callable HttpsError (both gens). */
function mapLessonError(err, logTag) {
  if (err instanceof VideoIdError || err instanceof InputError) {
    return new HttpsError('invalid-argument', err.message);
  }
  if (err instanceof CaptionError) {
    if (err.code === 'VIDEO_UNAVAILABLE') return new HttpsError('not-found', err.message);
    if (err.code === 'NO_CAPTIONS') return new HttpsError('failed-precondition', err.message);
    return new HttpsError('unavailable', err.message);
  }
  // eslint-disable-next-line no-console
  console.error(`[${logTag}]`, err);
  return new HttpsError('internal', 'Lỗi máy chủ khi xử lý video. Thử lại sau ít phút.');
}

// ---------------------------------------------------------------------------
// Lesson gate (M-13, 2026-11-21; M-17 fix) — auth + Premium + free
// 1-video allowance, counted from a SERVER-OWNED counter.
//
// M-17: the old gate counted live videos from kanji_progress/{uid}/sync/videos,
// a doc the owner can delete/edit (rules /sync/{docId} allow owner write
// incl. delete), so a free user could delete the doc and create unlimited
// videos, burning real Translation/Gemini quota. The gate now NEVER trusts
// any /sync/* doc. Counting source:
//   sk_video_quotas/{uid}  { createdCount, updatedAt }
// a top-level collection with NO match rule in firestore.rules (like
// sk_iap_txns / sv_lessons) -> client read/write denied by default; only
// this backend (Admin SDK) writes it.
//
// Rules:
//   1. auth required — no request.auth/context.auth -> 'unauthenticated'.
//   2. Premium (kanji_progress/{uid}.premium, still valid) -> unlimited.
//   3. Free user, video already in the sv_lessons cache (valid entry,
//      same validity rules as getCachedLesson) and NOT a refresh ->
//      allowed, costs no quota, no reservation.
//   4. Free user otherwise -> at most FREE_VIDEO_LIMIT videos, LIFETIME
//      cap: the counter counts videos ever created, so deleting a video
//      does NOT reopen the slot. (Behaviour change vs the old live-count:
//      "delete reopens the slot" cannot be kept server-side without a
//      trusted delete signal — the client never tells the server about
//      deletes except through the untrusted /sync doc. A delete-notify
//      callable would need a client change; see REPORT.md.)
//
// Race: two simultaneous creates from one free account must not both pass.
// The gate RESERVES the slot inside a Firestore transaction (read
// createdCount + increment, atomically) BEFORE the build starts. The
// caller releases the reservation when the build fails (releaseLessonQuota)
// or when the build turns out to be a cache hit after all (another user
// cached the video between the gate check and the build). If the function
// crashes/times out between reserve and release, the slot stays consumed
// (fail-closed: quota is protected, the user loses one free slot —
// residual risk, see REPORT.md).
// Premium shape: { plan, since, until }; until == null means lifetime.
// NOTE: never gate on users/{uid}.premium — stale path, and /users rules
// are unsafe (M-16).
// ---------------------------------------------------------------------------
const FREE_VIDEO_LIMIT = 1;
/** Server-owned quota counters. NO rules match this collection: client
 *  access is denied by default; only the Admin SDK (this backend) reads
 *  and writes it. Same posture as sk_iap_txns / sv_lessons. */
const VIDEO_QUOTA_COLLECTION = 'sk_video_quotas';

/** Premium `until` -> ms since epoch, or null for lifetime (until == null).
 *  Numbers follow the m-43 client rule (mobile L5866 / web L11322, unified
 *  2026-11-21): a number < 1e12 is SECONDS (x1000), >= 1e12 is millis.
 *  The backend used to treat every number as millis — a seconds value
 *  (e.g. an Apple expiresDate stored as seconds) would read as 1970 and
 *  wrongly report the premium expired. */
function premiumUntilMs(until) {
  if (until === null) return null; // lifetime (until explicitly null)
  if (until === undefined) return 0; // malformed premium (no until) -> not valid
  if (typeof until.toMillis === 'function') return until.toMillis();
  if (typeof until === 'number') return until < 1e12 ? until * 1000 : until;
  if (typeof until === 'string') {
    const ms = Date.parse(until);
    return Number.isNaN(ms) ? 0 : ms;
  }
  if (typeof until.seconds === 'number') return until.seconds * 1000;
  return 0;
}

function isPremiumActive(premium) {
  if (!premium || typeof premium !== 'object') return false;
  const untilMs = premiumUntilMs(premium.until);
  if (untilMs == null) return true; // lifetime (until === null)
  return untilMs > Date.now();
}

/** Live (non-tombstoned) entries in the user's "Video tôi tạo" list.
 *  LEGACY (M-17): kept only for the test export — the gate no longer uses
 *  it. The /sync/videos doc is owner-writable, so it must never gate
 *  anything. */
function countLiveVideos(videosDoc) {
  if (!videosDoc || typeof videosDoc !== 'object') return 0;
  const data =
    videosDoc.data && typeof videosDoc.data === 'object' ? videosDoc.data : videosDoc;
  const mine = Array.isArray(data.mine) ? data.mine : [];
  const removed = data.removed && typeof data.removed === 'object' ? data.removed : {};
  let n = 0;
  for (const e of mine) {
    if (!e || !e.id) continue;
    const createdAt = typeof e.createdAt === 'number' ? e.createdAt : 0;
    if (removed[e.id] && removed[e.id] > createdAt) continue; // deleted after last create
    n += 1;
  }
  return n;
}

/** True when the video already has a usable lesson in the sv_lessons
 *  cache — same validity rules as getCachedLesson (lesson-cache.js):
 *  current CACHE_VERSION, a lesson with at least one line. A cached video
 *  costs no quota, so the gate lets it through without a reservation.
 *  Any read error -> treated as a miss (fail-closed on quota, the build
 *  then reserves normally). */
async function isCachedLesson(db, videoId) {
  if (!videoId) return false;
  try {
    const snap = await db.collection(SV_LESSONS_COLLECTION).doc(videoId).get();
    if (!snap.exists) return false;
    const data = snap.data();
    return !!(
      data &&
      data.version === CACHE_VERSION &&
      data.lesson &&
      Array.isArray(data.lesson.lines) &&
      data.lesson.lines.length > 0
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[lesson-gate] cache check failed for', videoId, '-', err.message);
    return false;
  }
}

/** Throws HttpsErrorCtor('unauthenticated'|'permission-denied') when the
 *  user may not create another lesson; resolves to { counted: boolean }
 *  when allowed. `counted === true` means the gate RESERVED one quota
 *  slot in a transaction (free user, non-cached video) — the caller MUST
 *  release it via releaseLessonQuota() if the build fails, or if the
 *  build turns out to be a cache hit after all.
 *  opts: { videoId?: string, refresh?: boolean } — a refresh rebuilds
 *  even when cached, so it always reserves. */
async function enforceLessonGate(db, uid, HttpsErrorCtor, opts = {}) {
  const progressSnap = await db.collection('kanji_progress').doc(uid).get();
  const premium = progressSnap.exists ? progressSnap.data().premium : null;
  if (isPremiumActive(premium)) return { counted: false };
  // Cache hit costs no quota — allow without touching the counter.
  if (opts.videoId && !opts.refresh && (await isCachedLesson(db, opts.videoId))) {
    return { counted: false };
  }
  // Reserve one slot atomically: check-then-increment inside a
  // transaction, so two simultaneous creates cannot both pass.
  const quotaRef = db.collection(VIDEO_QUOTA_COLLECTION).doc(uid);
  let reserved = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(quotaRef);
    const created = snap.exists && typeof snap.data().createdCount === 'number'
      ? snap.data().createdCount
      : 0;
    if (created >= FREE_VIDEO_LIMIT) return; // deny: no slot left
    tx.set(
      quotaRef,
      { createdCount: created + 1, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    reserved = true;
  });
  if (!reserved) {
    throw new HttpsErrorCtor(
      'permission-denied',
      'Bạn đã dùng hết 1 video miễn phí. Nâng cấp Premium để tạo thêm video.'
    );
  }
  return { counted: true };
}

/** Release one reserved quota slot (build failed, or the build turned out
 *  to be a cache hit). Transactional decrement, floored at 0. Never
 *  throws to the caller — a failed release only logs (the slot stays
 *  consumed; fail-closed on quota). */
async function releaseLessonQuota(db, uid) {
  try {
    const quotaRef = db.collection(VIDEO_QUOTA_COLLECTION).doc(uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quotaRef);
      const created = snap.exists && typeof snap.data().createdCount === 'number'
        ? snap.data().createdCount
        : 0;
      if (created <= 0) return;
      tx.set(
        quotaRef,
        { createdCount: created - 1, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
        { merge: true }
      );
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[lesson-gate] quota release failed for', uid, '-', err.message);
  }
}

/** Resolve the YouTube videoId from a callable payload for the gate's
 *  cache check. Returns null on invalid input (the gate then treats the
 *  request as uncached and reserves normally; buildLesson still throws
 *  invalid-argument as before, so error precedence is unchanged). */
function resolveGateVideoId(data) {
  try {
    const raw = (data && (data.videoId || data.url)) || '';
    return extractVideoId(String(raw));
  } catch (err) {
    return null;
  }
}

exports.makeLessonFromVideo = onCall(
  {
    region: 'asia-northeast1',
    memory: '1GiB',
    timeoutSeconds: 300,
    minInstances: 0,
    maxInstances: 10,
    secrets: [geminiApiKey],
  },
  async (request) => {
    const data = request.data || {};
    // M-13/M-17: auth + Premium / free-1-video gate (before any quota
    // burn). The gate reserves a quota slot for free non-cached creates;
    // release it when the build fails or turns out to be a cache hit.
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Cần đăng nhập để tạo bài từ video.');
    }
    const gate = await enforceLessonGate(admin.firestore(), request.auth.uid, HttpsError, {
      videoId: resolveGateVideoId(data),
      refresh: !!data.refresh,
    });
    try {
      const lesson = await buildLesson({
        url: data.url,
        videoId: data.videoId,
        refresh: data.refresh,
        captions: data.captions,
        title: data.title,
        captionSource: data.captionSource,
        createdBy: request.auth.uid,
      });
      // Another user cached this video between the gate check and the
      // build — no quota was burned, so give the slot back.
      if (gate.counted && lesson && lesson.meta && lesson.meta.fromCache) {
        await releaseLessonQuota(admin.firestore(), request.auth.uid);
      }
      return lesson;
    } catch (err) {
      if (gate.counted) await releaseLessonQuota(admin.firestore(), request.auth.uid);
      throw mapLessonError(err, 'makeLessonFromVideo');
    }
  }
);

// ---------------------------------------------------------------------------
// FREE path (gen 1 — runs on the Spark plan, no Blaze, no billing).
// Same pipeline as makeLessonFromVideo, but translation goes through the
// unofficial free Google Translate endpoint (src/translate-free.js).
// Deploy ONLY this function on Spark:
//   firebase deploy --only functions:makeLessonFromVideoFree
// (deploying the whole codebase on Spark fails: the gen-2 function above
// requires Blaze.) See DEPLOY.md "Đường FREE (tạm thời)".
// ---------------------------------------------------------------------------
exports.makeLessonFromVideoFree = functionsV1
  .region('asia-northeast1')
  .runWith({ memory: '1GB', timeoutSeconds: 300, minInstances: 0, maxInstances: 10, secrets: ['GEMINI_API_KEY'] })
  .https.onCall(async (data, context) => {
    const input = data || {};
    // M-13/M-17: auth + Premium / free-1-video gate (before any quota
    // burn). The gate reserves a quota slot for free non-cached creates;
    // release it when the build fails or turns out to be a cache hit.
    if (!context.auth) {
      throw new functionsV1.https.HttpsError('unauthenticated', 'Cần đăng nhập để tạo bài từ video.');
    }
    const gate = await enforceLessonGate(admin.firestore(), context.auth.uid, functionsV1.https.HttpsError, {
      videoId: resolveGateVideoId(input),
      refresh: !!input.refresh,
    });
    try {
      const lesson = await buildLessonFree({
        url: input.url,
        videoId: input.videoId,
        refresh: input.refresh,
        createdBy: context.auth.uid,
      });
      // Another user cached this video between the gate check and the
      // build — no quota was burned, so give the slot back.
      if (gate.counted && lesson && lesson.meta && lesson.meta.fromCache) {
        await releaseLessonQuota(admin.firestore(), context.auth.uid);
      }
      return lesson;
    } catch (err) {
      if (gate.counted) await releaseLessonQuota(admin.firestore(), context.auth.uid);
      throw mapLessonError(err, 'makeLessonFromVideoFree');
    }
  });

// ---------------------------------------------------------------------------
// Shared order activation (used by activatePremium + sepayWebhook).
//
// Runs one Firestore transaction: flip a pending sk_orders/{code} doc to
// paid and grant premium at kanji_progress/{uid}.premium. Idempotent: an
// already-paid order returns 'already_paid' without touching anything.
//
// Returns { outcome, uid?, plan? } where outcome is one of:
//   'activated' | 'already_paid' | 'order_not_found' |
//   'amount_mismatch' | 'invalid_amount' | 'invalid_state'
// 'invalid_amount': order.amount không khớp bảng giá tại thời điểm tạo đơn
//   (src/pricing.js) — đơn tự khai giá rẻ không được kích hoạt (vá B-1).
// `extra` (optional) adds fields to the order update (e.g. SePay ids).
// Throws on Firestore errors (callers map to 500).
// ---------------------------------------------------------------------------
async function activateOrder(db, { code, amount, ref, date, extra }) {
  const orderRef = db.collection('sk_orders').doc(code);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return { outcome: 'order_not_found' };
    const order = snap.data();

    if (order.status === 'paid') {
      return { outcome: 'already_paid', uid: order.uid, plan: order.package };
    }
    if (order.status !== 'pending') {
      return { outcome: 'invalid_state' };
    }
    if (order.amount !== amount) {
      return { outcome: 'amount_mismatch' };
    }
    if (order.package !== 'month' && order.package !== 'year' && order.package !== 'lifetime') {
      return { outcome: 'invalid_state' };
    }
    if (typeof order.uid !== 'string' || !order.uid) {
      return { outcome: 'invalid_state' };
    }
    // B-1: order.amount phải khớp bảng giá tại thời điểm tạo đơn — nếu không,
    // đơn tự khai giá rẻ (vd Lifetime 1.000đ) vẫn kích hoạt được Premium.
    // createdAt thiếu/không parse được thì dùng thời điểm hiện tại.
    const createdMs = toMillis(order.createdAt) ?? Date.now();
    if (order.amount !== expectedPrice(order.package, createdMs)) {
      return { outcome: 'invalid_amount' };
    }

    const now = admin.firestore.Timestamp.now();
    let until = null;
    if (order.package === 'month') {
      const untilDate = now.toDate();
      untilDate.setMonth(untilDate.getMonth() + 1);
      until = admin.firestore.Timestamp.fromDate(untilDate);
    } else if (order.package === 'year') {
      const untilDate = now.toDate();
      untilDate.setMonth(untilDate.getMonth() + 12);
      until = admin.firestore.Timestamp.fromDate(untilDate);
    }

    // ALL READS BEFORE ALL WRITES (Firestore transaction rule) — FIX
    // 2026-12-02: bản chạy từ 2026-11-26 đọc progressRef SAU tx.update ở
    // trên, khiến MỌI lần kích hoạt qua sepayWebhook chết với lỗi
    // "transactions require all reads to be executed before all writes"
    // (HTTP 500 cả 3 lần SePay gửi; vd đơn SKLKUCRZAR 2026-12-01 phải mở
    // tay). Đọc tiến độ TRƯỚC, ghi sau.
    // createdAt (added 2026-11-18, admin stats dashboard): stamp the account
    // creation time ONLY when this is the first time the progress doc is
    // created. The sync module only creates the doc when it does not exist,
    // so without this a user whose doc was first created here (Premium
    // activation before first sync) would never get createdAt. Existing
    // docs keep their createdAt untouched (merge + conditional write).
    const progressRef = db.collection('kanji_progress').doc(order.uid);
    const progressSnap = await tx.get(progressRef);
    // Merge rule (no downgrade — mirror appleVerifyPurchase, 2026-11-26):
    // đơn mới không được hạ cấp Premium đang có (vd khách đang Trọn đời
    // hoặc Năm còn hạn xa hơn mua thêm Tháng). Đơn vẫn ghi paid (đã nhận
    // tiền); chỉ phần ghi premium là giữ nguyên khi gói cũ thắng.
    // premium === true (dạng legacy) được coi là Trọn đời.
    const curRaw = progressSnap.exists ? progressSnap.data().premium : null;
    const curPremium =
      curRaw === true ? { plan: 'lifetime', until: null } : curRaw;
    const untilMs = until === null ? null : until.toMillis();
    const merged = mergePremiumGrant(
      curPremium, order.package, untilMs, 'sepay', code, now.toMillis()
    );

    tx.update(orderRef, {
      status: 'paid',
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
      ref: ref ?? null,
      transferDate: date ?? null,
      ...(extra || {}),
    });
    const progressData = {};
    if (merged) progressData.premium = merged;
    if (!progressSnap.exists) {
      progressData.createdAt = admin.firestore.FieldValue.serverTimestamp();
    }
    if (Object.keys(progressData).length > 0) {
      tx.set(progressRef, progressData, { merge: true });
    }

    return { outcome: 'activated', uid: order.uid, plan: order.package };
  });
}

// ---------------------------------------------------------------------------
// TOKUTEI order activation — nhánh song song của activateOrder cho app
// Tokutei (gộp vào production 2026-12-02; trước đó bản production KHÔNG có
// nhánh này nên đơn TK không bao giờ tự kích hoạt — vd TKD1ZCQFHG
// 2026-12-02 phải mở tay).
//
// Đơn nằm ở tk_orders/{code}, mã "TK" + 8 [A-Z0-9] (tiền tố TK phân biệt
// với đơn "SK" của Sora trong cùng nội dung chuyển khoản "SEVQR <code>").
// Tokutei chỉ có 1 gói 'lifetime' 499.000đ (src/pricing.js expectedTkPrice).
//
// HỢP ĐỒNG PREMIUM DÙNG CHUNG WEB + APP (giống hệt phía client premium.html):
// Premium của Tokutei CHỈ nằm ở users/{uid}: isPremium + premiumUntil.
// Kích hoạt = ghi { isPremium: true, premiumUntil: null } (trọn đời) lên
// đúng hồ sơ đó — bản web và bản app (Capacitor) đều đọc hồ sơ này nên tự
// đồng bộ.
//
// Cùng tính chất như activateOrder: 1 transaction, MỌI READ TRƯỚC MỌI
// WRITE, idempotent ('already_paid'), kiểm amount khớp số tiền thật + khớp
// bảng giá (B-1).
// Outcomes: 'activated' | 'already_paid' | 'order_not_found' |
//   'amount_mismatch' | 'invalid_amount' | 'invalid_state' | 'user_not_found'
// ---------------------------------------------------------------------------
async function activateTkOrder(db, { code, amount, ref, date, extra }) {
  const orderRef = db.collection('tk_orders').doc(code);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return { outcome: 'order_not_found' };
    const order = snap.data();

    if (order.status === 'paid') {
      return { outcome: 'already_paid', uid: order.uid, plan: order.package };
    }
    if (order.status !== 'pending') {
      return { outcome: 'invalid_state' };
    }
    if (order.amount !== amount) {
      return { outcome: 'amount_mismatch' };
    }
    if (order.package !== 'lifetime') {
      return { outcome: 'invalid_state' };
    }
    if (typeof order.uid !== 'string' || !order.uid) {
      return { outcome: 'invalid_state' };
    }
    // B-1 (bản Tokutei): amount phải khớp giá Trọn đời cố định.
    if (order.amount !== expectedTkPrice(order.package)) {
      return { outcome: 'invalid_amount' };
    }

    const userRef = db.collection('users').doc(order.uid);
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) return { outcome: 'user_not_found' };

    tx.update(orderRef, {
      status: 'paid',
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
      ref: ref ?? null,
      transferDate: date ?? null,
      ...(extra || {}),
    });
    // Trọn đời -> premiumUntil: null (app hiểu null/không có = không hết hạn).
    // PREMIUM THEO NGÀNH (2026-12-06): đơn ghi industry 'tp' thì cấp Premium
    // Thực phẩm (premiumFood); 'xd' hoặc đơn cũ không ghi industry -> Xây dựng.
    if (order.industry === 'tp') {
      tx.update(userRef, { premiumFood: true, premiumFoodUntil: null });
    } else {
      // PREMIUM THEO NHÓM (2026-12-09): gắn vào nhóm hiện tại của học viên
      // (nếu thuộc 1/2/3 và hồ sơ chưa có premiumGroup).
      const grant = { isPremium: true, premiumUntil: null };
      const ud0 = userSnap.data() || {};
      const cg0 = ud0.group ? String(ud0.group) : null;
      if (!ud0.premiumGroup && cg0 && ['1', '2', '3'].includes(cg0)) grant.premiumGroup = cg0;
      tx.update(userRef, grant);
    }

    return { outcome: 'activated', uid: order.uid, plan: order.package };
  });
}

// ---------------------------------------------------------------------------
// activatePremium (gen 2, onRequest) — manual bank-transfer activation.
//
// The email-watch cron confirms a transfer in the MB Bank notification mail,
// then POSTs here. The web checkout (separate agent) creates the order doc
// first; this function only flips a pending order to paid and grants premium.
//
//   POST { secret, code, amount, ref, date }
//     secret — PAY_ACTIVATION_SECRET shared secret (never logged)
//     code   — order code, doc id in sk_orders ("SK" + 8 [A-Z0-9])
//     amount — VND actually received; must equal the order's amount
//     ref    — bank transaction reference (stored on the order)
//     date   — transfer date from the mail (stored on the order)
//
//   200 { ok:true, uid, plan }            — activated
//   200 { ok:true, alreadyPaid:true }     — order already paid (idempotent)
//   400 { error:"invalid_input" }         — bad code/amount
//   400 { error:"invalid_state" }         — order not pending/paid
//   400 { error:"amount_mismatch" }       — amount != order.amount (NOT activated)
//   400 { error:"invalid_amount" }        — order.amount != bảng giá lúc tạo đơn (vá B-1)
//   401 { error:"unauthorized" }          — wrong/missing secret
//   404 { error:"order_not_found" }       — no such order
//   405 { error:"method_not_allowed" }    — non-POST
//
// Premium lands at kanji_progress/{uid}.premium = { plan, since, until }:
//   "month"    -> until = now + 1 month
//   "year"     -> until = now + 12 months
//   "lifetime" -> until = null
// Merge rule (2026-11-26): a new order never downgrades an existing grant
// (mirror appleVerifyPurchase — see mergePremiumGrant); the order is still
// marked paid, only the premium write is skipped when the old grant wins.
// Order update + premium grant run in one Firestore transaction (atomic).
// Deploy: firebase deploy --only functions:activatePremium
// ---------------------------------------------------------------------------
exports.activatePremium = onRequest(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
    secrets: [payActivationSecret],
  },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'method_not_allowed' });
      return;
    }

    // --- secret check (timing-safe) -------------------------------------
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const expected = (payActivationSecret.value() || '').trim();
    const provided = typeof body.secret === 'string' ? body.secret : '';
    const expectedBuf = Buffer.from(expected);
    const providedBuf = Buffer.from(provided);
    const secretOk =
      expected.length > 0 &&
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf);
    if (!secretOk) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    // --- input validation ------------------------------------------------
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const amount = body.amount;
    if (!code || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      res.status(400).json({ error: 'invalid_input' });
      return;
    }
    const ref = typeof body.ref === 'string' ? body.ref : null;
    const date = typeof body.date === 'string' ? body.date : null;

    const db = admin.firestore();

    try {
      // Mã TK... = đơn Tokutei (tk_orders) -> nhánh Tokutei; còn lại là đơn
      // Sora (sk_orders) như cũ. Outcome 'user_not_found' của nhánh TK rơi
      // xuống invalid_state (400) — chấp nhận được cho endpoint thủ công này.
      const result = /^TK[A-Z0-9]{8}$/.test(code)
        ? await activateTkOrder(db, { code, amount, ref, date })
        : await activateOrder(db, { code, amount, ref, date });

      if (result.outcome === 'activated') {
        // eslint-disable-next-line no-console
        console.log('[activatePremium] activated', { code, uid: result.uid, plan: result.plan });
        res.status(200).json({ ok: true, uid: result.uid, plan: result.plan });
        return;
      }
      if (result.outcome === 'already_paid') {
        res.status(200).json({ ok: true, alreadyPaid: true });
        return;
      }
      if (result.outcome === 'order_not_found') {
        res.status(404).json({ error: 'order_not_found' });
        return;
      }
      if (result.outcome === 'amount_mismatch') {
        res.status(400).json({ error: 'amount_mismatch' });
        return;
      }
      if (result.outcome === 'invalid_amount') {
        res.status(400).json({ error: 'invalid_amount' });
        return;
      }
      res.status(400).json({ error: 'invalid_state' });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[activatePremium] error', err);
      res.status(500).json({ error: 'internal' });
    }
  }
);

// ---------------------------------------------------------------------------
// sepayWebhook (gen 2, onRequest) — automatic activation via SePay.
//
// SePay watches the linked bank account and POSTs here on every matching
// transaction (webhook configured in the SePay dashboard: event "tiền vào",
// account = the linked VietinBank/MB account). This function extracts the
// order code from the transfer content, verifies the amount, and grants
// premium through the same transaction as activatePremium.
//
// Auth: API Key — SePay sends `Authorization: Apikey <SEPAY_WEBHOOK_KEY>`.
// The key is pasted into the webhook config in the SePay dashboard.
//
// SePay payload (JSON): { id, gateway, transactionDate, accountNumber,
//   subAccount, code, content, transferType ("in"|"out"), transferAmount,
//   accumulated, referenceCode }
//
// Response contract (SePay counts success ONLY on HTTP 200/201 with
// body {"success": true} within 30s; anything else is retried 3-5 times):
//   - auth failure            -> 401 { success:false } (misconfiguration)
//   - transferType != "in"    -> 200 { success:true, ignored } (no retry)
//   - no order code in memo   -> 200 { success:true, matched:false }
//   - order not found / amount mismatch / bad state
//                             -> 200 { success:true, matched:false, reason }
//     (returning 200 stops SePay retries for transfers that will never
//     match; unmatched transfers are logged for manual reconciliation)
//   - already paid            -> 200 { success:true, alreadyPaid:true }
//   - activated               -> 200 { success:true, uid, plan }
//   - Firestore error         -> 500 { success:false } (SePay retries)
//
// Order code: "SK" + 8 [A-Z0-9], found in `content` (e.g. "SEVQR SKM5DED3HR"
// for VietinBank, whose memos must start with SEVQR) or in SePay's `code`
// field when a payment-code structure is configured in SePay.
// Deploy: firebase deploy --only functions:sepayWebhook
// ---------------------------------------------------------------------------
// m-46 (2026-11-21): word boundaries — without \b a longer code (e.g. an
// 11-char code "XSK…" or "SK…X") could match a substring and activate the
// wrong order. Memos are "SEVQR SK…" (space before) or the bare code, so
// the boundaries never reject a real order code.
const ORDER_CODE_RE = /\bSK[A-Z0-9]{8}\b/;
// Đơn Tokutei: "TK" + 8 [A-Z0-9] trong cùng memo "SEVQR <code>" (tk_orders).
const TK_ORDER_CODE_RE = /\bTK[A-Z0-9]{8}\b/;

exports.sepayWebhook = onRequest(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
    secrets: [sepayWebhookKey],
  },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({ success: false, error: 'method_not_allowed' });
      return;
    }

    // --- API Key check (timing-safe) ------------------------------------
    const expected = (sepayWebhookKey.value() || '').trim();
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const provided = auth.startsWith('Apikey ') ? auth.slice('Apikey '.length).trim() : '';
    const expectedBuf = Buffer.from(expected);
    const providedBuf = Buffer.from(provided);
    const keyOk =
      expected.length > 0 &&
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf);
    if (!keyOk) {
      res.status(401).json({ success: false, error: 'unauthorized' });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const logBase = {
      sepayId: body.id ?? null,
      gateway: body.gateway ?? null,
      transferType: body.transferType ?? null,
      amount: body.transferAmount ?? null,
      ref: body.referenceCode ?? null,
    };

    // Only incoming transfers can pay for an order.
    if (body.transferType !== 'in') {
      // eslint-disable-next-line no-console
      console.log('[sepayWebhook] ignored (not incoming)', logBase);
      res.status(200).json({ success: true, ignored: 'not_incoming' });
      return;
    }

    const amount = body.transferAmount;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      // eslint-disable-next-line no-console
      console.log('[sepayWebhook] ignored (bad amount)', logBase);
      res.status(200).json({ success: true, matched: false, reason: 'bad_amount' });
      return;
    }

    // Order code: prefer SePay's extracted `code`, fall back to scanning
    // the raw memo (covers "SEVQR SK..." VietinBank memos). Thử mã SK
    // (Sora) trước, rồi mã TK (Tokutei) — hai hệ mã không bao giờ trùng.
    let code = '';
    let isTk = false;
    const scanCode = (str) => {
      if (typeof str !== 'string') return null;
      const sk = str.match(ORDER_CODE_RE);
      if (sk) return { code: sk[0], tk: false };
      const tk = str.match(TK_ORDER_CODE_RE);
      if (tk) return { code: tk[0], tk: true };
      return null;
    };
    const found = scanCode(body.code) || scanCode(body.content);
    if (found) { code = found.code; isTk = found.tk; }
    if (!code) {
      // eslint-disable-next-line no-console
      console.log('[sepayWebhook] no order code in memo', { ...logBase, content: body.content ?? null });
      res.status(200).json({ success: true, matched: false, reason: 'no_code' });
      return;
    }

    const ref =
      typeof body.referenceCode === 'string' && body.referenceCode ? body.referenceCode : null;
    const date =
      typeof body.transactionDate === 'string' && body.transactionDate ? body.transactionDate : null;
    const extra = {
      sepayId: body.id !== undefined && body.id !== null ? String(body.id) : null,
      sepayGateway: typeof body.gateway === 'string' && body.gateway ? body.gateway : null,
    };

    try {
      const result = isTk
        ? await activateTkOrder(admin.firestore(), { code, amount, ref, date, extra })
        : await activateOrder(admin.firestore(), { code, amount, ref, date, extra });
      if (result.outcome === 'activated') {
        // eslint-disable-next-line no-console
        console.log('[sepayWebhook] activated', { ...logBase, code, uid: result.uid, plan: result.plan });
        res.status(200).json({ success: true, uid: result.uid, plan: result.plan });
        return;
      }
      if (result.outcome === 'already_paid') {
        res.status(200).json({ success: true, alreadyPaid: true });
        return;
      }
      // Unmatchable transfer: 200 so SePay does not retry; log for manual check.
      // eslint-disable-next-line no-console
      console.log('[sepayWebhook] unmatched', { ...logBase, code, reason: result.outcome });
      res.status(200).json({ success: true, matched: false, reason: result.outcome });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[sepayWebhook] error', err);
      res.status(500).json({ success: false, error: 'internal' });
    }
  }
);

// ---------------------------------------------------------------------------
// logVisit (gen 2, onRequest) — anonymous visit counter for the admin stats
// dashboard (added 2026-11-18).
//
// Public, fire-and-forget: the app calls it once per app open (no auth, no
// UID/IP stored — only counters). Each call increments 3 counters in the
// single top-level collection `sk_stats` (Admin SDK, bypasses Firestore
// rules; clients can never write these docs):
//
//   sk_stats/visits-daily-{YYYY-MM-DD}   { count }   (day in JST)
//   sk_stats/visits-monthly-{YYYY-MM}    { count }   (month in JST)
//   sk_stats/visits-total                { count }   (all time)
//
// Day/month are JST (Asia/Tokyo), NOT server UTC. Always returns 200 — even
// on Firestore errors — so a counter failure never breaks the app.
// Deploy: firebase deploy --only functions:logVisit
// ---------------------------------------------------------------------------
const JST_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

// ---------------------------------------------------------------------------
// m-41 (2026-11-21): logVisit throttling. The endpoint is public and
// increments counters, so a scripted burst from one IP could inflate the
// admin visit stats. Lightweight per-IP throttle, in-memory per function
// instance: max LOGVISIT_PER_MIN calls per IP per rolling 60 s window;
// excess calls return 200 { ok:false, throttled:true } WITHOUT touching
// the counters (still 200 — the fire-and-forget contract is unchanged).
// The app calls logVisit once per app open, so 10/min/IP is far above
// legitimate use. Known limits (deliberate — this is lightweight, not a
// security boundary): per-instance (a burst spread across instances is
// only partly throttled); users behind carrier-grade NAT share one IP, so
// the limit is deliberately generous — raise LOGVISIT_PER_MIN if real
// users ever hit it (check logs for 'throttled' first). The client IP is
// read from X-Forwarded-For first (Google's load balancer always sets it;
// req.ip alone would be the balancer's IP if trust-proxy is off).
// ---------------------------------------------------------------------------
const LOGVISIT_PER_MIN = 10;
const LOGVISIT_WINDOW_MS = 60 * 1000;
const _logVisitHits = new Map(); // ip -> { count, windowStart }

function logVisitClientIp(req) {
  const fwd =
    req.headers && typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for']
      : '';
  const first = fwd.split(',')[0].trim();
  if (first) return first;
  if (req.ip) return req.ip;
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function logVisitThrottled(ip) {
  const now = Date.now();
  // Opportunistic sweep so the map can't grow unboundedly.
  if (_logVisitHits.size > 5000) {
    for (const [k, v] of _logVisitHits) {
      if (now - v.windowStart >= LOGVISIT_WINDOW_MS) _logVisitHits.delete(k);
    }
  }
  const rec = _logVisitHits.get(ip);
  if (!rec || now - rec.windowStart >= LOGVISIT_WINDOW_MS) {
    _logVisitHits.set(ip, { count: 1, windowStart: now });
    return false;
  }
  rec.count += 1;
  return rec.count > LOGVISIT_PER_MIN;
}

exports.logVisit = onRequest(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 30,
    minInstances: 0,
    maxInstances: 10,
  },
  async (req, res) => {
    // m-41: throttle before any counter write.
    if (logVisitThrottled(logVisitClientIp(req))) {
      res.status(200).json({ ok: false, throttled: true });
      return;
    }
    try {
      const [year, month, day] = JST_DATE.format(new Date()).split('-'); // en-CA => YYYY-MM-DD
      const db = admin.firestore();
      const inc = admin.firestore.FieldValue.increment(1);
      await Promise.all([
        db.doc(`sk_stats/visits-daily-${year}-${month}-${day}`).set({ count: inc }, { merge: true }),
        db.doc(`sk_stats/visits-monthly-${year}-${month}`).set({ count: inc }, { merge: true }),
        db.doc('sk_stats/visits-total').set({ count: inc }, { merge: true }),
      ]);
      res.status(200).json({ ok: true });
    } catch (err) {
      // Fire-and-forget: never fail the client call.
      // eslint-disable-next-line no-console
      console.error('[logVisit] error', err);
      res.status(200).json({ ok: false });
    }
  }
);

// ---------------------------------------------------------------------------
// In-App Purchase (Apple StoreKit 2) — backend v1, added 2026-11-21.
// Design: ~/workspace/store-track/iap-plan/PLAN.md §4. Decisions locked:
//   Q1 Year = auto-renewable subscription; Q3 in-app prices raised to offset
//   Apple fees (prices come from StoreKit — the backend NEVER hardcodes
//   prices); Q4 base country Vietnam; Q5 Family Sharing OFF in v1.
//
//   appleVerifyPurchase (onCall, auth required) — the client sends a
//     StoreKit 2 jwsRepresentation after purchase/restore; the server
//     verifies the JWS against the Apple Root CA (no Apple API call, no
//     In-App Purchase key needed), records the transaction idempotently in
//     sk_iap_txns, and grants Premium at kanji_progress/{uid}.premium.
//     The client listener (onSnapshot) unlocks the UI by itself.
//   appleNotifications (onRequest, public) — App Store Server
//     Notifications V2 (signedPayload JWS). Handles renewals, expiries,
//     refunds and revocations. ONE function URL serves both the production
//     and sandbox notification URLs in App Store Connect — the payload's
//     data.environment tells them apart (the plan suggested two URLs, but
//     one handler branching on environment is the standard setup and
//     avoids a second deploy).
//
// SANDBOX RULE (hard): a transaction whose environment is not Production
// (Sandbox / Xcode / LocalTesting) NEVER grants real Premium. Sandbox
// transactions ARE recorded in sk_iap_txns (with environment) for
// traceability, but the grant path refuses them at every entry point.
// The same gate applies to notifications.
//
// CONFIG REQUIRED BEFORE PRODUCTION PURCHASES WORK: the Server Library
// refuses to build a PRODUCTION verifier without the numeric App Store
// app ID (appAppleId). Set it in functions/.env.donghung-3208d as
// APPLE_APP_ID=<numeric id from App Store Connect> and redeploy. Until
// then, production JWS verification fails with a clear 'not_configured'
// error (never a silent pass); sandbox verification works without it.
//
// SERVER API FALLBACK (TODO, not in v1): App Store Server API calls
// (GET /inApps/v1/transactions/{id}, consumption replies) need an
// In-App Purchase key (.p8) + Key ID + Issuer ID from App Store Connect
// (Users and Access → Integrations → In-App Purchase — a DIFFERENT key
// from the Sign in with Apple key AXG957Q4HF). When the key exists,
// create these Secret Manager secrets and wire AppStoreServerAPIClient:
//   APPLE_IAP_KEY_P8, APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID
// v1 does not need them: JWS verification covers purchase + notifications.
// CONSUMPTION_REQUEST notifications are logged only in v1 (Apple decides
// the refund itself when the server does not reply within 12h).
//
// Firestore collections (server-only — NO rules entry, so clients are
// denied by default; Admin SDK bypasses rules):
//   sk_iap_txns/{transactionId}: { uid, productId, originalTransactionId,
//     purchaseDate (ms), expiresDate (ms|null), environment, revocationDate?
//     (ms), createdAt }
//   sk_iap_notifs/{notificationUUID}: { type, subtype, environment,
//     receivedAt } — dedupe + audit log for notifications.
// Premium shape stays { plan, since, until } + extras the client ignores:
//   source: "iap", origTx: originalTransactionId (used to match refunds).
// ---------------------------------------------------------------------------
const IAP_BUNDLE_ID = 'com.sorakanji.app';
const IAP_PRODUCT_TO_PLAN = {
  'com.sorakanji.app.premium.month': 'month',
  'com.sorakanji.app.premium.year': 'year',
  'com.sorakanji.app.premium.lifetime': 'lifetime',
};
const IAP_TXNS_COLLECTION = 'sk_iap_txns';
const IAP_NOTIFS_COLLECTION = 'sk_iap_notifs';

// Notification types that change Premium (all others are log-only in v1).
const IAP_GRANT_TYPES = new Set([
  'SUBSCRIBED', // INITIAL_BUY / RESUBSCRIBE — grant (backup for client verify)
  'DID_RENEW', // renewal — until = new expiresDate
  'OFFER_REDEEMED', // offer code redeemed — grant like a purchase
  'RENEWAL_EXTENDED', // Apple/dev extended the renewal date — new expiresDate
  'REFUND_REVERSED', // a refund was reversed — re-grant
]);
const IAP_REVOKE_TYPES = new Set([
  'REFUND', // Apple refunded — revoke (same origTx conditions)
  'REVOKE', // Family Sharing revocation (sharing OFF in v1 — defensive)
  'EXPIRED', // subscription expired without renewal
  'GRACE_PERIOD_EXPIRED', // grace period ended without payment
]);

const appleAppIdParam = defineString('APPLE_APP_ID', {
  default: '',
  description:
    'Numeric App Store Connect App ID for SoraKanji (required to verify PRODUCTION StoreKit JWS; sandbox works without it).',
});

let _iapVerifiers = null; // { production: SignedDataVerifier|null, sandbox }
let _iapVerifierOverride = null; // test-only: (kind, jws) => Promise<decoded payload>

/** Test-only: inject a fake verifier. Pass null to restore the real one. */
function setIapVerifierOverrideForTests(fn) {
  _iapVerifierOverride = fn || null;
}

/** Test-only: drop the cached verifiers (forces a rebuild on next use). */
function resetIapVerifiersForTests() {
  _iapVerifiers = null;
}

/** Lazily built verifiers. The production verifier needs APPLE_APP_ID;
 *  without it, production is null and production JWS fails closed with
 *  a clear IAP_NOT_CONFIGURED error (never a silent pass). */
function getIapVerifiers() {
  if (_iapVerifiers) return _iapVerifiers;
  // Apple Root CA certificates (public, downloaded from apple.com — NOT
  // secrets): the JWS cert chain roots at Apple Root CA - G3; the legacy
  // Apple Root CA is included as a second trust anchor.
  const roots = [
    fs.readFileSync(path.join(__dirname, 'certs', 'AppleRootCA-G3.cer')),
    fs.readFileSync(path.join(__dirname, 'certs', 'AppleIncRootCertificate.cer')),
  ];
  const sandbox = new SignedDataVerifier(roots, true, Environment.SANDBOX, IAP_BUNDLE_ID);
  let production = null;
  const appIdRaw = (appleAppIdParam.value() || '').trim();
  if (/^\d+$/.test(appIdRaw) && Number.isSafeInteger(Number(appIdRaw)) && Number(appIdRaw) > 0) {
    production = new SignedDataVerifier(
      roots,
      true,
      Environment.PRODUCTION,
      IAP_BUNDLE_ID,
      Number(appIdRaw)
    );
  } else {
    // eslint-disable-next-line no-console
    console.warn(
      '[iap] APPLE_APP_ID not set — production JWS verification unavailable until configured.'
    );
  }
  _iapVerifiers = { production, sandbox };
  return _iapVerifiers;
}

function iapNotConfiguredError() {
  const err = new Error('APPLE_APP_ID not configured — cannot verify production transactions yet.');
  err.code = 'IAP_NOT_CONFIGURED';
  return err;
}

function iapBadInputError(code) {
  const err = new Error(`Invalid IAP transaction: ${code}`);
  err.code = code;
  return err;
}

/** Verify a client-submitted transaction JWS (environment unknown — try
 *  production first, then sandbox). Returns { payload, environment }.
 *  Throws VerificationException (or IAP_NOT_CONFIGURED when the production
 *  verifier is missing and the sandbox verifier rejects on environment). */
async function verifyIapTransaction(jws) {
  if (_iapVerifierOverride) {
    const payload = await _iapVerifierOverride('transaction', jws);
    return { payload, environment: payload.environment };
  }
  const { production, sandbox } = getIapVerifiers();
  let prodError = null;
  if (production) {
    try {
      const payload = await production.verifyAndDecodeTransaction(jws);
      return { payload, environment: Environment.PRODUCTION };
    } catch (e) {
      prodError = e;
    }
  }
  try {
    const payload = await sandbox.verifyAndDecodeTransaction(jws);
    return { payload, environment: Environment.SANDBOX };
  } catch (sbxError) {
    if (
      !production &&
      sbxError &&
      sbxError.status === VerificationStatus.INVALID_ENVIRONMENT
    ) {
      throw iapNotConfiguredError();
    }
    throw prodError || sbxError;
  }
}

/** Verify a transaction JWS whose environment is already known (nested
 *  signedTransactionInfo in a verified notification). Returns the payload. */
async function verifyIapTransactionForEnv(jws, environment) {
  if (_iapVerifierOverride) return _iapVerifierOverride('transaction', jws);
  const { production, sandbox } = getIapVerifiers();
  const verifier = environment === Environment.PRODUCTION ? production : sandbox;
  if (!verifier) throw iapNotConfiguredError();
  return verifier.verifyAndDecodeTransaction(jws);
}

/** Verify a renewal-info JWS (advisory in v1 — decoded to prove it is
 *  Apple-signed; its fields are not used for decisions yet). */
async function verifyIapRenewalInfo(jws, environment) {
  if (_iapVerifierOverride) return _iapVerifierOverride('renewal', jws);
  const { production, sandbox } = getIapVerifiers();
  const verifier = environment === Environment.PRODUCTION ? production : sandbox;
  if (!verifier) throw iapNotConfiguredError();
  return verifier.verifyAndDecodeRenewalInfo(jws);
}

/** Verify a notification signedPayload (environment unknown — try
 *  production first, then sandbox). Returns the decoded payload. */
async function verifyIapNotification(signedPayload) {
  if (_iapVerifierOverride) return _iapVerifierOverride('notification', signedPayload);
  const { production, sandbox } = getIapVerifiers();
  let prodError = null;
  if (production) {
    try {
      return await production.verifyAndDecodeNotification(signedPayload);
    } catch (e) {
      prodError = e;
    }
  }
  try {
    return await sandbox.verifyAndDecodeNotification(signedPayload);
  } catch (sbxError) {
    if (
      !production &&
      sbxError &&
      sbxError.status === VerificationStatus.INVALID_ENVIRONMENT
    ) {
      throw iapNotConfiguredError();
    }
    throw prodError || sbxError;
  }
}

/** Merge rule (no downgrade) — pure function, unit-tested.
 *  `current` is the existing premium object or null; `plan` is
 *  'month'|'year'|'lifetime'; `untilMs` is ms since epoch or null (lifetime).
 *  Returns the premium object to write, or null when the current grant
 *  already wins (caller writes nothing):
 *    - existing lifetime always wins (never expires);
 *    - existing still-valid month/year with a later-or-equal `until` wins;
 *    - a new grant that is already expired never wins.
 *  A lifetime grant always beats a month/year grant; a later `until`
 *  always beats an earlier one regardless of plan. */
function mergePremiumGrant(current, plan, untilMs, source, origTx, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  if (untilMs !== null && untilMs <= now) return null; // new grant already expired
  const currentUntilMs = current ? premiumUntilMs(current.until) : 0;
  if (current && currentUntilMs === null) return null; // existing lifetime wins
  if (
    current &&
    currentUntilMs > now &&
    untilMs !== null &&
    currentUntilMs >= untilMs
  ) {
    return null; // existing grant is later-or-equal — keep it
  }
  return {
    plan,
    since: admin.firestore.Timestamp.fromMillis(now),
    until: untilMs === null ? null : admin.firestore.Timestamp.fromMillis(untilMs),
    source,
    origTx,
  };
}

/** Transaction-scoped core shared by appleVerifyPurchase and the
 *  notification grant path. MUST be called inside db.runTransaction, and
 *  performs ALL its reads before any write (Firestore requires reads to
 *  precede writes in a transaction — callers must not write before
 *  calling this).
 *  `payload` is a VERIFIED JWSTransactionDecodedPayload; `uid` is the
 *  SoraKanji user to grant to. `opts.clearRevocation` (REFUND_REVERSED
 *  only) clears a previous revocation marker and re-grants.
 *  Throws iapBadInputError('IAP_BAD_*') for bad bundle/product/ids/expiry
 *  (validation happens before any read, so a throw leaves no writes).
 *  Returns: { replay, plan, untilMs, sandbox, revoked, expired, granted,
 *  keptExisting, wrongAccount? }. Sandbox transactions are recorded but
 *  never grant; revoked or expired transactions are recorded but never
 *  grant. `wrongAccount` (m-48): the stored record belongs to a different
 *  uid than the caller — the replay is NOT a success for this caller.
 *  Idempotent: an existing sk_iap_txns record returns the previous
 *  outcome without overwriting (except the clearRevocation case). */
async function processVerifiedTransactionTx(tx, db, payload, uid, opts) {
  if (!payload || typeof payload !== 'object') throw iapBadInputError('IAP_BAD_PAYLOAD');
  if (payload.bundleId !== IAP_BUNDLE_ID) throw iapBadInputError('IAP_BAD_BUNDLE');
  const plan = IAP_PRODUCT_TO_PLAN[payload.productId];
  if (!plan) throw iapBadInputError('IAP_BAD_PRODUCT');
  const transactionId = payload.transactionId;
  const originalTransactionId = payload.originalTransactionId;
  if (
    typeof transactionId !== 'string' ||
    !transactionId ||
    typeof originalTransactionId !== 'string' ||
    !originalTransactionId
  ) {
    throw iapBadInputError('IAP_BAD_IDS');
  }
  const environment = payload.environment || null;
  const isSandbox = environment !== Environment.PRODUCTION; // Sandbox/Xcode/LocalTesting
  const purchaseDateMs = typeof payload.purchaseDate === 'number' ? payload.purchaseDate : null;
  const expiresDateMs = typeof payload.expiresDate === 'number' ? payload.expiresDate : null;
  const revocationDateMs =
    typeof payload.revocationDate === 'number' ? payload.revocationDate : null;
  if (plan !== 'lifetime' && expiresDateMs === null) throw iapBadInputError('IAP_BAD_EXPIRY');
  const untilMs = plan === 'lifetime' ? null : expiresDateMs;
  const clearRevocation = !!(opts && opts.clearRevocation);

  // --- reads (all before any write) ------------------------------------
  const txnRef = db.collection(IAP_TXNS_COLLECTION).doc(transactionId);
  const txnSnap = await tx.get(txnRef);
  const progressRef = db.collection('kanji_progress').doc(uid);
  const progressSnap = await tx.get(progressRef);

  // --- idempotent replay ------------------------------------------------
  if (txnSnap.exists) {
    const prev = txnSnap.data();
    // m-48 (2026-11-21): a replay is only an "already yours" success for
    // the user who owns the stored record. If another account replays the
    // same JWS (B pastes A's receipt), the caller must NOT get ok:true —
    // the client would show "Mua thành công!" for a purchase that is not
    // theirs. Return wrongAccount (ok:false, see the wrapper below); the
    // stored record is untouched, so first-verifier-wins is unchanged and
    // B gains no Premium. The notification path derives uid from the
    // stored record itself, so it never trips this branch in normal
    // operation — if it ever does, the data is inconsistent and the
    // notification handler maps it to outcome 'wrong_account' instead of
    // 'granted'. (A missing prev.uid also mismatches — every record this
    // code writes carries uid, so a missing one is corrupt data.)
    if (prev.uid !== uid) {
      return {
        replay: true,
        wrongAccount: true,
        plan: IAP_PRODUCT_TO_PLAN[prev.productId] || plan,
        untilMs: prev.expiresDate ?? null,
        sandbox: prev.environment !== 'Production',
        revoked: prev.revocationDate != null,
        expired:
          prev.expiresDate != null &&
          typeof prev.expiresDate === 'number' &&
          prev.expiresDate <= Date.now(),
        granted: false,
        keptExisting: false,
      };
    }
    const wasRevoked = prev.revocationDate != null;
    if (!clearRevocation || !wasRevoked) {
      return {
        replay: true,
        plan: IAP_PRODUCT_TO_PLAN[prev.productId] || plan,
        untilMs: prev.expiresDate ?? null,
        sandbox: prev.environment !== 'Production',
        revoked: wasRevoked,
        expired:
          prev.expiresDate != null &&
          typeof prev.expiresDate === 'number' &&
          prev.expiresDate <= Date.now(),
        granted: false,
        keptExisting: false,
      };
    }
    // REFUND_REVERSED: fall through to re-grant (the record update below
    // clears the revocation marker; the payload revocation gate is skipped).
  }

  // --- writes ------------------------------------------------------------
  if (!txnSnap.exists) {
    tx.set(txnRef, {
      uid,
      productId: payload.productId,
      originalTransactionId,
      purchaseDate: purchaseDateMs,
      expiresDate: expiresDateMs,
      environment,
      ...(revocationDateMs !== null && !clearRevocation
        ? { revocationDate: revocationDateMs }
        : {}),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } else if (clearRevocation) {
    tx.update(txnRef, { revocationDate: admin.firestore.FieldValue.delete() });
  }
  // Grant gates (recorded above, but never granted):
  if (isSandbox) return { replay: false, plan, untilMs, sandbox: true, granted: false };
  if (revocationDateMs !== null && !clearRevocation) {
    return { replay: false, plan, untilMs, revoked: true, granted: false };
  }
  const current = progressSnap.exists ? progressSnap.data().premium : null;
  const merged = mergePremiumGrant(current, plan, untilMs, 'iap', originalTransactionId);
  if (!merged) {
    // Either the existing grant wins, or the new grant is already expired.
    const expired = untilMs !== null && untilMs <= Date.now();
    return {
      replay: !!txnSnap.exists,
      plan,
      untilMs,
      expired: expired || undefined,
      keptExisting: !expired,
      granted: false,
    };
  }
  const progressData = { premium: merged };
  if (!progressSnap.exists) {
    progressData.createdAt = admin.firestore.FieldValue.serverTimestamp();
  }
  tx.set(progressRef, progressData, { merge: true });
  return { replay: !!txnSnap.exists, plan, untilMs, granted: true };
}

/** Wrapper: opens the transaction. Returns the tx result plus `ok`
 *  (true when the user ends up with active Premium from this call).
 *  m-48: a wrongAccount replay is never ok, even when the stored
 *  transaction itself is valid — it is valid for someone else. */
async function processVerifiedTransaction(db, payload, uid) {
  const r = await db.runTransaction((tx) => processVerifiedTransactionTx(tx, db, payload, uid));
  const ok =
    r.granted ||
    r.keptExisting ||
    (r.replay && !r.sandbox && !r.revoked && !r.expired && !r.wrongAccount);
  return { ...r, ok: !!ok };
}

/** Best still-valid OTHER grant for a user, for the revoke path: after
 *  revoking one transaction, the user may still own a different valid
 *  purchase (e.g. a year grant superseded by a refunded lifetime). Reads
 *  all the user's txn records inside the caller's transaction; excludes
 *  the revoked transaction, revoked records, and sandbox records.
 *  Returns { plan, untilMs, purchaseDate, originalTransactionId } or null. */
async function findBestOtherGrantTx(tx, db, uid, excludedTransactionId, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const snap = await tx.get(db.collection(IAP_TXNS_COLLECTION).where('uid', '==', uid));
  let best = null;
  for (const doc of snap.docs) {
    if (doc.id === excludedTransactionId) continue;
    const d = doc.data();
    if (!d || d.environment !== 'Production') continue;
    if (d.revocationDate != null) continue;
    const plan = IAP_PRODUCT_TO_PLAN[d.productId];
    if (!plan) continue;
    const untilMs = plan === 'lifetime' ? null : d.expiresDate;
    if (untilMs !== null && (typeof untilMs !== 'number' || untilMs <= now)) continue;
    if (!best) {
      best = { plan, untilMs, purchaseDate: d.purchaseDate, originalTransactionId: d.originalTransactionId };
    } else if (best.untilMs !== null && untilMs === null) {
      best = { plan, untilMs, purchaseDate: d.purchaseDate, originalTransactionId: d.originalTransactionId };
    } else if (
      best.untilMs !== null &&
      untilMs !== null &&
      untilMs > best.untilMs
    ) {
      best = { plan, untilMs, purchaseDate: d.purchaseDate, originalTransactionId: d.originalTransactionId };
    }
  }
  return best;
}

/** Process one VERIFIED notification payload (outer signedPayload already
 *  verified by the caller). Verifies the nested signedTransactionInfo /
 *  signedRenewalInfo JWS first, then runs ONE Firestore transaction:
 *  dedupe by notificationUUID, find the user by originalTransactionId,
 *  and act by notification type. Returns { outcome, ... }.
 *  Outcomes: 'duplicate' | 'logged' | 'no_transaction' | 'unmapped' |
 *  'bad_transaction_jws' | 'granted' | 'revoked' | 'revoked_regranted' |
 *  'revoke_skipped' | 'unhandled' | 'wrong_account' (m-48 — defensive
 *  only: the uid here comes from the stored record, so a mismatch means
 *  inconsistent data).
 *  NOTE on the "respond 200 fast" guidance: this function runs BEFORE the
 *  HTTP handler responds, because gen-2 functions cannot reliably run
 *  code after res.send() (the instance may freeze). The work is light
 *  (JWS verification + one Firestore transaction, typically < 1s), far
 *  inside Apple's notification timeout; a 500 here makes Apple retry,
 *  and dedupe makes retries safe. */
async function processAppleNotification(db, decoded) {
  const type = decoded.notificationType;
  const data = decoded.data || null;
  const env = data && data.environment ? data.environment : null;

  // --- verify nested JWS before trusting anything ----------------------
  let txnPayload = null;
  if (data && typeof data.signedTransactionInfo === 'string' && data.signedTransactionInfo) {
    try {
      txnPayload = await verifyIapTransactionForEnv(data.signedTransactionInfo, env);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] signedTransactionInfo verification failed', e && e.message);
      return { outcome: 'bad_transaction_jws' };
    }
  }
  if (data && typeof data.signedRenewalInfo === 'string' && data.signedRenewalInfo) {
    try {
      await verifyIapRenewalInfo(data.signedRenewalInfo, env);
    } catch (e) {
      // Renewal info is advisory in v1 — log and continue with the
      // transaction; it is never used for a grant/revoke decision.
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] signedRenewalInfo verification failed', e && e.message);
    }
  }

  // --- one Firestore transaction: dedupe + act --------------------------
  // Firestore rule: ALL reads precede ALL writes. The dedupe doc is
  // therefore written LAST on the grant/revoke paths (the grant core
  // performs its own reads first); on the early-return paths no other
  // read follows, so writing it there is safe.
  return db.runTransaction(async (tx) => {
    const uuid = decoded.notificationUUID;
    const notifRef = uuid ? db.collection(IAP_NOTIFS_COLLECTION).doc(uuid) : null;
    const writeDedupe = () => {
      if (notifRef) {
        tx.set(notifRef, {
          type: type || null,
          subtype: decoded.subtype || null,
          environment: env,
          receivedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    };
    const notifSnap = notifRef ? await tx.get(notifRef) : null;
    if (notifSnap && notifSnap.exists) return { outcome: 'duplicate' };

    // Log-only types (and anything unhandled): record + log, no user lookup.
    if (!IAP_GRANT_TYPES.has(type) && !IAP_REVOKE_TYPES.has(type)) {
      writeDedupe();
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] logged', {
        type,
        subtype: decoded.subtype || null,
        environment: env,
      });
      return { outcome: 'logged' };
    }

    if (!txnPayload) {
      writeDedupe();
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] no transaction info for', type);
      return { outcome: 'no_transaction' };
    }

    // --- reads: find the user + current premium (+ revoke extras) -------
    const origTx = txnPayload.originalTransactionId;
    const userSnap = await tx.get(
      db.collection(IAP_TXNS_COLLECTION).where('originalTransactionId', '==', origTx).limit(1)
    );
    if (userSnap.empty) {
      writeDedupe();
      // No record yet (client verify never succeeded for this purchase) —
      // the notification cannot be mapped to a user. The client's
      // reconcile-on-open (§5.3.3) covers this case by re-verifying.
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] unmapped originalTransactionId', origTx);
      return { outcome: 'unmapped' };
    }
    const uid = userSnap.docs[0].data().uid;
    const progressRef = db.collection('kanji_progress').doc(uid);
    const progressSnap = await tx.get(progressRef);
    const current = progressSnap.exists ? progressSnap.data().premium : null;

    // Revoke path needs two more reads before any write.
    let otherGrant = null;
    let refundedSnap = null;
    if (IAP_REVOKE_TYPES.has(type)) {
      otherGrant = await findBestOtherGrantTx(tx, db, uid, txnPayload.transactionId);
      const refundedRef = db.collection(IAP_TXNS_COLLECTION).doc(txnPayload.transactionId);
      refundedSnap = await tx.get(refundedRef);
    }

    // --- writes ----------------------------------------------------------
    // Grant path first: the grant core does its own reads before its
    // writes, so it must run BEFORE the dedupe write.
    if (IAP_GRANT_TYPES.has(type)) {
      let r;
      try {
        r = await processVerifiedTransactionTx(tx, db, txnPayload, uid, {
          clearRevocation: type === 'REFUND_REVERSED',
        });
      } catch (e) {
        if (e && typeof e.code === 'string' && e.code.startsWith('IAP_BAD_')) {
          // Deterministically bad transaction (wrong bundle/product/ids)
          // — record the notification and stop; Apple's retry would fail
          // the same way.
          writeDedupe();
          return { outcome: 'bad_transaction', reason: e.code };
        }
        throw e;
      }
      if (r.wrongAccount) {
        // m-48, defensive only: uid here comes from the stored txn
        // record, so a mismatch means inconsistent data — never report
        // 'granted' for a transaction that is not this user's.
        writeDedupe();
        return { outcome: 'wrong_account' };
      }
      writeDedupe();
      return { outcome: 'granted', ...r };
    }

    // Revoke path (REFUND / REVOKE / EXPIRED / GRACE_PERIOD_EXPIRED).
    if (type === 'REFUND' || type === 'REVOKE') {
      if (refundedSnap && refundedSnap.exists) {
        tx.update(db.collection(IAP_TXNS_COLLECTION).doc(txnPayload.transactionId), {
          revocationDate:
            typeof txnPayload.revocationDate === 'number'
              ? txnPayload.revocationDate
              : Date.now(),
        });
      }
    }
    // Revoke ONLY when the current grant came from this transaction
    // (origTx match). A mismatch means the active grant is a different
    // purchase (e.g. a later web/IAP buy) — keep it.
    if (!current || current.origTx !== origTx) {
      writeDedupe();
      return { outcome: 'revoke_skipped' };
    }
    if (otherGrant) {
      // Another still-valid purchase exists — re-grant it instead of
      // leaving the user with nothing.
      tx.set(
        progressRef,
        {
          premium: {
            plan: otherGrant.plan,
            since: admin.firestore.Timestamp.fromMillis(
              typeof otherGrant.purchaseDate === 'number'
                ? otherGrant.purchaseDate
                : Date.now()
            ),
            until:
              otherGrant.untilMs === null
                ? null
                : admin.firestore.Timestamp.fromMillis(otherGrant.untilMs),
            source: 'iap',
            origTx: otherGrant.originalTransactionId,
          },
        },
        { merge: true }
      );
      writeDedupe();
      return { outcome: 'revoked_regranted' };
    }
    tx.update(progressRef, { premium: admin.firestore.FieldValue.delete() });
    writeDedupe();
    return { outcome: 'revoked' };
  });
}

// ---------------------------------------------------------------------------
// appleVerifyPurchase (gen 2, onCall) — verify a StoreKit 2 purchase.
//
//   call { jws } (or { jwsRepresentation }) — JWS from the NativePurchases
//   plugin transaction. Auth required (Firebase ID token, onCall).
//
//   200 { ok:true, plan, until }            — Premium granted (or already
//     active via an existing grant); `until` is ms since epoch or null
//     for lifetime. `replay:true` when the transaction was already known.
//   200 { ok:false, plan, until, sandbox:true }
//                                           — sandbox/test transaction:
//     recorded, but NEVER grants real Premium.
//   200 { ok:false, ... }                   — revoked / expired transaction.
//   200 { ok:false, plan, until, wrongAccount:true }
//                                           — the transaction belongs to a
//     different account (m-48): the caller replays someone else's JWS.
//     NEVER show "Mua thành công!" for this — no Premium was granted.
//     First-verifier-wins: the original owner's record is untouched.
//   unauthenticated                         — no Firebase login.
//   invalid-argument                        — missing JWS.
//   failed-precondition                     — JWS fails Apple verification,
//     wrong bundle/product, or IAP not configured (APPLE_APP_ID missing).
// Deploy: firebase deploy --only functions:appleVerifyPurchase
// ---------------------------------------------------------------------------
exports.appleVerifyPurchase = onCall(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Cần đăng nhập để mua Premium.');
    }
    const data = request.data || {};
    const jws =
      typeof data.jws === 'string'
        ? data.jws
        : typeof data.jwsRepresentation === 'string'
          ? data.jwsRepresentation
          : '';
    if (!jws) {
      throw new HttpsError('invalid-argument', 'Thiếu thông tin giao dịch (JWS).');
    }
    let verified;
    try {
      verified = await verifyIapTransaction(jws);
    } catch (e) {
      if (e && e.code === 'IAP_NOT_CONFIGURED') {
        throw new HttpsError(
          'failed-precondition',
          'IAP chưa cấu hình xong trên máy chủ (thiếu App Store App ID). Thử lại sau.'
        );
      }
      // eslint-disable-next-line no-console
      console.log('[appleVerifyPurchase] JWS verification failed', e && e.message);
      throw new HttpsError(
        'failed-precondition',
        'Không xác thực được giao dịch với Apple. Thử lại sau ít phút.'
      );
    }
    try {
      const result = await processVerifiedTransaction(
        admin.firestore(),
        verified.payload,
        request.auth.uid
      );
      return {
        ok: result.ok,
        plan: result.plan,
        until: result.untilMs ?? null,
        ...(result.sandbox ? { sandbox: true } : {}),
        ...(result.replay ? { replay: true } : {}),
        ...(result.revoked ? { revoked: true } : {}),
        ...(result.expired ? { expired: true } : {}),
        // m-48: the transaction belongs to another account — the client
        // must show an error, never "Mua thành công!".
        ...(result.wrongAccount ? { wrongAccount: true } : {}),
      };
    } catch (e) {
      if (e && typeof e.code === 'string' && e.code.startsWith('IAP_BAD_')) {
        throw new HttpsError(
          'failed-precondition',
          'Giao dịch không hợp lệ (sai ứng dụng hoặc sản phẩm).'
        );
      }
      // eslint-disable-next-line no-console
      console.error('[appleVerifyPurchase] error', e);
      throw new HttpsError('internal', 'Lỗi máy chủ khi xác thực giao dịch. Thử lại sau ít phút.');
    }
  }
);

// ---------------------------------------------------------------------------
// appleNotifications (gen 2, onRequest) — App Store Server Notifications V2.
//
// Apple POSTs { signedPayload } here (same URL for production + sandbox in
// App Store Connect — data.environment distinguishes them). The signed
// payload + nested transaction/renewal JWS are verified with the Server
// Library BEFORE anything is trusted; unverifiable payloads get 400 (no
// state change). Dedupe by notificationUUID (Apple retries up to 5x).
// TEST notifications (sent when the URL is saved in ASC) just get 200.
//   200 { ok:true, outcome } — processed (outcome: granted/revoked/logged/
//     duplicate/unmapped/... — see processAppleNotification).
//   400 { error:'invalid_payload' }    — no signedPayload.
//   400 { error:'verification_failed' }— JWS not Apple-signed.
//   405 — non-POST. 500 — Firestore error (Apple retries; dedupe is safe).
//   429 { ok:false, error:'throttled' } (+ Retry-After: 60) — m-50:
//     per-IP rate limit hit; Apple retries, so a legitimate burst is
//     redelivered later instead of silently dropped.
// Deploy: firebase deploy --only functions:appleNotifications
// ---------------------------------------------------------------------------
// m-50 (2026-11-21): appleNotifications throttling. The endpoint is public
// by design (Apple cannot authenticate), and every POST forces a JWS
// verification (certificate chain + OCSP fetch, online) before anything is
// trusted — so a scripted flood is a cheap way to burn CPU and outbound
// requests. Lightweight per-IP throttle, mirroring the logVisit (m-41)
// pattern: in-memory Map per instance + the same client-IP helper
// (X-Forwarded-For first). Limit: 60 POSTs/min/IP — far above legitimate
// Apple traffic (this app receives a handful of notifications a day; even
// a mass-renewal burst + Apple's retries stay in single digits per minute
// per sending IP, and Apple sends from many IPs), but low enough that a
// flood from one IP costs at most 60 verifications per minute per
// instance. Throttled calls return 429 + Retry-After: 60 (NOT logVisit's
// 200 — Apple retries non-2xx notifications, so a legitimate burst that
// trips the limit is redelivered later instead of silently dropped; the
// client reconcile-on-open covers any notification still missed).
// Deliberately NOT added: short-term dedupe by payload hash — a retry of
// a notification whose first attempt 500'd (Firestore error) MUST be
// re-processed, and a hash cache cannot tell that from a duplicate; the
// notificationUUID dedupe in Firestore (after verify) already covers true
// duplicates. Same known limits as m-41: per-instance, and users behind
// carrier NAT share one IP (60/min is generous enough for that).
// Check order: method first (a GET flood must not consume the POST
// budget of a shared NAT IP), then throttle, then the expensive verify.
// ---------------------------------------------------------------------------
const APPLE_NOTIF_PER_MIN = 60;
const APPLE_NOTIF_WINDOW_MS = 60 * 1000;
const _appleNotifHits = new Map(); // ip -> { count, windowStart }

function appleNotificationsThrottled(ip) {
  const now = Date.now();
  // Opportunistic sweep so the map can't grow unboundedly.
  if (_appleNotifHits.size > 5000) {
    for (const [k, v] of _appleNotifHits) {
      if (now - v.windowStart >= APPLE_NOTIF_WINDOW_MS) _appleNotifHits.delete(k);
    }
  }
  const rec = _appleNotifHits.get(ip);
  if (!rec || now - rec.windowStart >= APPLE_NOTIF_WINDOW_MS) {
    _appleNotifHits.set(ip, { count: 1, windowStart: now });
    return false;
  }
  rec.count += 1;
  return rec.count > APPLE_NOTIF_PER_MIN;
}

async function appleNotificationsHandler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  // m-50: throttle BEFORE any JWS verification (the expensive step).
  if (appleNotificationsThrottled(logVisitClientIp(req))) {
    res.status(429).set('Retry-After', '60').json({ ok: false, error: 'throttled' });
    return;
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
    const signedPayload = body.signedPayload;
    if (typeof signedPayload !== 'string' || !signedPayload) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    let decoded;
    try {
      decoded = await verifyIapNotification(signedPayload);
    } catch (e) {
      if (e && e.code === 'IAP_NOT_CONFIGURED') {
        // Production notification arrived before APPLE_APP_ID is set —
        // 500 so Apple retries after the config lands (dedupe is safe).
        // eslint-disable-next-line no-console
        console.log('[appleNotifications] IAP_NOT_CONFIGURED — production notification deferred');
        res.status(500).json({ error: 'not_configured' });
        return;
      }
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] verification failed', e && e.message);
      res.status(400).json({ error: 'verification_failed' });
      return;
    }
    // TEST notifications (Apple sends one when the URL is saved in ASC):
    // acknowledge only — no transaction, no state change.
    if (decoded.notificationType === 'TEST') {
      // eslint-disable-next-line no-console
      console.log('[appleNotifications] TEST notification received', {
        uuid: decoded.notificationUUID || null,
        environment: (decoded.data && decoded.data.environment) || null,
      });
      res.status(200).json({ ok: true });
      return;
    }
    try {
      const outcome = await processAppleNotification(admin.firestore(), decoded);
      res.status(200).json({ ok: true, outcome: outcome.outcome });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[appleNotifications] processing error', e);
      res.status(500).json({ error: 'internal' });
    }
}

exports.appleNotifications = onRequest(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
  },
  appleNotificationsHandler
);

// ---------------------------------------------------------------------------
// submitInbox (gen 2, onRequest) — server-side inbox for error reports +
// feedback (m-51, 2026-11-21). Replaces direct client writes to
// sk_reports / sk_feedback (anonymous flood vector: the rules can only
// validate shape, not rate). The client POSTs { kind, doc }; the server
// validates, stamps createdAt itself, and writes with the Admin SDK.
//
//   POST { kind: "report"|"feedback", doc: {...} }
//   200 { ok:true, id }                          — doc written (id = new doc id)
//   200 { ok:false, error:"throttled" }          — per-IP rate limit hit
//   400 { ok:false, error:"invalid", detail }    — bad kind/doc (detail: short reason)
//   405 { error:"method_not_allowed" }           — non-POST
//   500 { ok:false, error:"internal" }           — Firestore write failed
//
// Validation MIRRORS isValidReport / isValidFeedback in
// rules/firestore-baseline.rules (same required fields, same length caps),
// with two deliberate server-side differences:
//   1. createdAt is NOT required from the client and is ALWAYS overwritten
//      with FieldValue.serverTimestamp() (anti-backdate; a JSON client
//      cannot send a serverTimestamp sentinel anyway).
//   2. uid is STRIPPED from the stored doc. The endpoint is anonymous, so
//      a client-supplied uid is untrusted by construction; storing it
//      would let a script file reports that look like they came from a
//      real user. (The old rules allowed uid only when it matched the
//      signed-in user — impossible to check without auth here. If the
//      client ever authenticates this call, a v2 can accept the uid from
//      a verified ID token instead.)
//   Extra fields pass through unchanged (same as the rules, which do not
//   restrict them), except uid (stripped) and createdAt (overwritten).
//
// Throttle: mirror of the logVisit (m-41) pattern, two windows —
//   burst 10/min/IP + 30/hour/IP. The client already limits itself to
//   5/hour/device, so the server limits are only a backstop against
//   scripts; 30/hour still allows ~6 devices behind one carrier-NAT IP to
//   each report at the max client rate, and 10/min lets a real user file
//   several reports in a row (one per question) without tripping.
//   Throttled calls return 200 { ok:false, error:"throttled" } (mirror
//   logVisit — NOT 429: the client reads this body to show "gửi nhiều
//   quá, thử lại sau" instead of a generic error, and a retry would only
//   re-spend budget).
//   Check order: method first (a GET flood must not consume the POST
//   budget of a shared NAT IP), then throttle, then validation/write.
//
// CORS (coordinator fix 2026-11-21 — KHONG mirror logVisit): unlike
//   logVisit (fire-and-forget, the client never reads the response), the
//   app MUST read this response — ok vs throttled vs invalid drives the
//   "đã gửi" UI, the localStorage log, and the fbSaveLocal fallback.
//   With no CORS headers a normal browser fetch cannot read the body at
//   all (and no-cors mode returns an opaque response), so allowed app
//   origins get Access-Control-Allow-Origin on EVERY response (success,
//   throttled, invalid, 405) and OPTIONS preflights get 204.
//   CORS is not a security boundary here (anyone can curl the endpoint);
//   it only lets the real app read its own responses. The rawBody parse
//   path is kept for robustness (no-cors callers still write fine, they
//   just cannot read the result).
// Deploy: firebase deploy --only functions:submitInbox
// URL: https://asia-northeast1-donghung-3208d.cloudfunctions.net/submitInbox
// ---------------------------------------------------------------------------
const SUBMIT_INBOX_PER_MIN = 10;
const SUBMIT_INBOX_PER_HOUR = 30;
const SUBMIT_INBOX_MIN_MS = 60 * 1000;
const SUBMIT_INBOX_HOUR_MS = 60 * 60 * 1000;
// Origins allowed to READ submitInbox responses (CORS). The app runs on
// sorakanji.com (GitHub Pages custom domain) and donghung94.github.io
// (preview); anything else gets no Allow-Origin header (curl still works).
const SUBMIT_INBOX_ALLOWED_ORIGINS = new Set([
  'https://sorakanji.com',
  'https://www.sorakanji.com',
  'https://donghung94.github.io',
]);
// ip -> { minCount, minStart, hourCount, hourStart }
const _submitInboxHits = new Map();

let _submitInboxDbOverride = null; // test-only: fake Firestore

/** Test-only: inject a fake Firestore (null restores the real one). */
function setSubmitInboxDbOverrideForTests(db) {
  _submitInboxDbOverride = db || null;
}

function submitInboxDb() {
  return _submitInboxDbOverride || admin.firestore();
}

/** Two-window per-IP throttle (mirror logVisit, m-41). `nowMs` is a
 *  test-only time override (defaults to Date.now()). */
function submitInboxThrottled(ip, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  // Opportunistic sweep so the map can't grow unboundedly.
  if (_submitInboxHits.size > 5000) {
    for (const [k, v] of _submitInboxHits) {
      if (now - v.hourStart >= SUBMIT_INBOX_HOUR_MS) _submitInboxHits.delete(k);
    }
  }
  let rec = _submitInboxHits.get(ip);
  if (!rec || now - rec.hourStart >= SUBMIT_INBOX_HOUR_MS) {
    rec = { minCount: 1, minStart: now, hourCount: 1, hourStart: now };
    _submitInboxHits.set(ip, rec);
    return false;
  }
  if (now - rec.minStart >= SUBMIT_INBOX_MIN_MS) {
    rec.minCount = 1;
    rec.minStart = now;
  } else {
    rec.minCount += 1;
  }
  rec.hourCount += 1;
  return rec.minCount > SUBMIT_INBOX_PER_MIN || rec.hourCount > SUBMIT_INBOX_PER_HOUR;
}

function inboxIsString(v, max, min) {
  return (
    typeof v === 'string' && v.length >= (min === undefined ? 0 : min) && v.length <= max
  );
}

/** Validate one inbox doc, mirroring isValidReport / isValidFeedback in
 *  rules/firestore-baseline.rules. Returns null when valid, else a short
 *  detail string for the 400 response. `createdAt` is deliberately NOT
 *  checked here (the server stamps it — see the header comment). */
function validateInboxDoc(kind, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'doc must be an object';
  if (kind === 'report') {
    // Mirror isValidReport: required keys level/test/part/qIndex/question/
    // options/message/deviceId (+ createdAt in rules, server-stamped here).
    for (const k of ['level', 'test', 'part', 'qIndex', 'question', 'options', 'message', 'deviceId']) {
      if (!(k in doc) || doc[k] === undefined || doc[k] === null) return `missing ${k}`;
    }
    if (!inboxIsString(doc.level, 10, 1)) return 'level must be a string of 1-10 chars';
    // test/part: presence only in the rules (type may vary) — same here.
    if (!Number.isInteger(doc.qIndex) || doc.qIndex < 0) return 'qIndex must be an int >= 0';
    if (!inboxIsString(doc.question, 10000, 1)) return 'question must be a string of 1-10000 chars';
    if (!Array.isArray(doc.options) || doc.options.length < 1 || doc.options.length > 10) {
      return 'options must be a list of 1-10 items';
    }
    if (!inboxIsString(doc.message, 2000, 1)) return 'message must be a string of 1-2000 chars';
    if (!inboxIsString(doc.deviceId, 128, 1)) return 'deviceId must be a string of 1-128 chars';
    return null;
  }
  if (kind === 'feedback') {
    // Mirror isValidFeedback: required keys text/ctx/deviceId (+ createdAt
    // in rules, server-stamped here).
    for (const k of ['text', 'ctx', 'deviceId']) {
      if (!(k in doc) || doc[k] === undefined || doc[k] === null) return `missing ${k}`;
    }
    if (!inboxIsString(doc.text, 2000, 1)) return 'text must be a string of 1-2000 chars';
    if (!inboxIsString(doc.ctx, 500, 0)) return 'ctx must be a string of at most 500 chars';
    if (!inboxIsString(doc.deviceId, 128, 1)) return 'deviceId must be a string of 1-128 chars';
    return null;
  }
  return 'bad kind';
}

/** Parse the POST body. application/json callers arrive as req.body;
 *  no-cors browser callers send text/plain, which Express leaves
 *  unparsed — those arrive via req.rawBody (Buffer). */
function parseInboxBody(req) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b) && Object.keys(b).length > 0) return b;
  const raw = req.rawBody;
  if (raw) {
    try {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {
      // fall through to invalid
    }
  }
  return null;
}

async function submitInboxHandler(req, res) {
  // CORS first (see header comment): allowed app origins may read every
  // response; OPTIONS preflights end here with 204.
  const origin = req.headers && req.headers.origin;
  const corsAllowed =
    typeof origin === 'string' && SUBMIT_INBOX_ALLOWED_ORIGINS.has(origin);
  if (corsAllowed) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    if (corsAllowed) {
      res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '86400');
    }
    res.status(204).send('');
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  // m-51: throttle before any validation/write (mirror logVisit).
  if (submitInboxThrottled(logVisitClientIp(req))) {
    res.status(200).json({ ok: false, error: 'throttled' });
    return;
  }
  const body = parseInboxBody(req);
  const kind = body && body.kind;
  const doc = body && body.doc;
  const collection =
    kind === 'report' ? 'sk_reports' : kind === 'feedback' ? 'sk_feedback' : null;
  const detail = collection ? validateInboxDoc(kind, doc) : 'bad kind';
  if (!collection || detail) {
    res.status(400).json({ ok: false, error: 'invalid', detail: detail || 'bad kind' });
    return;
  }
  try {
    const stored = { ...doc };
    delete stored.uid; // anonymous endpoint — never trust a client uid
    stored.createdAt = admin.firestore.FieldValue.serverTimestamp();
    const ref = await submitInboxDb().collection(collection).add(stored);
    res.status(200).json({ ok: true, id: ref.id });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[submitInbox] write error', e);
    res.status(500).json({ ok: false, error: 'internal' });
  }
}

exports.submitInbox = onRequest(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 30,
    minInstances: 0,
    maxInstances: 10,
  },
  submitInboxHandler
);

// ---------------------------------------------------------------------------
// Admin chat 1:1 + FCM push (v1, 2026-11-22) — admin-chat-v1/DESIGN.md §2.
// Collections: sk_chats/{uid} (thread) + sk_chats/{uid}/messages/{msgId}
// (messages; client writes are denied by rules, only these functions write)
// + sk_fcm_tokens/{uid}/devices/{deviceId} (FCM tokens, client writes its
// own token — see firestore.rules).
//
//   sendAdminChatMessage — onCall gen 2. Learner sends to their own thread
//     (toUid absent or == auth.uid); admin replies to a learner thread
//     (toUid required, thread must exist). Text 1-1000 chars, server
//     throttle 3s/msg + 10/min + 60/hour per uid.
//   markAdminChatRead — onCall gen 2. Zeroes the caller's unread counter
//     only when lastAt <= lastSeenAt (anti-race: a message arriving after
//     lastSeenAt keeps its unread count).
//   onAdminChatMessage — Firestore trigger on message create. Pushes via
//     FCM: learner message -> BOTH admins; admin reply -> the learner.
//     Prunes dead tokens (not-registered / invalid-registration-token).
// Deploy: firebase deploy --only functions:sendAdminChatMessage,functions:markAdminChatRead,functions:onAdminChatMessage
// ---------------------------------------------------------------------------
// Admin SoraKanji — same 2 UIDs as firestore.rules isAdmin(), mobile
// ADMIN_UIDS and web SK_ADMIN_UIDS. Shared by all 3 chat functions.
const ADMIN_UIDS = ['xSqrzV8AKHdi8yNs0mlcw885N492', 'kymtRAzDs9RefxtoREh5sa6fE142'];
const ADMIN_CHAT_MIN_GAP_MS = 3000;
const ADMIN_CHAT_PER_MIN = 10;
const ADMIN_CHAT_PER_HOUR = 60;
const ADMIN_CHAT_MIN_MS = 60 * 1000;
const ADMIN_CHAT_HOUR_MS = 60 * 60 * 1000;
const ADMIN_CHAT_MAX_TEXT = 1000;
const ADMIN_CHAT_SNIPPET_LEN = 120; // thread lastMsg
const ADMIN_CHAT_PUSH_SNIPPET_LEN = 100; // FCM notification body
// uid -> { lastAt, minCount, minStart, hourCount, hourStart }
const _adminChatHits = new Map();

let _adminChatDbOverride = null; // test-only: fake Firestore
let _adminChatAuthOverride = null; // test-only: fake Auth (getUser)
let _adminChatMessagingOverride = null; // test-only: fake Messaging

/** Test-only: inject a fake Firestore (null restores the real one). */
function setAdminChatDbOverrideForTests(db) {
  _adminChatDbOverride = db || null;
}

/** Test-only: inject a fake Auth (null restores the real one). */
function setAdminChatAuthOverrideForTests(auth) {
  _adminChatAuthOverride = auth || null;
}

/** Test-only: inject a fake Messaging (null restores the real one). */
function setAdminChatMessagingOverrideForTests(messaging) {
  _adminChatMessagingOverride = messaging || null;
}

function adminChatDb() {
  return _adminChatDbOverride || admin.firestore();
}

function adminChatAuth() {
  return _adminChatAuthOverride || admin.auth();
}

function adminChatMessaging() {
  return _adminChatMessagingOverride || admin.messaging();
}

/** Per-uid throttle (mirror submitInboxThrottled + a min gap): at least
 *  3s between messages, at most 10/min and 60/hour. `nowMs` is a test-only
 *  time override (defaults to Date.now()). A gap-throttled call does NOT
 *  consume quota (lastAt/counts are left untouched). */
function adminChatThrottled(uid, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  // Opportunistic sweep so the map can't grow unboundedly.
  if (_adminChatHits.size > 5000) {
    for (const [k, v] of _adminChatHits) {
      if (now - v.hourStart >= ADMIN_CHAT_HOUR_MS) _adminChatHits.delete(k);
    }
  }
  let rec = _adminChatHits.get(uid);
  if (!rec || now - rec.hourStart >= ADMIN_CHAT_HOUR_MS) {
    rec = { lastAt: now, minCount: 1, minStart: now, hourCount: 1, hourStart: now };
    _adminChatHits.set(uid, rec);
    return false;
  }
  if (now - rec.lastAt < ADMIN_CHAT_MIN_GAP_MS) return true;
  rec.lastAt = now;
  if (now - rec.minStart >= ADMIN_CHAT_MIN_MS) {
    rec.minCount = 1;
    rec.minStart = now;
  } else {
    rec.minCount += 1;
  }
  rec.hourCount += 1;
  return rec.minCount > ADMIN_CHAT_PER_MIN || rec.hourCount > ADMIN_CHAT_PER_HOUR;
}

/** Validate chat text. Returns the trimmed text when valid, else null. */
function validateChatText(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t.length < 1 || t.length > ADMIN_CHAT_MAX_TEXT) return null;
  return t;
}

function chatSnippet(text, len) {
  return text.length > len ? text.slice(0, len) : text;
}

/** Build the FCM notification payload for a new chat message.
 *  `from` is "user" | "admin". Data values must be strings (FCM rule). */
function buildChatPushPayload(from, text, uid) {
  const title =
    from === 'user' ? 'Tin nhắn mới từ học viên' : 'Admin SoraKanji đã trả lời';
  return {
    notification: { title, body: chatSnippet(text, ADMIN_CHAT_PUSH_SNIPPET_LEN) },
    data: { type: 'adminchat', uid },
  };
}

async function sendAdminChatMessageHandler(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Cần đăng nhập để nhắn tin cho admin.');
  }
  const senderUid = request.auth.uid;
  const data = request.data || {};
  const text = validateChatText(data.text);
  if (text === null) {
    throw new HttpsError('invalid-argument', 'Tin nhắn phải từ 1 đến 1000 ký tự.');
  }
  const isAdmin = ADMIN_UIDS.indexOf(senderUid) >= 0;
  let targetUid;
  let from;
  if (isAdmin) {
    // Admin reply: toUid (the learner's uid) is required.
    if (typeof data.toUid !== 'string' || !data.toUid) {
      throw new HttpsError('invalid-argument', 'Thiếu uid học viên (toUid).');
    }
    targetUid = data.toUid;
    from = 'admin';
  } else {
    // Learner: toUid absent or == own uid; never another learner's thread.
    if (data.toUid !== undefined && data.toUid !== null && data.toUid !== senderUid) {
      throw new HttpsError(
        'permission-denied',
        'Không gửi được tin vào đoạn chat của người khác.'
      );
    }
    targetUid = senderUid;
    from = 'user';
  }
  if (adminChatThrottled(senderUid)) {
    throw new HttpsError(
      'resource-exhausted',
      'Bạn gửi tin quá nhanh. Chờ vài giây rồi thử lại.'
    );
  }
  const db = adminChatDb();
  const threadRef = db.collection('sk_chats').doc(targetUid);
  const threadSnap = await threadRef.get();
  if (!threadSnap.exists && from === 'admin') {
    throw new HttpsError('not-found', 'Đoạn chat này chưa tồn tại.');
  }
  // New thread: resolve the learner's display name/email for the admin
  // inbox (best effort — fall back to the uid).
  let userName = targetUid;
  let userEmail = '';
  if (!threadSnap.exists) {
    try {
      const user = await adminChatAuth().getUser(targetUid);
      userName = (user && (user.displayName || user.email)) || targetUid;
      userEmail = (user && user.email) || '';
    } catch (_) {
      // getUser failed (deleted account?) — keep the uid fallback.
    }
  }
  const msgRef = threadRef.collection('messages').doc();
  const now = admin.firestore.FieldValue.serverTimestamp();
  const snippet = chatSnippet(text, ADMIN_CHAT_SNIPPET_LEN);
  // Unread counters are read-then-set inside the transaction (no
  // FieldValue.increment — keeps the update testable with a fake
  // Firestore and is still race-safe: the transaction retries on
  // conflicting writes).
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(threadRef);
    tx.set(msgRef, { from, senderUid, text, createdAt: now });
    if (!snap.exists) {
      tx.set(threadRef, {
        userUid: targetUid,
        userName,
        userEmail,
        lastMsg: snippet,
        lastAt: now,
        lastFrom: from,
        unreadUser: from === 'admin' ? 1 : 0,
        unreadAdmin: from === 'user' ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      const d = snap.data() || {};
      tx.update(threadRef, {
        lastMsg: snippet,
        lastAt: now,
        lastFrom: from,
        unreadUser: (d.unreadUser || 0) + (from === 'admin' ? 1 : 0),
        unreadAdmin: (d.unreadAdmin || 0) + (from === 'user' ? 1 : 0),
        updatedAt: now,
      });
    }
  });
  return { ok: true, id: msgRef.id };
}

exports.sendAdminChatMessage = onCall(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
  },
  sendAdminChatMessageHandler
);

async function markAdminChatReadHandler(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Cần đăng nhập.');
  }
  const callerUid = request.auth.uid;
  const data = request.data || {};
  const uid = data.uid;
  const lastSeenAt = data.lastSeenAt;
  if (typeof uid !== 'string' || !uid) {
    throw new HttpsError('invalid-argument', 'Thiếu uid của đoạn chat.');
  }
  if (typeof lastSeenAt !== 'number' || !Number.isFinite(lastSeenAt)) {
    throw new HttpsError('invalid-argument', 'Thiếu lastSeenAt (ms).');
  }
  const isAdmin = ADMIN_UIDS.indexOf(callerUid) >= 0;
  if (!isAdmin && uid !== callerUid) {
    throw new HttpsError(
      'permission-denied',
      'Không đánh dấu đã đọc đoạn chat của người khác.'
    );
  }
  const db = adminChatDb();
  const threadRef = db.collection('sk_chats').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(threadRef);
    if (!snap.exists) return; // nothing to mark — idempotent no-op
    const d = snap.data() || {};
    const lastAt = d.lastAt;
    const lastAtMs =
      lastAt && typeof lastAt.toMillis === 'function' ? lastAt.toMillis() : null;
    // Only zero the counter when the caller has seen everything up to
    // lastAt — a message arriving after lastSeenAt keeps its unread.
    if (lastAtMs !== null && lastAtMs > lastSeenAt) return;
    const field = isAdmin ? 'unreadAdmin' : 'unreadUser';
    if ((d[field] || 0) === 0) return;
    tx.update(threadRef, { [field]: 0 });
  });
  return { ok: true };
}

exports.markAdminChatRead = onCall(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
  },
  markAdminChatReadHandler
);

// FCM error codes that mean the token is dead and must be pruned.
const FCM_DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/** Send one chat push payload to every device of one recipient, pruning
 *  dead tokens. `messaging` is admin.messaging() (injectable for tests). */
async function sendChatPushToRecipient(db, messaging, recipientUid, payload) {
  const snap = await db
    .collection('sk_fcm_tokens')
    .doc(recipientUid)
    .collection('devices')
    .get();
  if (snap.empty) return { sent: 0, pruned: 0 };
  const docs = snap.docs.filter((d) => {
    const t = (d.data() || {}).token;
    return typeof t === 'string' && t.length > 0;
  });
  if (docs.length === 0) return { sent: 0, pruned: 0 };
  const tokens = docs.map((d) => d.data().token);
  const res = await messaging.sendEachForMulticast({
    tokens,
    notification: payload.notification,
    data: payload.data,
  });
  let pruned = 0;
  const deletes = [];
  (res.responses || []).forEach((r, i) => {
    if (r && !r.success && r.error && FCM_DEAD_TOKEN_CODES.has(r.error.code)) {
      deletes.push(docs[i].ref.delete());
      pruned += 1;
    }
  });
  if (deletes.length > 0) await Promise.all(deletes);
  return { sent: res.successCount || 0, pruned };
}

async function onAdminChatMessageHandler(event) {
  const snap = event.data;
  if (!snap) return;
  const msg = snap.data() || {};
  const uid = (event.params && event.params.uid) || '';
  const text = typeof msg.text === 'string' ? msg.text : '';
  const from = msg.from === 'admin' ? 'admin' : 'user';
  const senderUid = typeof msg.senderUid === 'string' ? msg.senderUid : '';
  const payload = buildChatPushPayload(from, text, uid);
  const db = adminChatDb();
  const messaging = adminChatMessaging();
  const recipients = from === 'user' ? ADMIN_UIDS : [uid];
  for (const recipientUid of recipients) {
    if (recipientUid === senderUid) continue; // never push to the sender
    try {
      await sendChatPushToRecipient(db, messaging, recipientUid, payload);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[onAdminChatMessage] push failed for', recipientUid, e && e.message);
    }
  }
}

exports.onAdminChatMessage = onDocumentCreated(
  {
    document: 'sk_chats/{uid}/messages/{msgId}',
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
  },
  onAdminChatMessageHandler
);

// ---------------------------------------------------------------------------
// verifyApplePurchase (gen 2, onCall) — Tokutei Gino IAP verification.
//
// The Tokutei iOS app (bundle com.donghung.tokuteikensetsu) uses
// cordova-plugin-purchase and sends ONLY a StoreKit transactionId:
//   call { transactionId: "<digits>" }  ->  { ok: true } on success.
// This is a DIFFERENT contract from Sora's appleVerifyPurchase above (which
// takes a client-supplied JWS): here the server fetches the signed
// transaction itself from Apple's App Store Server API
// (GET /inApps/v1/transactions/{id}), verifies the returned JWS with the
// App Store Server Library, and only then grants Premium.
//
// App Store Server API auth: ES256 JWT minted from the App Store Connect
// API key (kid 79GG7FGR7A, iss 730f5dca-...); the .p8 private key lives in
// Secret Manager (APPLE_API_PRIVATE_KEY) and is NEVER logged. Production
// host is tried first, sandbox second (TestFlight / App Review purchases
// are sandbox transactions; until the app is released the production host
// may not serve them). SANDBOX TRANSACTIONS DO GRANT for Tokutei — that is
// the whole point of this handler (reviewers buy in sandbox); the serving
// environment is recorded on the dedupe doc for audit.
//
// Grant contract (Tokutei, mirrors activateTkOrder): users/{uid} merge
// { isPremium: true, premiumUntil: null } (lifetime). Dedupe / first-
// verifier-wins via tk_iap_txns/{transactionId}: a replay by the SAME uid
// returns { ok: true, replay: true }; a transaction already claimed by a
// DIFFERENT uid returns { ok: false, wrongAccount: true } (no grant).
// Deploy: firebase deploy --only functions:verifyApplePurchase
// ---------------------------------------------------------------------------
const TK_IAP_BUNDLE_ID = 'com.donghung.tokuteikensetsu';
const TK_IAP_PRODUCT_ID = 'com.donghung.tokuteikensetsu.premium.lifetime';
// Sản phẩm Premium theo ngành (2026-12-08): ngành suy ra từ productId
// trong payload Apple ĐÃ KIỂM CHỨNG — không tin industry client gửi lên.
const TK_IAP_PRODUCTS = {
  'com.donghung.tokuteikensetsu.premium.lifetime': 'xd',
  'com.donghung.tokuteikensetsu.premium.food.lifetime': 'tp',
};
const TK_IAP_APP_APPLE_ID = 6838739442;
const TK_ASC_KEY_ID = '79GG7FGR7A';
const TK_ASC_ISSUER_ID = '730f5dca-fe12-49ac-b23c-d2da32c3dbf3';
const TK_IAP_TXNS_COLLECTION = 'tk_iap_txns';

let _tkAppleJwt = null; // cached App Store Server API JWT (module scope)
let _tkAppleJwtExp = 0; // seconds since epoch

function tkBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Mint (or reuse a cached) App Store Server API JWT for Tokutei. */
function tkAppleServerJwt() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (_tkAppleJwt && _tkAppleJwtExp - nowSec > 60) return _tkAppleJwt;
  const privateKey = process.env.APPLE_API_PRIVATE_KEY || '';
  if (!privateKey) {
    throw new HttpsError(
      'failed-precondition',
      'IAP chưa cấu hình xong trên máy chủ (thiếu khóa Apple). Thử lại sau.'
    );
  }
  const header = { alg: 'ES256', kid: TK_ASC_KEY_ID, typ: 'JWT' };
  const iat = nowSec;
  const exp = iat + 1200; // 20 min (Apple allows up to 60)
  const payload = {
    iss: TK_ASC_ISSUER_ID,
    iat,
    exp,
    aud: 'appstoreconnect-v1',
    bid: TK_IAP_BUNDLE_ID,
  };
  const signingInput =
    tkBase64Url(JSON.stringify(header)) + '.' + tkBase64Url(JSON.stringify(payload));
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  _tkAppleJwt = signingInput + '.' + tkBase64Url(signature);
  _tkAppleJwtExp = exp;
  return _tkAppleJwt;
}

/** Fetch the signed transaction from Apple. Returns
 *  { jws, environment: 'production' | 'sandbox' } or throws HttpsError. */
async function tkFetchSignedTransaction(transactionId) {
  const jwt = tkAppleServerJwt();
  const hosts = [
    ['production', 'https://api.storekit.itunes.apple.com'],
    ['sandbox', 'https://api.storekit-sandbox.itunes.apple.com'],
  ];
  let lastStatus = 0;
  let saw404 = true;
  for (const [environment, host] of hosts) {
    let res;
    try {
      res = await fetch(`${host}/inApps/v1/transactions/${transactionId}`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[verifyApplePurchase] App Store Server API fetch failed', e && e.message);
      throw new HttpsError('internal', 'Không gọi được máy chủ Apple. Thử lại sau ít phút.');
    }
    if (res.status === 200) {
      const body = await res.json().catch(() => null);
      if (body && typeof body.signedTransactionInfo === 'string' && body.signedTransactionInfo) {
        return { jws: body.signedTransactionInfo, environment };
      }
      // eslint-disable-next-line no-console
      console.error('[verifyApplePurchase] Apple 200 without signedTransactionInfo');
      throw new HttpsError('internal', 'Máy chủ Apple trả dữ liệu lạ. Thử lại sau ít phút.');
    }
    lastStatus = res.status;
    if (res.status !== 404) saw404 = false;
    // Non-200 (404 = wrong environment, 401 = app not on that host yet):
    // fall through and try the other environment.
  }
  if (saw404) {
    throw new HttpsError('not-found', 'Không tìm thấy giao dịch này ở Apple.');
  }
  // eslint-disable-next-line no-console
  console.error('[verifyApplePurchase] App Store Server API status', lastStatus);
  throw new HttpsError('internal', 'Không lấy được giao dịch từ Apple. Thử lại sau ít phút.');
}

let _tkIapVerifiers = null; // { production, sandbox } for the Tokutei bundle

function getTkIapVerifiers() {
  if (_tkIapVerifiers) return _tkIapVerifiers;
  const roots = [
    fs.readFileSync(path.join(__dirname, 'certs', 'AppleRootCA-G3.cer')),
    fs.readFileSync(path.join(__dirname, 'certs', 'AppleIncRootCertificate.cer')),
  ];
  _tkIapVerifiers = {
    production: new SignedDataVerifier(
      roots,
      true,
      Environment.PRODUCTION,
      TK_IAP_BUNDLE_ID,
      TK_IAP_APP_APPLE_ID
    ),
    sandbox: new SignedDataVerifier(roots, true, Environment.SANDBOX, TK_IAP_BUNDLE_ID),
  };
  return _tkIapVerifiers;
}

exports.verifyApplePurchase = onCall(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    minInstances: 0,
    maxInstances: 10,
    secrets: [appleApiPrivateKey],
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Cần đăng nhập để mua Premium.');
    }
    const uid = request.auth.uid;
    const data = request.data || {};
    const transactionId = String(data.transactionId || '');
    // PREMIUM THEO NGÀNH: ngành được suy ra ở bước 2 từ productId của
    // payload đã kiểm chứng (TK_IAP_PRODUCTS) — tham số industry client gửi
    // (bản app cũ) chỉ còn tính tham khảo, KHÔNG quyết định ngành được cấp.
    if (!/^\d{5,}$/.test(transactionId)) {
      throw new HttpsError('invalid-argument', 'Thiếu mã giao dịch (transactionId).');
    }

    // 1) Fetch + verify the signed transaction with Apple.
    const { jws, environment } = await tkFetchSignedTransaction(transactionId);
    let payload;
    try {
      const verifiers = getTkIapVerifiers();
      const verifier = environment === 'production' ? verifiers.production : verifiers.sandbox;
      payload = await verifier.verifyAndDecodeTransaction(jws);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.log('[verifyApplePurchase] JWS verification failed', e && e.message);
      throw new HttpsError(
        'failed-precondition',
        'Không xác thực được giao dịch với Apple. Thử lại sau ít phút.'
      );
    }

    // 2) Validate the payload against the Tokutei products; the verified
    // productId decides which industry this transaction grants.
    const industry = payload ? TK_IAP_PRODUCTS[payload.productId] : undefined;
    if (
      !payload ||
      payload.bundleId !== TK_IAP_BUNDLE_ID ||
      !industry ||
      String(payload.transactionId) !== transactionId ||
      payload.revocationDate
    ) {
      // eslint-disable-next-line no-console
      console.log('[verifyApplePurchase] payload mismatch for transaction', transactionId);
      throw new HttpsError('failed-precondition', 'Giao dịch không hợp lệ (sai ứng dụng hoặc sản phẩm).');
    }

    // 3) Grant, deduped, in ONE transaction (all reads before writes).
    const db = admin.firestore();
    const txnRef = db.collection(TK_IAP_TXNS_COLLECTION).doc(transactionId);
    const userRef = db.collection('users').doc(uid);
    try {
      return await db.runTransaction(async (tx) => {
        const txnSnap = await tx.get(txnRef);
        const userSnap = await tx.get(userRef);
        if (txnSnap.exists) {
          const prev = txnSnap.data() || {};
          if (prev.uid !== uid) return { ok: false, wrongAccount: true };
          return { ok: true, replay: true };
        }
        if (!userSnap.exists) {
          throw new HttpsError('not-found', 'Không tìm thấy tài khoản của bạn.');
        }
        if (industry === 'tp') {
          tx.set(userRef, { premiumFood: true, premiumFoodUntil: null }, { merge: true });
        } else {
          // PREMIUM THEO NHÓM (2026-12-09): gắn vào nhóm hiện tại của học
          // viên (nếu thuộc 1/2/3 và hồ sơ chưa có premiumGroup).
          const ud = userSnap.data() || {};
          const grant = { isPremium: true, premiumUntil: null };
          const cg = ud.group ? String(ud.group) : null;
          if (!ud.premiumGroup && cg && ['1', '2', '3'].includes(cg)) grant.premiumGroup = cg;
          tx.set(userRef, grant, { merge: true });
        }
        tx.set(txnRef, {
          uid,
          industry,
          productId: payload.productId,
          originalTransactionId: payload.originalTransactionId || null,
          environment: payload.environment || environment,
          purchaseDate: payload.purchaseDate ?? null,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return { ok: true };
      });
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      // eslint-disable-next-line no-console
      console.error('[verifyApplePurchase] grant error', e);
      throw new HttpsError('internal', 'Lỗi máy chủ khi mở Premium. Thử lại sau ít phút.');
    }
  }
);

// Test hooks (M-13): gate helpers, exported for local node tests only.
// Cloud Functions only loads the exports.* functions above.
module.exports._lessonGate = {
  isPremiumActive,
  countLiveVideos,
  enforceLessonGate,
  releaseLessonQuota,
  isCachedLesson,
  FREE_VIDEO_LIMIT,
  VIDEO_QUOTA_COLLECTION,
};

// Test hooks (IAP v1 + m-41/m-43/m-46, 2026-11-21): exported for local
// node tests only (test/iap-test.js). Not Cloud Functions.
module.exports._iap = {
  mergePremiumGrant,
  processVerifiedTransaction,
  processAppleNotification,
  setIapVerifierOverrideForTests,
  resetIapVerifiersForTests,
  IAP_PRODUCT_TO_PLAN,
  IAP_BUNDLE_ID,
};
// Test hooks (gói Tháng, 2026-11-26): exported for local node tests only
// (test/monthly-59k-test.js). Not Cloud Functions.
module.exports._activateOrder = { activateOrder };
module.exports._logVisitThrottle = {
  logVisitThrottled,
  logVisitClientIp,
  LOGVISIT_PER_MIN,
  resetForTests() {
    _logVisitHits.clear();
  },
};
// Test hooks (m-48/m-50/m-51, 2026-11-21): exported for local node tests
// only (test/minor-final-test.js). Not Cloud Functions.
module.exports._appleNotifThrottle = {
  appleNotificationsThrottled,
  appleNotificationsHandler,
  APPLE_NOTIF_PER_MIN,
  resetForTests() {
    _appleNotifHits.clear();
  },
};
module.exports._submitInbox = {
  submitInboxHandler,
  submitInboxThrottled,
  validateInboxDoc,
  setSubmitInboxDbOverrideForTests,
  SUBMIT_INBOX_PER_MIN,
  SUBMIT_INBOX_PER_HOUR,
  resetForTests() {
    _submitInboxHits.clear();
  },
};
module.exports._premiumUntilMs = premiumUntilMs;
module.exports._orderCodeRe = ORDER_CODE_RE;
module.exports._tkOrderCodeRe = TK_ORDER_CODE_RE;
module.exports._activateTkOrder = { activateTkOrder };
// Test hooks (admin chat v1, 2026-11-22): exported for local node tests
// only (admin-chat-v1/w3/test-chat.js). Not Cloud Functions.
module.exports._adminChat = {
  sendAdminChatMessageHandler,
  markAdminChatReadHandler,
  onAdminChatMessageHandler,
  sendChatPushToRecipient,
  validateChatText,
  adminChatThrottled,
  buildChatPushPayload,
  setAdminChatDbOverrideForTests,
  setAdminChatAuthOverrideForTests,
  setAdminChatMessagingOverrideForTests,
  ADMIN_UIDS,
  ADMIN_CHAT_PER_MIN,
  ADMIN_CHAT_PER_HOUR,
  ADMIN_CHAT_MIN_GAP_MS,
  resetForTests() {
    _adminChatHits.clear();
  },
};

// ---------------------------------------------------------------------------
// Thách đấu PvP /battle — ĐỢT 1 backend (2026-12-11).
// Logic nằm ở src/battle-pvp.js; ở đây chỉ gắn exports, không sửa hàm cũ.
// Chưa cộng tu vi / chưa bảng xếp hạng (đợt 2). Rules battle_* do luồng
// khác lo (battle_private phải deny-all phía client trước khi deploy).
// ---------------------------------------------------------------------------
const battlePvp = require('./src/battle-pvp').functions;
exports.battleCreateChallenge = battlePvp.battleCreateChallenge;
exports.battleNextQuestion = battlePvp.battleNextQuestion;
exports.battleSubmitAnswer = battlePvp.battleSubmitAnswer;
exports.battleListChallenges = battlePvp.battleListChallenges;
exports.battleClaimChallenge = battlePvp.battleClaimChallenge;
exports.battleGetChallenge = battlePvp.battleGetChallenge;
exports.battleMachineStart = battlePvp.battleMachineStart;
exports.battleMachineExtend = battlePvp.battleMachineExtend;
exports.battleMachineSubmit = battlePvp.battleMachineSubmit;
exports.battleLeaderboard = battlePvp.battleLeaderboard;
exports.battleGetProfile = battlePvp.battleGetProfile;
exports.battleSetNickname = battlePvp.battleSetNickname;
exports.battleDeleteMyData = battlePvp.battleDeleteMyData;
exports.battleSweepChallenges = battlePvp.battleSweepChallenges;
if (battlePvp.battleOnUserDeleted) exports.battleOnUserDeleted = battlePvp.battleOnUserDeleted;

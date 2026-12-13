'use strict';
/**
 * battle-pvp-test.js — test local cho src/battle-pvp.js (không cần Firebase thật).
 * Chạy: node test/battle-pvp-test.js   (từ thư mục functions/)
 * Gồm: logic thuần (cảnh giới bảng mới 82 bậc/so câu/máu/kẹp ms/sinh câu/
 * replay đấu máy) + integration bằng fake Firestore in-memory (create ->
 * opener 20 câu -> open -> claim -> receiver 20 câu -> done + cộng tu vi,
 * idempotent, timeout awaiting, sweep, trần 500/ngày, cặp 3 trận/ngày, hòa,
 * đấu máy start/extend/submit chấm lại, xóa dữ liệu).
 */
const assert = require('assert');
const { createBattlePvp, _pure } = require('../src/battle-pvp');

let passed = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  passed++;
  console.log('  ok -', label);
}
function eq(actual, expected, label) {
  assert.strictEqual(actual, expected, `${label}: expected ${expected}, got ${actual}`);
  passed++;
  console.log('  ok -', label);
}

// ---------------------------------------------------------------- pure logic
console.log('[pure] realmForTuVi (bảng mới 82 bậc)');
eq(_pure.realmForTuVi(0), 'Luyện Khí tầng 1', '0 tu vi = Luyện Khí tầng 1');
eq(_pure.realmForTuVi(19), 'Luyện Khí tầng 1', '19 vẫn Luyện Khí tầng 1');
eq(_pure.realmForTuVi(20), 'Luyện Khí tầng 2', '20 = Luyện Khí tầng 2');
eq(_pure.realmForTuVi(179), 'Luyện Khí tầng 9', '179 vẫn Luyện Khí tầng 9');
eq(_pure.realmForTuVi(180), 'Trúc Cơ tầng 1', '180 = Trúc Cơ tầng 1');
eq(_pure.realmForTuVi(539), 'Trúc Cơ tầng 9', '539 vẫn Trúc Cơ tầng 9');
eq(_pure.realmForTuVi(540), 'Kim Đan tầng 1', '540 = Kim Đan tầng 1');
eq(_pure.realmForTuVi(1079), 'Kim Đan tầng 9', '1079 vẫn Kim Đan tầng 9');
eq(_pure.realmForTuVi(1080), 'Nguyên Anh tầng 1', '1080 = Nguyên Anh tầng 1');
eq(_pure.realmForTuVi(18089), 'Độ Kiếp tầng 9', '18089 vẫn Độ Kiếp tầng 9');
eq(_pure.realmForTuVi(18090), 'Đại Đế', '18090 = Đại Đế');
eq(_pure.realmForTuVi(999999), 'Đại Đế', 'trên 18090 vẫn Đại Đế');
eq(_pure.realmForTuVi(undefined), 'Luyện Khí tầng 1', 'thiếu tuViTotal = mặc định');
// Đủ 82 bậc bằng vòng lặp mốc: 9 cảnh giới × 9 tầng + Đại Đế; mỗi mốc đúng
// bậc của nó, mốc−1 thuộc bậc ngay trước.
{
  const costs = [20, 40, 60, 100, 150, 220, 320, 450, 650];
  const names = ['Luyện Khí', 'Trúc Cơ', 'Kim Đan', 'Nguyên Anh', 'Hóa Thần', 'Luyện Hư', 'Hợp Thể', 'Đại Thừa', 'Độ Kiếp'];
  eq(JSON.stringify(_pure.REALM_STARTS), JSON.stringify([0, 180, 540, 1080, 1980, 3330, 5310, 8190, 12240]), 'mốc bắt đầu 9 cảnh giới');
  eq(_pure.DAI_DE_THRESHOLD, 18090, 'Đại Đế từ 18090');
  let rankCount = 0;
  let prevLabel = null;
  let acc = 0;
  for (let r = 0; r < 9; r++) {
    for (let tier = 1; tier <= 9; tier++) {
      const label = `${names[r]} tầng ${tier}`;
      eq(_pure.realmForTuVi(acc), label, `mốc ${acc} = ${label}`);
      if (prevLabel) eq(_pure.realmForTuVi(acc - 1), prevLabel, `mốc ${acc}−1 = ${prevLabel}`);
      prevLabel = label;
      rankCount++;
      acc += costs[r];
    }
  }
  eq(acc, 18090, 'tổng 81 tầng = 18090');
  eq(_pure.realmForTuVi(acc), 'Đại Đế', 'bậc 82 = Đại Đế');
  eq(_pure.realmForTuVi(acc - 1), prevLabel, 'trước Đại Đế là Độ Kiếp tầng 9');
  rankCount++;
  eq(rankCount, 82, 'đủ 82 bậc');
}

console.log('[pure] compareAnswers / hp / winner / clamp');
const right = (ms) => ({ correct: true, ms });
const wrong = { correct: false, ms: 10000 };
eq(_pure.compareAnswers(right(2000), right(3000)), 'win', 'cả hai đúng, mình nhanh hơn -> win');
eq(_pure.compareAnswers(right(3049), right(3000)), 'draw', 'chênh <0,1s sau làm tròn -> draw');
eq(_pure.compareAnswers(right(3100), right(3000)), 'lose', 'chậm hơn 0,1s -> lose');
eq(_pure.compareAnswers(right(9000), wrong), 'win', 'mình đúng đối thủ sai -> win');
eq(_pure.compareAnswers(wrong, right(9000)), 'lose', 'mình sai đối thủ đúng -> lose');
eq(_pure.compareAnswers(wrong, wrong), 'draw', 'cả hai sai -> draw, không mất máu');
const hp = _pure.hpFromOutcomes([{ outcome: 'win' }, { outcome: 'lose' }, { outcome: 'draw' }, { outcome: 'win' }]);
eq(hp.hpOpener, 90, 'receiver thắng 2 câu -> opener 90 máu');
eq(hp.hpReceiver, 95, 'receiver thua 1 câu -> 95 máu');
eq(_pure.decideWinner({ hpOpener: 90, hpReceiver: 95, openerUid: 'A', receiverUid: 'B', opener: { totalMs: 1 }, receiver: { totalMs: 99999 } }), 'B', 'máu cao hơn thắng bất kể thời gian');
eq(_pure.decideWinner({ hpOpener: 95, hpReceiver: 95, openerUid: 'A', receiverUid: 'B', opener: { totalMs: 50000 }, receiver: { totalMs: 60000 } }), 'A', 'bằng máu -> tổng thời gian nhỏ hơn thắng');
eq(_pure.decideWinner({ hpOpener: 95, hpReceiver: 95, openerUid: 'A', receiverUid: 'B', opener: { totalMs: 50000 }, receiver: { totalMs: 50000 } }), null, 'bằng cả hai -> hòa');
eq(_pure.clampMs(100, 5000), 300, 'khai 100ms -> nâng 300ms');
eq(_pure.clampMs(99999, 5000), 5000, 'khai quá server đo -> cắt bằng serverElapsed');
eq(_pure.clampMs(2000, 5000), 2000, 'khai hợp lệ giữ nguyên');
eq(_pure.clampMs(undefined, 5000), 5000, 'không khai -> serverElapsed');

console.log('[pure] machineDamage / replayMachine / applyPlayerResult');
eq([1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 21].map((c) => _pure.machineDamage(c)).join(','),
  '6,6,8,8,10,10,20,12,12,20,20', 'sát thương combo 1-2:6 3-4:8 5-6:10 7/14/21:20 8+:12');
{
  const qs = Array.from({ length: 40 }, () => ({ correctIndex: 0 }));
  const win = _pure.replayMachine(qs, Array.from({ length: 10 }, () => ({ choice: 0 })));
  eq(win.outcome, 'win', 'replay: 10 câu đúng liên tiếp KO địch (6+6+8+8+10+10+20+12+12+12=104)');
  eq(win.asked, 10, 'replay win asked=10');
  eq(win.hpE, 0, 'replay win hpE kẹp 0');
  eq(win.hpP, 100, 'replay win hpP nguyên 100');
  const lose = _pure.replayMachine(qs, Array.from({ length: 10 }, () => ({ choice: 1 })));
  eq(lose.outcome, 'lose', 'replay: 10 câu sai thua (mỗi câu −10)');
  eq(lose.hpP, 0, 'replay lose hpP=0');
  const timeouts = _pure.replayMachine(qs, Array.from({ length: 10 }, () => ({ choice: null })));
  eq(timeouts.outcome, 'lose', 'replay: hết giờ tính như sai');
  const unfinished = _pure.replayMachine(qs, [{ choice: 0 }, { choice: 1 }]);
  eq(unfinished.finished, false, 'replay chưa KO -> finished=false');
  eq(unfinished.outcome, null, 'replay chưa KO -> outcome null');
}
{
  const now = Date.UTC(2026, 11, 11, 5, 0, 0);
  const w = _pure.applyPlayerResult({ tuViTotal: 100, tuViToday: 490, dayKey: _pure.dayKeyVN(now), tuViWeek: 490, weekKey: _pure.weekKeyVN(now), wins: 1, draws: 2, losses: 3 }, now, 'win', {});
  eq(w.amount, 10, 'thắng +10 khi hôm nay 490 (đúng trần 500)');
  eq(w.capped, false, '490+10=500 chưa capped');
  eq(w.doc.tuViTotal, 110, 'tuViTotal cộng 10');
  eq(w.doc.wins, 2, 'wins +1');
  const capped = _pure.applyPlayerResult({ tuViTotal: 500, tuViToday: 500, dayKey: _pure.dayKeyVN(now) }, now, 'win', {});
  eq(capped.amount, 0, 'chạm trần 500 -> amount 0');
  eq(capped.capped, true, 'chạm trần -> capped=true');
  const pair = _pure.applyPlayerResult({ tuViTotal: 30, tuViToday: 30, dayKey: _pure.dayKeyVN(now) }, now, 'win', { pairLimited: true });
  eq(pair.amount, 0, 'pairLimited -> amount 0');
  eq(pair.capped, false, 'pairLimited không phải capped');
  const draw = _pure.applyPlayerResult({ tuViTotal: 30, tuViToday: 999, dayKey: '2026-01-01', tuViWeek: 999, weekKey: '2026-01-05' }, now, 'draw', {});
  eq(draw.amount, 0, 'hòa +0');
  eq(draw.doc.tuViToday, 0, 'sang ngày mới tuViToday reset');
  eq(draw.doc.tuViWeek, 0, 'sang tuần mới tuViWeek reset');
  eq(draw.doc.draws, 1, 'draws +1');
  const lose = _pure.applyPlayerResult(null, now, 'lose', { fallbackName: 'An' });
  eq(lose.amount, 0, 'thua +0');
  eq(lose.doc.losses, 1, 'losses +1');
  ok(!('displayName' in lose.doc), 'mục 2: hồ sơ mới không lưu tên Google');
  eq(lose.doc.nickname, null, 'hồ sơ mới chưa có biệt danh');
}

console.log('[pure] dayKey/weekKey VN');
eq(_pure.dayKeyVN(Date.UTC(2026, 11, 11, 20, 0)), '2026-12-12', '20:00 UTC = 03:00 VN hôm sau');
// 2026-12-11 là Thứ Sáu; Thứ Hai tuần đó = 2026-12-07.
eq(_pure.weekKeyVN(Date.UTC(2026, 11, 11, 5, 0)), '2026-12-07', 'weekKey = Thứ Hai 2026-12-07');
eq(_pure.weekKeyVN(Date.UTC(2026, 11, 13, 5, 0)), '2026-12-07', 'Chủ Nhật vẫn thuộc tuần Thứ Hai trước');
eq(_pure.weekKeyVN(Date.UTC(2026, 11, 14, 5, 0)), '2026-12-14', 'Thứ Hai mới -> weekKey mới');

console.log('[pure] generateQuestions');
// Bank giả: grammar 100 câu, vocab 80 từ.
const grammarBank = { N5: Array.from({ length: 100 }, (_, i) => ({ q: `câu ${i} ＿＿`, o: [`đúng${i}`, 'sai1', 'sai2', 'sai3'], a: 0, ex: `giải thích ${i}` })) };
const vocabPool = Array.from({ length: 80 }, (_, i) => ({ word: `単語${i}`, reading: `たんご${i}`, meaning: `nghĩa riêng ${i}`, hanViet: '', lesson: 1 }));
const gq = _pure.generateQuestions({ level: 'N5', mode: 'grammar', seed: 'seed-1', data: { grammar: grammarBank } });
eq(gq.length, 20, 'grammar sinh đủ 20 câu');
ok(gq.every((q) => q.options.length === 4 && q.options[q.correctIndex].startsWith('đúng')), 'grammar correctIndex trỏ đúng đáp án sau xáo');
eq(new Set(gq.map((q) => q.prompt)).size, 20, 'grammar không lặp câu');
const vq = _pure.generateQuestions({ level: 'N5', mode: 'vocab', seed: 'seed-2', data: { vocabMinna: { N5: vocabPool } } });
eq(vq.length, 20, 'vocab sinh đủ 20 câu');
eq(new Set(vq.map((q) => q.word)).size, 20, 'vocab không lặp từ');
ok(vq.every((q) => q.options.length === 4 && new Set(q.options).size === 4), 'vocab 4 lựa chọn khác nhau');
ok(vq.every((q) => ['meaning', 'reading', 'word'].includes(q.type)), 'vocab đủ 3 dạng type hợp lệ');
const gq40 = _pure.generateQuestions({ level: 'N5', mode: 'grammar', seed: 'seed-3', data: { grammar: grammarBank }, count: 40 });
eq(gq40.length, 40, 'grammar count=40 sinh đủ 40 câu (đấu máy)');
eq(new Set(gq40.map((q) => q.prompt)).size, 40, 'grammar 40 câu không lặp khi bank đủ');
const vq40 = _pure.generateQuestions({ level: 'N5', mode: 'vocab', seed: 'seed-4', data: { vocabMinna: { N5: vocabPool } }, count: 40 });
eq(vq40.length, 40, 'vocab count=40 sinh đủ 40 câu (đấu máy)');
eq(new Set(vq40.map((q) => q.word)).size, 40, 'vocab 40 câu không lặp từ');
const mq = _pure.machineQuestionForClient({ type: 'grammar', prompt: 'q', options: ['a', 'b', 'c', 'd'], correctIndex: 2, word: null, reading: null, meaning: null, explain: 'x' });
eq(mq.correctIndex, 2, 'câu đấu máy kèm correctIndex cho client hiện đúng/sai ngay');
eq(mq.optionReadings, null, 'grammar đấu máy optionReadings null');
const sq = _pure.sanitizeQuestion({ type: 'reading', prompt: '私', options: ['a', 'b', 'c', 'd'], correctIndex: 0, word: '私', reading: 'わたし', meaning: 'tôi', explain: 'x' });
ok(!('correctIndex' in sq) && !('meaning' in sq) && !('explain' in sq), 'sanitize bỏ correctIndex/meaning/explain');
eq(sq.reading, null, 'type reading ẩn reading (lộ đáp án)');
eq(_pure.sanitizeQuestion({ type: 'word', prompt: 'tôi', options: [], correctIndex: 0, word: '私', reading: 'わたし' }).word, null, 'type word ẩn word (lộ đáp án)');

// ------------------------------------------------------------- fake Firestore
function makeFakeDb() {
  const store = new Map(); // "col/id" -> data (deep clone)
  const clone = (v) => JSON.parse(JSON.stringify(v));
  let autoId = 0;
  function ref(colName, id) {
    const key = `${colName}/${id}`;
    return {
      id,
      async get() {
        return { exists: store.has(key), id, data: () => clone(store.get(key)) };
      },
      async set(data, opts) {
        if (opts && opts.merge && store.has(key)) store.set(key, { ...store.get(key), ...clone(data) });
        else store.set(key, clone(data));
      },
      async update(data) { store.set(key, { ...store.get(key), ...clone(data) }); },
      async delete() { store.delete(key); },
      _key: key,
    };
  }
  function collection(colName) {
    function query(filters, order, lim) {
      const run = () => {
        let docs = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${colName}/`)) continue;
          let pass = true;
          for (const [field, op, val] of filters) {
            if (op === '==' && data[field] !== val) pass = false;
            if (op === '>' && !(data[field] > val)) pass = false;
            if (op === 'array-contains' && !(Array.isArray(data[field]) && data[field].includes(val))) pass = false;
          }
          if (pass) docs.push({ id: key.slice(colName.length + 1), data: () => clone(data) });
        }
        if (order) {
          const [field, dir] = order;
          docs.sort((a, b) => (dir === 'desc' ? b.data()[field] - a.data()[field] : a.data()[field] - b.data()[field]));
        }
        if (lim != null) docs = docs.slice(0, lim);
        return docs;
      };
      return {
        where(field, op, val) { return query([...filters, [field, op, val]], order, lim); },
        orderBy(field, dir) { return query(filters, [field, dir || 'asc'], lim); },
        limit(n) { return query(filters, order, n); },
        count() { return { async get() { return { data: () => ({ count: run().length }) }; } }; },
        async get() { return { docs: run() }; },
      };
    }
    return {
      doc(id) { return ref(colName, id || `auto-${++autoId}`); },
      where(field, op, val) { return query([[field, op, val]], null, null); },
      orderBy(field, dir) { return query([], [field, dir || 'asc'], null); },
    };
  }
  return {
    collection,
    async runTransaction(fn) {
      const tx = {
        get: (r) => r.get(),
        set: (r, data, opts) => { r.set(data, opts); },
        update: (r, data) => { r.update(data); },
        delete: (r) => { r.delete(); },
      };
      return fn(tx);
    },
    _store: store,
  };
}

class FakeHttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Fetch giả trả bank theo URL.
function fakeFetch(url) {
  let body;
  if (url.includes('grammar.js')) body = `window.BATTLE_GRAMMAR=${JSON.stringify(grammarBank)};`;
  else if (url.includes('particles.js')) body = `window.BATTLE_PARTICLES=${JSON.stringify({ N5: grammarBank.N5 })};`;
  else if (url.includes('vocab-high.js')) body = `window.BATTLE_VOCAB_HIGH=${JSON.stringify({ N3: vocabPool })};`;
  else body = `window.VOCAB_MINNA=${JSON.stringify({ N5: vocabPool, N4: vocabPool })};`;
  return Promise.resolve({ ok: true, status: 200, text: async () => body });
}

async function integration() {
  console.log('[integration] full match flow');
  const db = makeFakeDb();
  let now = Date.UTC(2026, 11, 11, 5, 0, 0);
  const battle = createBattlePvp({
    HttpsError: FakeHttpsError,
    onCall: (opts, fn) => fn,
    onSchedule: (opts, fn) => fn,
    functionsV1: null,
    db,
    fetchImpl: fakeFetch,
    now: () => now,
    getAccountCreatedAt: async () => now - 30 * 86400000, // tài khoản cũ >3 ngày
  });
  const H = battle._handlers;
  db._store.set('battle_config/config', { dailyTurnLimitPerUser: 1000, dailyChallengeLimitGlobal: 1000 });
  const asA = { auth: { uid: 'userA', token: { name: 'An', email: 'an@example.com', firebase: { sign_in_provider: 'google.com' } } } };
  const asB = { auth: { uid: 'userB', token: { email: 'binh@example.com', firebase: { sign_in_provider: 'google.com' } } } };
  const asC = { auth: { uid: 'userC', token: { name: 'Chi', firebase: { sign_in_provider: 'google.com' } } } };
  const call = (who, data) => ({ ...who, data });

  // Auth: anonymous bị chặn.
  await assert.rejects(
    H.createChallenge({ auth: { uid: 'anon', token: { firebase: { sign_in_provider: 'anonymous' } } }, data: { level: 'N5', mode: 'grammar', char: 'ninja' } }),
    (e) => e.code === 'permission-denied'
  );
  ok(true, 'anonymous bị chặn tạo kèo');

  await H.setNickname(call(asA, { nickname: 'An Kiếm' }));
  await H.setNickname(call(asB, { nickname: 'Bình Ninja' }));
  await H.setNickname(call(asC, { nickname: 'Chi Pháp' }));
  const { id } = await H.createChallenge(call(asA, { level: 'N5', mode: 'grammar', char: 'ninja' }));
  ok(id, 'tạo kèo draft, nhận id');
  const priv = () => db._store.get(`battle_private/${id}`);
  const pub = () => db._store.get(`battle_challenges/${id}`);
  eq(pub().status, 'draft', 'kèo mới ở draft');
  eq(pub().openerRealm, 'Luyện Khí tầng 1', 'cảnh giới mặc định Luyện Khí tầng 1');
  eq(pub().openerTuVi, 0, 'snapshot openerTuVi lưu kèm cảnh giới');
  eq(priv().questions.length, 20, 'private có 20 câu + seed');
  ok(priv().seed, 'private có seed');
  const playerA = db._store.get('battle_players/userA');
  eq(playerA.tuViTotal, 0, 'battle_players tạo mới, tuViTotal 0');
  eq(playerA.nickname, 'An Kiếm', 'hồ sơ lưu biệt danh');
  ok(!('displayName' in playerA), 'hồ sơ không lưu tên Google');

  // Opener chơi 20 câu: đúng hết, mỗi câu 2s.
  for (let i = 0; i < 20; i++) {
    const nq = await H.nextQuestion(call(asA, { id }));
    eq(nq.qIndex, i, `opener nhận câu ${i}`);
    ok(!('correctIndex' in nq.question), `câu ${i} không lộ correctIndex`);
    // Xin lại cùng câu: không reset issuedAt.
    const again = await H.nextQuestion(call(asA, { id }));
    eq(again.issuedAt, nq.issuedAt, `xin lại câu ${i} giữ nguyên issuedAt`);
    now += 2000;
    const correctIndex = priv().questions[i].correctIndex;
    const res = await H.submitAnswer(call(asA, { id, qIndex: i, choice: correctIndex, claimedMs: 2000 }));
    eq(res.correct, true, `opener câu ${i} đúng`);
    eq(res.outcome, null, `opener câu ${i} outcome null`);
    if (i === 0) {
      const replay = await H.submitAnswer(call(asA, { id, qIndex: 0, choice: (correctIndex + 1) % 4, claimedMs: 500 }));
      eq(replay.correct, true, 'nộp lại câu đã chấm -> kết quả cũ (idempotent)');
      eq(replay.ms, 2000, 'idempotent giữ ms cũ');
    }
    now += 1000; // diễn chiêu 1s rồi xin câu sau
  }
  eq(pub().status, 'open', 'opener xong 20 câu -> kèo open');
  eq(pub().expiresAt, pub().openAt + 48 * 3600 * 1000, 'hạn nhận kèo 48h từ openAt');

  // List + get công khai.
  const list = await H.listChallenges(call(asB, { level: 'N5', mode: 'grammar' }));
  eq(list.items.length, 1, 'bảng liệt kê kèo open');
  ok(list.items[0].msLeft > 0, 'item có msLeft');
  const pubView = await H.getChallenge(call(asC, { id }));
  eq(pubView.role, null, 'người ngoài xem được thông tin công khai khi open');

  // Không nhận kèo của mình; B nhận; C nhận sau bị thua cuộc đua.
  await assert.rejects(H.claimChallenge(call(asA, { id, char: 'mage' })), (e) => e.code === 'failed-precondition');
  ok(true, 'không nhận kèo của chính mình');
  const claim = await H.claimChallenge(call(asB, { id, char: 'mage' }));
  eq(claim.receiverName, 'Bình Ninja', 'tên receiver là biệt danh');
  eq(claim.openerName, 'An Kiếm', 'tên opener là biệt danh');
  eq(claim.receiverTuVi, 0, 'claim trả snapshot receiverTuVi');
  eq(pub().receiverTuVi, 0, 'pub lưu snapshot receiverTuVi');
  eq(pub().status, 'claimed', 'claim -> claimed');
  await assert.rejects(H.claimChallenge(call(asC, { id, char: 'boxer' })), (e) => e.message === 'Kèo đã có người nhận');
  ok(true, 'người thứ hai nhận -> "Kèo đã có người nhận"');

  // Receiver: câu 0 đúng nhưng chậm hơn opener (3s vs 2s) -> thua câu, -5 máu.
  // Câu 1: xin câu sau khi chờ >15s từ mốc nộp câu 0 -> câu 1 tự hết giờ.
  // Các câu còn lại: đúng hết 1s/câu -> thắng câu, opener mất máu dần.
  let nq = await H.nextQuestion(call(asB, { id }));
  now += 3000;
  let res = await H.submitAnswer(call(asB, { id, qIndex: 0, choice: priv().questions[0].correctIndex, claimedMs: 3000 }));
  eq(res.outcome, 'lose', 'cả hai đúng, receiver chậm hơn -> lose');
  eq(res.hpReceiver, 95, 'receiver mất 5 máu');
  now += 16000; // chờ quá 15s mới xin câu kế
  nq = await H.nextQuestion(call(asB, { id }));
  ok(nq.timeoutResult, 'xin câu sau >15s -> timeoutResult cho câu kế');
  eq(nq.timeoutResult.qIndex, 1, 'câu 1 tự hết giờ');
  eq(nq.timeoutResult.outcome, 'lose', 'hết giờ vs opener đúng -> lose');
  eq(nq.hpReceiver, 90, 'receiver còn 90 máu');
  eq(nq.needNext, true, 'needNext để client xin câu sau khi diễn chiêu');
  for (let i = 2; i < 20; i++) {
    nq = await H.nextQuestion(call(asB, { id }));
    eq(nq.qIndex, i, `receiver nhận câu ${i}`);
    now += 1000;
    res = await H.submitAnswer(call(asB, { id, qIndex: i, choice: priv().questions[i].correctIndex, claimedMs: 1000 }));
    eq(res.outcome, 'win', `receiver câu ${i} nhanh hơn -> win`);
    now += 500;
  }
  eq(pub().status, 'done', 'receiver xong 20 câu -> done');
  eq(pub().hpOpener, 100 - 18 * 5, 'opener mất 18 câu x5 = còn 10 máu');
  eq(pub().hpReceiver, 90, 'receiver còn 90 máu');
  eq(pub().winnerUid, 'userB', 'máu cao hơn -> receiver thắng');
  eq(res.finished, true, 'submit câu cuối finished=true');
  eq(res.tuViAward.winnerUid, 'userB', 'submit câu cuối kèm tuViAward của người thắng');
  eq(res.tuViAward.amount, 10, 'thắng thách đấu +10 tu vi');
  eq(res.tuViAward.capped, false, 'chưa chạm trần ngày');
  eq(res.tuViAward.pairLimited, false, 'cặp chưa quá 3 trận/ngày');
  eq(res.tuViAward.winnerTuViTotal, 10, 'winnerTuViTotal sau cộng = 10');
  eq(res.tuViAward.winnerRealm, 'Luyện Khí tầng 1', 'winnerRealm theo bảng mới');
  eq(pub().tuViAward.amount, 10, 'pub.tuViAward đã lưu');
  eq(db._store.get('battle_players/userB').tuViTotal, 10, 'người thắng tuViTotal = 10');
  eq(db._store.get('battle_players/userB').tuViToday, 10, 'tuViToday của người thắng = 10');
  eq(db._store.get('battle_players/userB').tuViWeek, 10, 'tuViWeek của người thắng = 10');
  eq(db._store.get('battle_players/userB').wins, 1, 'người thắng wins=1');
  eq(db._store.get('battle_players/userA').tuViTotal, 0, 'người thua +0 tu vi');
  eq(db._store.get('battle_players/userA').losses, 1, 'người thua losses=1');
  // Nộp lại câu cuối sau khi chốt: idempotent, không cộng hai lần.
  const replayLast = await H.submitAnswer(call(asB, { id, qIndex: 19, choice: 0, claimedMs: 500 }));
  eq(replayLast.finished, true, 'nộp lại câu cuối vẫn finished');
  eq(replayLast.tuViAward.amount, 10, 'nộp lại trả tuViAward cũ');
  eq(db._store.get('battle_players/userB').tuViTotal, 10, 'nộp lại KHÔNG cộng tu vi hai lần');
  eq(db._store.get('battle_players/userB').wins, 1, 'nộp lại KHÔNG tăng wins hai lần');
  const finalView = await H.getChallenge(call(asA, { id }));
  eq(finalView.result.winnerUid, 'userB', 'opener vào lại thấy kết quả');
  eq(finalView.result.openerRight, 20, 'tổng kết opener đúng 20');
  eq(finalView.result.receiverRight, 19, 'tổng kết receiver đúng 19 (1 câu hết giờ)');
  eq(finalView.result.tuViAward.amount, 10, 'getChallenge result kèm tuViAward');

  console.log('[integration] sweep + delete');
  // Kèo 2: A tạo, chơi xong, B nhận rồi bỏ dở >15 phút -> sweep chốt.
  const { id: id2 } = await H.createChallenge(call(asA, { level: 'N5', mode: 'vocab', char: 'archer' }));
  for (let i = 0; i < 20; i++) {
    await H.nextQuestion(call(asA, { id: id2 }));
    now += 1000;
    const ci = db._store.get(`battle_private/${id2}`).questions[i].correctIndex;
    await H.submitAnswer(call(asA, { id: id2, qIndex: i, choice: ci, claimedMs: 1000 }));
    now += 100;
  }
  await H.claimChallenge(call(asB, { id: id2, char: 'boxer' }));
  now += 16 * 60 * 1000;
  const sweep1 = await H.sweep();
  eq(sweep1.finalized, 1, 'sweep chốt kèo claimed quá 15 phút');
  eq(db._store.get(`battle_challenges/${id2}`).status, 'done', 'kèo bỏ dở -> done');
  eq(db._store.get(`battle_challenges/${id2}`).winnerUid, 'userA', 'receiver bỏ dở thua (20 câu sai)');
  eq(db._store.get(`battle_challenges/${id2}`).hpReceiver, 0, 'receiver mất 20x5 = 0 máu');
  eq(db._store.get(`battle_challenges/${id2}`).tuViAward.amount, 0, 'mục 3: sweep bỏ dở, người thua đúng 0 câu -> người thắng +0');
  eq(db._store.get(`battle_challenges/${id2}`).tuViAward.blockedReason, 'loserTooFewCorrect', 'mục 3: lý do chặn loserTooFewCorrect');
  eq(db._store.get('battle_players/userA').tuViTotal, 0, 'mục 3: sweep không cộng tu vi khi người thua đúng <5');
  eq(db._store.get('battle_players/userA').wins, 1, 'sweep cập nhật wins người mở');
  eq(db._store.get('battle_players/userB').tuViTotal, 10, 'người bỏ dở thua +0, tổng giữ nguyên');
  eq(db._store.get('battle_players/userB').losses, 1, 'sweep cập nhật losses người bỏ dở');
  // Sweep chạy lại không chốt/cộng hai lần.
  const sweepAgain = await H.sweep();
  eq(sweepAgain.finalized, 0, 'sweep lại không chốt trùng');
  eq(db._store.get('battle_players/userA').tuViTotal, 0, 'sweep lại không cộng hai lần');

  // Kèo 3: draft bỏ dở quá 48h -> sweep expired.
  const { id: id3 } = await H.createChallenge(call(asA, { level: 'N3', mode: 'vocab', char: 'samurai' }));
  now += 49 * 3600 * 1000;
  const sweep2 = await H.sweep();
  eq(sweep2.expired, 1, 'sweep hết hạn draft quá 48h');
  eq(db._store.get(`battle_challenges/${id3}`).status, 'expired', 'draft -> expired');

  // Xóa dữ liệu: A xóa -> player mất, kèo done ẩn danh, bài làm A bị xóa.
  ok([...db._store.keys()].some((k) => k.startsWith('battle_pair_days/')), 'có doc battle_pair_days trước khi xóa');
  const del = await H.deleteMyData(call(asA, {}));
  ok(!db._store.has('battle_players/userA'), 'xóa battle_players của mình');
  eq(db._store.get(`battle_challenges/${id}`).openerName, 'Đã xóa', 'kèo done ẩn danh người mở');
  eq(db._store.get(`battle_challenges/${id}`).openerUid, null, 'uid người mở bị xóa khỏi public');
  eq(db._store.get(`battle_challenges/${id}`).openerTuVi, null, 'snapshot tu vi người mở bị xóa');
  eq(db._store.get(`battle_private/${id}`).opener.answers.length, 0, 'bài làm người mở bị xóa khỏi private');
  ok(del.anonymized >= 2, 'báo số kèo đã ẩn danh');
  ok(del.deletedPairDays >= 1, 'xóa battle_pair_days liên quan');
  ok(![...db._store.keys()].some((k) => k.startsWith('battle_pair_days/')), 'không còn doc cặp của user đã xóa');
}

// ------------------------------------------------- tu vi PvP: hòa/trần/cặp
function makeBattle(db, getNow, opts = {}) {
  return createBattlePvp({
    HttpsError: FakeHttpsError,
    onCall: (opts2, fn) => fn,
    onSchedule: (opts2, fn) => fn,
    functionsV1: null,
    db,
    fetchImpl: fakeFetch,
    now: getNow,
    getAccountCreatedAt: opts.getAccountCreatedAt
      || (async () => getNow() - 30 * 86400000),
  })._handlers;
}
function seedHighConfig(db) {
  db._store.set('battle_config/config', { dailyTurnLimitPerUser: 1000, dailyChallengeLimitGlobal: 1000 });
}
const authOf = (uid, name) => ({
  auth: { uid, token: { name, firebase: { sign_in_provider: 'google.com' } } },
});

async function tuViIntegration() {
  console.log('[integration] tu vi PvP: hòa / trần 500 / cặp 3 trận / snapshot');
  const db = makeFakeDb();
  let now = Date.UTC(2026, 11, 11, 5, 0, 0); // 12:00 giờ VN
  const H = makeBattle(db, () => now);
  seedHighConfig(db);
  const call = (who, data) => ({ ...who, data });
  const A = authOf('pvpA', 'An');
  const B = authOf('pvpB', 'Bình');
  const C = authOf('pvpC', 'Chi');
  const player = (uid) => db._store.get(`battle_players/${uid}`);

  // Chơi trọn 1 trận grammar: opener đúng hết 1000ms/câu; receiver theo mode:
  // 'win' đúng 500ms/câu, 'lose' sai hết, 'draw' đúng 1000ms/câu.
  async function playMatch(opener, receiver, receiverMode) {
    const { id } = await H.createChallenge(call(opener, { level: 'N5', mode: 'grammar', char: 'ninja' }));
    const priv = () => db._store.get(`battle_private/${id}`);
    for (let i = 0; i < 20; i++) {
      await H.nextQuestion(call(opener, { id }));
      now += 1000;
      await H.submitAnswer(call(opener, { id, qIndex: i, choice: priv().questions[i].correctIndex, claimedMs: 1000 }));
      now += 100;
    }
    await H.claimChallenge(call(receiver, { id, char: 'mage' }));
    let last = null;
    for (let i = 0; i < 20; i++) {
      await H.nextQuestion(call(receiver, { id }));
      const ci = priv().questions[i].correctIndex;
      const ms = receiverMode === 'win' ? 500 : 1000;
      now += ms;
      last = await H.submitAnswer(call(receiver, {
        id, qIndex: i,
        choice: receiverMode === 'lose' ? (ci + 1) % 4 : ci,
        claimedMs: ms,
      }));
      now += 100;
    }
    return { id, last };
  }

  // Snapshot: đặt sẵn tu vi rồi tạo/nhận kèo, cảnh giới tính theo bảng mới.
  await H.setNickname(call(B, { nickname: 'Bình PvP' }));
  db._store.set('battle_players/pvpA', {
    nickname: 'An PvP', nicknameKey: 'an pvp', accountCreatedAt: now - 30 * 86400000, tuViTotal: 180, tuViToday: 0, dayKey: _pure.dayKeyVN(now),
    tuViWeek: 0, weekKey: _pure.weekKeyVN(now), wins: 0, draws: 0, losses: 0, updatedAt: now,
  });
  const snapMatch = await playMatch(A, B, 'draw');
  eq(db._store.get(`battle_challenges/${snapMatch.id}`).openerTuVi, 180, 'snapshot openerTuVi=180');
  eq(db._store.get(`battle_challenges/${snapMatch.id}`).openerRealm, 'Trúc Cơ tầng 1', 'snapshot realm theo bảng mới (180)');
  // Hòa: amount 0, draws hai bên +1, tổng giữ nguyên.
  eq(snapMatch.last.tuViAward.winnerUid, null, 'hòa: winnerUid null');
  eq(snapMatch.last.tuViAward.amount, 0, 'hòa +0 tu vi');
  eq(snapMatch.last.tuViAward.capped, false, 'hòa capped=false');
  eq(snapMatch.last.tuViAward.pairLimited, false, 'hòa pairLimited=false');
  eq(player('pvpA').tuViTotal, 180, 'hòa: tổng người mở giữ nguyên');
  eq(player('pvpA').draws, 1, 'hòa: draws người mở +1');
  eq(player('pvpB').draws, 1, 'hòa: draws người nhận +1');
  eq(player('pvpB').tuViTotal, 0, 'hòa: người nhận +0');

  // Kèo cũ chỉ có chuỗi snapshot bảng cũ (không có số) -> giữ nguyên chuỗi.
  const { id: oldId } = await H.createChallenge(call(A, { level: 'N5', mode: 'grammar', char: 'ninja' }));
  const oldPub = db._store.get(`battle_challenges/${oldId}`);
  delete oldPub.openerTuVi;
  oldPub.openerRealm = 'Luyện Khí tầng 9';
  const oldView = await H.getChallenge(call(A, { id: oldId }));
  eq(oldView.openerRealm, 'Luyện Khí tầng 9', 'kèo cũ không có snapshot số -> giữ chuỗi cũ');
  eq(oldView.openerTuVi, null, 'kèo cũ openerTuVi null');
  // Có số snapshot nhưng chuỗi cũ sai bảng -> tính lại từ số.
  oldPub.openerTuVi = 540;
  const oldView2 = await H.getChallenge(call(A, { id: oldId }));
  eq(oldView2.openerRealm, 'Kim Đan tầng 1', 'có snapshot số -> realm tính lại theo bảng mới');

  // Cặp A–B: 3 trận tính tu vi/ngày, trận 4 pairLimited.
  for (let m = 1; m <= 4; m++) {
    const { last } = await playMatch(A, B, 'win');
    if (m <= 3) {
      eq(last.tuViAward.amount, 10, `cặp trận ${m}/ngày: thắng +10`);
      eq(last.tuViAward.pairLimited, false, `cặp trận ${m}: chưa pairLimited`);
    } else {
      eq(last.tuViAward.amount, 0, 'cặp trận 4/ngày: amount 0');
      eq(last.tuViAward.pairLimited, true, 'cặp trận 4/ngày: pairLimited=true');
    }
  }
  eq(player('pvpB').tuViTotal, 30, 'cặp 4 trận thắng chỉ cộng 3×10=30');
  eq(player('pvpB').wins, 4, 'wins vẫn đếm đủ 4 trận');
  const pairDocs = [...db._store.entries()].filter(([k]) => k.startsWith('battle_pair_days/'));
  eq(pairDocs.length, 1, 'một doc cặp/ngày cho cặp A–B');
  eq(pairDocs[0][1].count, 3, 'doc cặp đếm 3 trận đã tính tu vi');
  eq(JSON.stringify(pairDocs[0][1].uids), JSON.stringify(['pvpA', 'pvpB']), 'doc cặp lưu uids đã sắp xếp');

  // Trần 500/ngày: C thắng A nhưng hôm nay đã nhận 500 -> capped, amount 0.
  db._store.set('battle_players/pvpC', {
    nickname: 'Chi PvP', nicknameKey: 'chi pvp', accountCreatedAt: now - 30 * 86400000, tuViTotal: 500, tuViToday: 500, dayKey: _pure.dayKeyVN(now),
    tuViWeek: 500, weekKey: _pure.weekKeyVN(now), wins: 50, draws: 0, losses: 0, updatedAt: now,
  });
  const cappedMatch = await playMatch(A, C, 'win');
  eq(cappedMatch.last.tuViAward.amount, 0, 'chạm trần 500/ngày: amount 0');
  eq(cappedMatch.last.tuViAward.capped, true, 'chạm trần: capped=true');
  eq(cappedMatch.last.tuViAward.winnerTuViTotal, 500, 'chạm trần: tổng giữ 500');
  eq(player('pvpC').wins, 51, 'chạm trần vẫn đếm wins');
  eq(player('pvpC').tuViToday, 500, 'tuViToday không vượt trần');
}

// ------------------------------------------------------------- đấu máy
async function machineIntegration() {
  console.log('[integration] đấu máy: start/extend/submit chấm lại');
  const db = makeFakeDb();
  let now = Date.UTC(2026, 11, 11, 5, 0, 0);
  const H = makeBattle(db, () => now);
  seedHighConfig(db);
  const call = (who, data) => ({ ...who, data });
  const A = authOf('macA', 'An');
  const B = authOf('macB', 'Bình');
  const player = (uid) => db._store.get(`battle_players/${uid}`);
  const winAnswers = (qs, n = 10, ms = 1000) =>
    qs.slice(0, n).map((q) => ({ choice: q.correctIndex, claimedMs: ms }));
  const wrongAnswers = (qs, n = 10, ms = 1000) =>
    qs.slice(0, n).map((q) => ({ choice: (q.correctIndex + 1) % 4, claimedMs: ms }));

  await H.setNickname(call(A, { nickname: 'An Máy' }));
  await H.setNickname(call(B, { nickname: 'Bình Máy' }));
  // Start: 40 câu kèm correctIndex, hồ sơ + cảnh giới trả về.
  const start = await H.machineStart(call(A, { level: 'N5', mode: 'grammar' }));
  ok(start.sessionId, 'machineStart trả sessionId');
  eq(start.questions.length, 40, 'machineStart cấp 40 câu');
  ok(start.questions.every((q) => Number.isInteger(q.correctIndex) && q.options.length === 4), 'câu đấu máy kèm correctIndex');
  ok(start.questions.every((q) => 'type' in q && 'prompt' in q && 'optionReadings' in q && 'word' in q && 'reading' in q && 'meaning' in q && 'explain' in q), 'câu đấu máy đủ field contract');
  eq(start.tuViTotal, 0, 'machineStart tuViTotal=0');
  eq(start.realm, 'Luyện Khí tầng 1', 'machineStart realm mặc định');
  const session = () => db._store.get(`battle_machine_sessions/${start.sessionId}`);
  eq(session().status, 'open', 'session open');
  eq(session().expiresAt, session().createdAt + 60 * 60 * 1000, 'session hết hạn sau 60 phút');

  // Extend: +40 câu nối vào session; người khác extend bị chặn.
  const ext = await H.machineExtend(call(A, { sessionId: start.sessionId }));
  eq(ext.questions.length, 40, 'machineExtend cấp thêm 40 câu');
  eq(session().questions.length, 80, 'session nối thành 80 câu');
  await assert.rejects(H.machineExtend(call(B, { sessionId: start.sessionId })), (e) => e.code === 'permission-denied');
  ok(true, 'người khác extend bị chặn');

  // Người khác nộp session của A bị chặn.
  await assert.rejects(
    H.machineSubmit(call(B, { sessionId: start.sessionId, answers: winAnswers(start.questions) })),
    (e) => e.code === 'permission-denied'
  );
  ok(true, 'session người khác nộp bị chặn');

  // Nộp quá nhanh (chưa trôi thời gian server) bị từ chối, session vẫn open.
  await assert.rejects(
    H.machineSubmit(call(A, { sessionId: start.sessionId, answers: winAnswers(start.questions) })),
    (e) => e.code === 'failed-precondition'
  );
  ok(true, 'nộp tức thì bị từ chối (serverElapsed < asked×500ms)');
  eq(session().status, 'open', 'nộp bị từ chối thì session vẫn open');

  // Chơi thật 10s rồi nộp thắng: +10, đúng contract.
  now += 10000;
  const win = await H.machineSubmit(call(A, { sessionId: start.sessionId, answers: winAnswers(start.questions) }));
  eq(win.outcome, 'win', 'đấu máy replay thắng');
  eq(win.right, 10, 'đúng 10 câu');
  eq(win.asked, 10, 'asked=10');
  eq(win.hpE, 0, 'hpE=0');
  eq(win.hpP, 100, 'hpP=100');
  eq(win.tuViAward.amount, 10, 'thắng đấu máy +10');
  eq(win.tuViAward.capped, false, 'đấu máy chưa capped');
  eq(win.tuViAward.dayKey, _pure.dayKeyVN(now), 'tuViAward.dayKey giờ VN');
  eq(win.tuViTotal, 10, 'tuViTotal sau thắng = 10');
  eq(win.realmBefore, 'Luyện Khí tầng 1', 'realmBefore đúng');
  eq(win.realm, 'Luyện Khí tầng 1', 'realm sau cộng đúng');
  eq(player('macA').wins, 1, 'wins đấu máy +1');
  eq(player('macA').tuViToday, 10, 'tuViToday tính chung trần ngày');

  // Nộp lại: idempotent, không cộng hai lần.
  const winAgain = await H.machineSubmit(call(A, { sessionId: start.sessionId, answers: winAnswers(start.questions) }));
  eq(winAgain.tuViAward.amount, 10, 'nộp lại trả result cũ');
  eq(player('macA').tuViTotal, 10, 'nộp lại không cộng hai lần');
  eq(player('macA').wins, 1, 'nộp lại không tăng wins hai lần');

  // Khai thắng giả: answers sai hết (kèm outcome tự khai) -> replay bác, thua +0.
  const start2 = await H.machineStart(call(A, { level: 'N5', mode: 'vocab' }));
  eq(start2.questions.length, 40, 'đấu máy vocab cấp 40 câu');
  now += 10000;
  const fake = await H.machineSubmit(call(A, {
    sessionId: start2.sessionId, outcome: 'win', tuViAward: 9999,
    answers: wrongAnswers(start2.questions),
  }));
  eq(fake.outcome, 'lose', 'khai thắng giả bị replay bác thành thua');
  eq(fake.tuViAward.amount, 0, 'thua đấu máy +0 (tu vi tự khai bị bỏ qua)');
  eq(player('macA').tuViTotal, 10, 'khai giả không được cộng tu vi');
  eq(player('macA').losses, 1, 'losses đấu máy +1');

  // Trận chưa kết thúc theo replay -> từ chối.
  const start3 = await H.machineStart(call(A, { level: 'N5', mode: 'grammar' }));
  now += 10000;
  await assert.rejects(
    H.machineSubmit(call(A, { sessionId: start3.sessionId, answers: winAnswers(start3.questions, 3) })),
    (e) => e.code === 'failed-precondition'
  );
  ok(true, 'chưa KO mà nộp -> failed-precondition');

  // Tổng claimedMs vượt thời gian server đo + dung sai -> từ chối.
  const start4 = await H.machineStart(call(A, { level: 'N5', mode: 'grammar' }));
  now += 6000; // đủ asked×500=5000 nhưng khai 10×1000=10000 > 6000+2000
  await assert.rejects(
    H.machineSubmit(call(A, { sessionId: start4.sessionId, answers: winAnswers(start4.questions) })),
    (e) => e.code === 'failed-precondition'
  );
  ok(true, 'khai tổng thời gian vượt server đo -> bị từ chối');

  // Trần 500 chung: đặt tuViToday=500 rồi thắng đấu máy -> capped amount 0.
  const pA = player('macA');
  pA.tuViToday = 500;
  pA.dayKey = _pure.dayKeyVN(now);
  const start5 = await H.machineStart(call(A, { level: 'N5', mode: 'grammar' }));
  now += 10000;
  const cappedWin = await H.machineSubmit(call(A, { sessionId: start5.sessionId, answers: winAnswers(start5.questions) }));
  eq(cappedWin.outcome, 'win', 'vẫn thắng trận khi chạm trần');
  eq(cappedWin.tuViAward.amount, 0, 'trần 500 chung: thắng đấu máy amount 0');
  eq(cappedWin.tuViAward.capped, true, 'trần chung: capped=true');

  // Session hết hạn 60 phút: submit/extend bị từ chối.
  const start6 = await H.machineStart(call(A, { level: 'N5', mode: 'grammar' }));
  now += 61 * 60 * 1000;
  await assert.rejects(
    H.machineSubmit(call(A, { sessionId: start6.sessionId, answers: winAnswers(start6.questions) })),
    (e) => e.code === 'failed-precondition'
  );
  ok(true, 'session quá 60 phút nộp bị từ chối');
  await assert.rejects(H.machineExtend(call(A, { sessionId: start6.sessionId })), (e) => e.code === 'failed-precondition');
  ok(true, 'session quá 60 phút extend bị từ chối');

  // Xóa dữ liệu: machine sessions của A bị xóa.
  const del = await H.deleteMyData(call(A, {}));
  ok(del.deletedMachineSessions >= 6, 'xóa battle_machine_sessions của user');
  ok(![...db._store.keys()].some((k) => k.startsWith('battle_machine_sessions/')), 'không còn machine session của user đã xóa');
}

// ------------------------------------------------- leaderboard (đợt 3)
async function leaderboardIntegration() {
  console.log('[integration] leaderboard week/total (đợt 3)');
  const db = makeFakeDb();
  // Thứ Sáu 2026-12-11 12:00 giờ VN (UTC+7) -> tuần Thứ Hai 2026-12-07.
  let now = Date.UTC(2026, 11, 11, 5, 0, 0);
  const battle = createBattlePvp({
    HttpsError: FakeHttpsError,
    onCall: (opts, fn) => fn,
    onSchedule: (opts, fn) => fn,
    functionsV1: null,
    db,
    fetchImpl: fakeFetch,
    now: () => now,
    getAccountCreatedAt: async () => now - 30 * 86400000,
  });
  const H = battle._handlers;
  const wk = _pure.weekKeyVN(now);
  eq(wk, '2026-12-07', 'tuần hiện tại bắt đầu Thứ Hai 2026-12-07 (giờ VN)');
  const seed = (uid, name, total, week, weekKey) => db._store.set(`battle_players/${uid}`, {
    nickname: name, nicknameKey: name.toLowerCase(), accountCreatedAt: now - 30 * 86400000,
    tuViTotal: total, tuViWeek: week, weekKey,
    tuViToday: 0, dayKey: _pure.dayKeyVN(now), wins: total / 10, draws: 0, losses: 0, updatedAt: now,
  });
  // 55 người trên mình + mình + 1 người tuần cũ (tuViWeek cao nhưng weekKey cũ).
  for (let i = 0; i < 55; i++) seed(`top${i}`, `Top ${i}`, 1000 - i * 10, 500 - i * 5, wk);
  seed('me', 'Mình', 100, 30, wk);
  seed('stale', 'Tuần Cũ', 5000, 999, '2026-11-30');
  seed('zero', 'Chưa Thắng', 0, 0, wk);
  const asMe = { auth: { uid: 'me', token: { name: 'Mình', firebase: { sign_in_provider: 'google.com' } } }, data: {} };

  const week = await H.leaderboard({ ...asMe, data: { scope: 'week' } });
  eq(week.items.length, 50, 'bảng tuần top 50');
  eq(week.items[0].name, 'Top 0', 'bảng tuần hạng 1 đúng');
  ok(!week.items.some((it) => it.name === 'Tuần Cũ'), 'tuViWeek tuần cũ không vào bảng tuần');
  ok(!week.items.some((it) => it.name === 'Chưa Thắng'), '0 tu vi tuần không vào bảng tuần');
  eq(week.me.rank, 56, 'hạng tuần của mình ngoài top 50 = 56');
  eq(week.me.tuVi, 30, 'tu vi tuần của mình đúng');
  eq(week.me.inTop, false, 'mình ngoài top tuần');

  const total = await H.leaderboard({ ...asMe, data: { scope: 'total' } });
  eq(total.items[0].name, 'Tuần Cũ', 'bảng tổng tính tu vi tích lũy (kể cả tuần cũ)');
  eq(total.me.rank, 57, 'hạng tổng của mình = 57 (55 top + tuần cũ trên mình)');
  eq(total.me.realm, 'Luyện Khí tầng 6', 'cảnh giới từ tu vi tổng 100');

  // Sang Thứ Hai tuần sau: bảng tuần reset (không ai còn weekKey hiện tại).
  now = Date.UTC(2026, 11, 14, 5, 0, 0); // Thứ Hai 2026-12-14 12:00 VN
  const nextWeek = await H.leaderboard({ ...asMe, data: { scope: 'week' } });
  eq(nextWeek.weekKey, '2026-12-14', 'weekKey sang Thứ Hai mới');
  eq(nextWeek.items.length, 0, 'tuần mới bảng tuần trống trước khi ai thắng');
  eq(nextWeek.me.tuVi, 0, 'tu vi tuần của mình reset 0 ở tuần mới');
  eq(nextWeek.me.rank, null, 'chưa thắng tuần mới thì chưa có hạng tuần');

  // Thắng 1 trận đấu máy ở tuần mới -> +10 vào bảng tuần.
  const start = await H.machineStart({ ...asMe, data: { level: 'N5', mode: 'grammar' } });
  now += 10000;
  const answers = [];
  let combo = 0; let hpE = 100;
  for (const q of start.questions) {
    combo += 1;
    hpE -= _pure.machineDamage(combo);
    answers.push({ choice: q.correctIndex, claimedMs: 1000 });
    if (hpE <= 0) break;
  }
  const sub = await H.machineSubmit({ ...asMe, data: { sessionId: start.sessionId, answers } });
  eq(sub.tuViAward.amount, 10, 'thắng đấu máy tuần mới +10');
  const after = await H.leaderboard({ ...asMe, data: { scope: 'week' } });
  eq(after.items.length, 1, 'bảng tuần mới chỉ mình sau trận thắng');
  eq(after.items[0].tuVi, 10, 'bảng tuần hiện 10 tu vi thực nhận');
  eq(after.me.rank, 1, 'hạng tuần của mình = 1');

  // Khách/anonymous không xem được bảng.
  await assert.rejects(
    H.leaderboard({ auth: { uid: 'anon', token: { firebase: { sign_in_provider: 'anonymous' } } }, data: { scope: 'week' } }),
    (e) => e.code === 'permission-denied'
  );
  ok(true, 'anonymous bị chặn xem bảng xếp hạng');
  await assert.rejects(H.leaderboard({ data: { scope: 'week' } }), (e) => e.code === 'unauthenticated');
  ok(true, 'chưa đăng nhập bị chặn xem bảng xếp hạng');

  // Xóa dữ liệu -> biến khỏi bảng.
  await H.deleteMyData({ ...asMe, data: {} });
  const asTop = { auth: { uid: 'top0', token: { name: 'Top 0', firebase: { sign_in_provider: 'google.com' } } }, data: { scope: 'total' } };
  const afterDel = await H.leaderboard(asTop);
  ok(!afterDel.items.some((it) => it.name === 'Mình'), 'xóa tài khoản/dữ liệu thì biến khỏi bảng xếp hạng');
}

// ------------------------------------------------- mục 1+2+3 (2026-12-13)
async function limitsNicknameAntiFarmIntegration() {
  console.log('[integration] mục 1 giới hạn lượt + config / mục 2 biệt danh / mục 3 chống cày');
  // Pure: config + nickname validation.
  eq(_pure.normalizeBattleConfig(null).dailyTurnLimitPerUser, 3, 'config mặc định 3 lượt/người/ngày');
  eq(_pure.normalizeBattleConfig(null).dailyChallengeLimitGlobal, 60, 'config mặc định 60 kèo/ngày toàn hệ thống');
  eq(_pure.normalizeBattleConfig({ dailyTurnLimitPerUser: 0 }).dailyTurnLimitPerUser, 0, 'config 0 = khóa hẳn');
  eq(_pure.normalizeBattleConfig({ dailyTurnLimitPerUser: 'x' }).dailyTurnLimitPerUser, 3, 'config hỏng -> mặc định');
  eq(_pure.validateNickname('ab').ok, false, 'biệt danh 2 ký tự bị chặn');
  eq(_pure.validateNickname('a'.repeat(17)).ok, false, 'biệt danh 17 ký tự bị chặn');
  eq(_pure.validateNickname('Kiếm Sĩ 01').ok, true, 'biệt danh hợp lệ qua');
  eq(_pure.validateNickname('c.ặ.c').ok, false, 'từ tục có dấu ngăn cách bị chặn');
  eq(_pure.validateNickname('Địt Mẹ').ok, false, 'từ tục bị chặn');
  eq(_pure.validateNickname('Khách').ok, false, 'tên dành riêng Khách bị chặn');
  eq(_pure.validateNickname('Admin').ok, false, 'tên dành riêng Admin bị chặn');
  eq(_pure.nicknameKeyOf('Kiếm Sĩ'), _pure.nicknameKeyOf('kiem si'), 'khóa duy nhất bỏ dấu');

  const db = makeFakeDb();
  let now = Date.UTC(2026, 11, 13, 5, 0, 0); // 12:00 VN 2026-12-13
  const ages = { young: now - 86400000, old1: now - 30 * 86400000, old2: now - 30 * 86400000, old3: now - 30 * 86400000 };
  const H = makeBattle(db, () => now, { getAccountCreatedAt: async (uid) => ages[uid] ?? (now - 30 * 86400000) });
  const call = (who, data) => ({ ...who, data });
  const Y = authOf('young', 'Tên Google Trẻ');
  const O1 = authOf('old1', 'Tên Google Một');
  const O2 = authOf('old2', 'Tên Google Hai');
  const O3 = authOf('old3', 'Tên Google Ba');

  // Mục 2: chưa đặt biệt danh -> mở/nhận/đấu máy tính điểm đều bị chặn.
  await assert.rejects(H.createChallenge(call(O1, { level: 'N5', mode: 'grammar', char: 'ninja' })),
    (e) => /biệt danh/i.test(e.message));
  ok(true, 'chưa đặt biệt danh: mở kèo bị chặn');
  await assert.rejects(H.machineStart(call(O1, { level: 'N5', mode: 'grammar' })),
    (e) => /biệt danh/i.test(e.message));
  ok(true, 'chưa đặt biệt danh: đấu máy tính điểm bị chặn');
  const prof0 = await H.getProfile(call(O1, {}));
  eq(prof0.needsNickname, true, 'profile báo needsNickname');
  eq(prof0.turnsUsedToday, 0, 'profile lượt hôm nay 0');
  eq(prof0.config.dailyTurnLimitPerUser, 3, 'profile config mặc định 3');

  await H.setNickname(call(O1, { nickname: 'Kiếm Sĩ' }));
  await assert.rejects(H.setNickname(call(O2, { nickname: 'kiem si' })),
    (e) => e.code === 'already-exists');
  ok(true, 'biệt danh trùng (khác dấu) bị chặn');
  await assert.rejects(H.setNickname(call(O2, { nickname: 'ab' })),
    (e) => e.code === 'invalid-argument');
  ok(true, 'biệt danh quá ngắn bị chặn ở server');
  await assert.rejects(H.setNickname(call(O2, { nickname: 'cặc' })),
    (e) => e.code === 'invalid-argument');
  ok(true, 'biệt danh tục bị chặn ở server');
  await H.setNickname(call(O2, { nickname: 'Ninja Hai' }));
  await H.setNickname(call(O3, { nickname: 'Pháp Sư Ba' }));
  await H.setNickname(call(Y, { nickname: 'Trẻ Tuổi' }));
  // Đổi trong 30 ngày bị chặn.
  await assert.rejects(H.setNickname(call(O1, { nickname: 'Tên Mới' })),
    (e) => /30 ngày/.test(e.message));
  ok(true, 'đổi biệt danh trong 30 ngày bị chặn');

  // Helper chơi trọn trận: opener đúng nO câu, receiver đúng nR câu nhanh hơn.
  async function play(opener, receiver, nO, nR) {
    const { id } = await H.createChallenge(call(opener, { level: 'N5', mode: 'grammar', char: 'ninja' }));
    const priv = () => db._store.get(`battle_private/${id}`);
    for (let i = 0; i < 20; i++) {
      await H.nextQuestion(call(opener, { id }));
      now += 1000;
      const ci = priv().questions[i].correctIndex;
      await H.submitAnswer(call(opener, { id, qIndex: i, choice: i < nO ? ci : (ci + 1) % 4, claimedMs: 1000 }));
      now += 100;
    }
    await H.claimChallenge(call(receiver, { id, char: 'mage' }));
    let last = null;
    for (let i = 0; i < 20; i++) {
      await H.nextQuestion(call(receiver, { id }));
      const ci = priv().questions[i].correctIndex;
      now += 500;
      last = await H.submitAnswer(call(receiver, { id, qIndex: i, choice: i < nR ? ci : (ci + 1) % 4, claimedMs: 500 }));
      now += 100;
    }
    return { id, last };
  }

  // Mục 3a: tài khoản trẻ (<3 ngày) thắng, người thua đúng >=5 -> vẫn +0.
  const youngWin = await play(O1, Y, 10, 20);
  eq(youngWin.last.tuViAward.winnerUid, 'young', 'tài khoản trẻ thắng trận');
  eq(youngWin.last.tuViAward.amount, 0, 'mục 3: tài khoản <3 ngày thắng không cộng tu vi');
  eq(youngWin.last.tuViAward.blockedReason, 'accountTooYoung', 'lý do accountTooYoung');
  eq(db._store.get('battle_players/young').tuViTotal, 0, 'tổng tu vi tài khoản trẻ giữ 0');
  eq(db._store.get('battle_players/young').wins, 1, 'vẫn ghi trận thắng');

  // Mục 3b: người thua đúng <5 -> người thắng (tài khoản cũ) +0.
  const fewWin = await play(O2, O1, 4, 20);
  eq(fewWin.last.tuViAward.amount, 0, 'mục 3: người thua đúng 4 câu -> người thắng +0');
  eq(fewWin.last.tuViAward.blockedReason, 'loserTooFewCorrect', 'lý do loserTooFewCorrect');
  eq(fewWin.last.tuViAward.loserRight, 4, 'loserRight=4');

  // Đối chứng: người thua đúng >=5 + tài khoản cũ -> +10.
  const okWin = await play(O2, O3, 10, 20);
  eq(okWin.last.tuViAward.amount, 10, 'đối chứng: thua đúng 10 + tài khoản cũ -> +10');
  eq(okWin.last.tuViAward.blockedReason, null, 'không bị chặn');

  // Mục 1: lượt hôm nay — O1: mở 1 + nhận 1 = 2; O2: mở 2; O3: nhận 1; Y: nhận 1.
  eq((await H.getProfile(call(O1, {}))).turnsUsedToday, 2, 'mục 1: mở+nhận tính chung (O1=2)');
  eq((await H.getProfile(call(O2, {}))).turnsUsedToday, 2, 'mục 1: O2 mở 2 kèo = 2 lượt');
  // O1 mở thêm 1 (lượt 3) rồi mở nữa bị chặn; nhận kèo cũng bị chặn.
  const extra = await H.createChallenge(call(O1, { level: 'N5', mode: 'grammar', char: 'ninja' }));
  ok(extra.id, 'lượt thứ 3 mở được');
  eq(extra.turnsUsedToday, 3, 'create trả turnsUsedToday=3');
  await assert.rejects(H.createChallenge(call(O1, { level: 'N5', mode: 'grammar', char: 'ninja' })),
    (e) => e.code === 'resource-exhausted' && /hết 3 lượt/.test(e.message));
  ok(true, 'mục 1: vượt 3 lượt/ngày mở kèo bị chặn');
  // Kèo của O2 đang open để O1 thử nhận (O2 mở, chơi xong).
  const { id: openId } = await H.createChallenge(call(O2, { level: 'N5', mode: 'grammar', char: 'ninja' }));
  for (let i = 0; i < 20; i++) {
    await H.nextQuestion(call(O2, { id: openId }));
    now += 1000;
    const ci = db._store.get(`battle_private/${openId}`).questions[i].correctIndex;
    await H.submitAnswer(call(O2, { id: openId, qIndex: i, choice: ci, claimedMs: 1000 }));
    now += 100;
  }
  await assert.rejects(H.claimChallenge(call(O1, { id: openId, char: 'mage' })),
    (e) => e.code === 'resource-exhausted');
  ok(true, 'mục 1: hết lượt thì nhận kèo cũng bị chặn');
  // Bảng kèo chỉ hiện biệt danh.
  const list = await H.listChallenges(call(O3, {}));
  const item = list.items.find((x) => x.id === openId);
  eq(item.openerName, 'Ninja Hai', 'bảng kèo hiện biệt danh người mở');
  ok(!JSON.stringify(list).includes('Tên Google'), 'bảng kèo không lộ tên Google');
  // V24: kèo draft của chính mình trả về myActive để giao diện hiện
  // "đang làm dở" + nút chơi tiếp; người khác không thấy draft đó.
  const listMine = await H.listChallenges(call(O1, {}));
  ok((listMine.myActive || []).some((x) => x.id === extra.id && x.status === 'draft'),
    'V24: myActive chứa kèo draft của chính mình');
  ok(!(list.myActive || []).some((x) => x.id === extra.id),
    'V24: người khác không thấy kèo draft trong myActive');

  // Config đổi không deploy: nâng giới hạn cá nhân lên 4 -> O1 mở được ngay.
  db._store.set('battle_config/config', { dailyTurnLimitPerUser: 4, dailyChallengeLimitGlobal: 60 });
  const extra2 = await H.createChallenge(call(O1, { level: 'N5', mode: 'grammar', char: 'ninja' }));
  ok(extra2.id, 'đổi config lên 4 lượt: mở thêm được ngay không deploy');
  // Công tắc tổng: đặt global = số kèo hôm nay -> kèo mới bị chặn.
  const prof = await H.getProfile(call(O3, {}));
  db._store.set('battle_config/config', { dailyTurnLimitPerUser: 4, dailyChallengeLimitGlobal: prof.challengesTodayGlobal });
  await assert.rejects(H.createChallenge(call(O3, { level: 'N5', mode: 'grammar', char: 'ninja' })),
    (e) => e.code === 'resource-exhausted' && /đủ số kèo/.test(e.message));
  ok(true, 'mục 1: công tắc tổng chặn kèo mới khi đủ 60 (config)');
  db._store.set('battle_config/config', { dailyTurnLimitPerUser: 3, dailyChallengeLimitGlobal: 60 });

  // Hoàn lượt khi hệ thống hủy: O3 nhận kèo openId, rồi O2 xóa dữ liệu ->
  // kèo claimed bị hủy, O3 được hoàn lượt nhận, O2 hoàn lượt mở + suất tổng.
  const o3Before = (await H.getProfile(call(O3, {}))).turnsUsedToday;
  const globalBefore = (await H.getProfile(call(O3, {}))).challengesTodayGlobal;
  await H.claimChallenge(call(O3, { id: openId, char: 'mage' }));
  eq((await H.getProfile(call(O3, {}))).turnsUsedToday, o3Before + 1, 'nhận kèo trừ 1 lượt');
  await H.deleteMyData(call(O2, {}));
  eq(db._store.get(`battle_challenges/${openId}`).status, 'expired', 'đối thủ xóa tài khoản -> kèo hủy');
  eq((await H.getProfile(call(O3, {}))).turnsUsedToday, o3Before, 'mục 1: hệ thống hủy kèo -> hoàn lượt người nhận');
  eq((await H.getProfile(call(O3, {}))).challengesTodayGlobal, globalBefore - 1, 'mục 1: hoàn suất toàn hệ thống');
  // Biệt danh của O2 được giải phóng.
  const reuse = await H.setNickname(call(authOf('newbie', 'X'), { nickname: 'Ninja Hai' }));
  eq(reuse.nickname, 'Ninja Hai', 'xóa tài khoản giải phóng biệt danh');

  // Snapshot cũ chứa tên Google không lộ qua list/get/leaderboard.
  db._store.set('battle_players/legacy', {
    displayName: 'Tên Google Cũ', tuViTotal: 100, tuViWeek: 100,
    weekKey: _pure.weekKeyVN(now), tuViToday: 0, dayKey: _pure.dayKeyVN(now),
    wins: 10, draws: 0, losses: 0, updatedAt: now,
  });
  db._store.set('battle_challenges/legacyOpen', {
    status: 'open', level: 'N5', mode: 'grammar', openerUid: 'legacy',
    openerName: 'Tên Google Cũ', openerTuVi: 100, openerRealm: 'Luyện Khí tầng 6',
    openerChar: 'ninja', createdAt: now, openAt: now, expiresAt: now + 3600000,
    claimedByUid: null, receiverName: null, hpOpener: 100, hpReceiver: 100,
  });
  const list2 = await H.listChallenges(call(O3, {}));
  const legacyItem = list2.items.find((x) => x.id === 'legacyOpen');
  eq(legacyItem.openerName, 'Người chơi', 'snapshot cũ chưa có biệt danh -> Người chơi');
  ok(!JSON.stringify(list2).includes('Tên Google Cũ'), 'list không lộ tên Google cũ');
  const lb = await H.leaderboard(call(O3, { scope: 'total' }));
  ok(!JSON.stringify(lb).includes('Tên Google'), 'leaderboard không lộ tên Google');
  ok(lb.items.some((x) => x.name === 'Người chơi'), 'leaderboard người chưa đặt biệt danh hiện Người chơi');

  // Đổi biệt danh sau 30 ngày được; tên cũ giải phóng.
  now += 31 * 86400000;
  const renamed = await H.setNickname(call(O1, { nickname: 'Kiếm Thánh' }));
  eq(renamed.nickname, 'Kiếm Thánh', 'sau 30 ngày đổi biệt danh được');
  const reuse2 = await H.setNickname(call(authOf('newbie2', 'Y'), { nickname: 'Kiếm Sĩ' }));
  eq(reuse2.nickname, 'Kiếm Sĩ', 'đổi tên giải phóng biệt danh cũ');

  // Đấu máy giữ nguyên: tài khoản trẻ thắng đấu máy vẫn +10.
  const start = await H.machineStart(call(Y, { level: 'N5', mode: 'grammar' }));
  now += 10000;
  const answers = [];
  let combo = 0; let hpE = 100;
  for (const q of start.questions) {
    combo += 1; hpE -= _pure.machineDamage(combo);
    answers.push({ choice: q.correctIndex, claimedMs: 1000 });
    if (hpE <= 0) break;
  }
  const sub = await H.machineSubmit(call(Y, { sessionId: start.sessionId, answers }));
  eq(sub.tuViAward.amount, 10, 'đấu máy giữ nguyên: tài khoản trẻ thắng vẫn +10');
}

integration()
  .then(limitsNicknameAntiFarmIntegration)
  .then(tuViIntegration)
  .then(machineIntegration)
  .then(leaderboardIntegration)
  .then(() => console.log(`\nALL ${passed} CHECKS PASSED`))
  .catch((err) => {
    console.error('\nTEST FAILED:', err);
    process.exit(1);
  });

'use strict';
/**
 * battle-pvp.js — Thách đấu PvP async cho game /battle (ĐỢT 1 + 2 + 3 backend).
 *
 * Luật (chốt 2026-12-11, xem ~/workspace/battle-game/pvp-tutien-design-report.md):
 * 20 câu, mỗi bên 100 máu, thua 1 câu −5 máu. Cả hai đúng -> nhanh hơn thắng
 * câu (làm tròn 0,1s); một người đúng -> người đó thắng câu; còn lại hòa câu,
 * không ai mất máu. Hết 20 câu: so máu -> tổng thời gian -> hòa.
 * Kèo lên bảng (open) sau khi người mở làm xong 20 câu, hạn nhận 48h.
 * Người nhận có 15 phút từ lúc giành kèo (claimedAt) để làm xong; quá hạn
 * sweep chốt các câu còn lại là sai/hết giờ.
 *
 * ĐỢT 2 (tu vi + cảnh giới, chốt 2026-12-12): CHỈ trận thắng +10 tu vi, cả
 * thách đấu lẫn đấu máy; hòa/thua/đúng câu +0. Trần 500 tu vi/ngày tính
 * chung hai loại trận, ngày theo giờ Việt Nam; chạm trần (hôm nay + 10 > 500)
 * thì amount = 0, capped = true (không cộng phần lẻ). Cùng một cặp thách đấu
 * chỉ tính tu vi tối đa 3 trận/ngày (battle_pair_days). Cộng tu vi + cập
 * nhật wins/draws/losses nằm trong CÙNG transaction chốt trận, chống cộng
 * hai lần bằng cờ priv.tuViAwarded; kết quả thưởng lưu pub.tuViAward.
 * Đấu máy chấm lại phía server qua battle_machine_sessions (xem mục đấu máy
 * bên dưới).
 *
 * MỤC 1+2+3 (2026-12-13, V22): giới hạn lượt thách đấu 3/người/ngày
 * (mở+nhận, giờ VN) + công tắc tổng 60 kèo mới/ngày, cả hai trong
 * battle_config/config sửa không cần deploy (client bị cấm đọc/ghi);
 * biệt danh 3–16 ký tự duy nhất/lọc tục/đổi 1 lần 30 ngày, nhãn/bảng chỉ
 * hiện biệt danh không bao giờ tên Google; chống cày: tài khoản <3 ngày
 * tuổi (Firebase Auth creationTime) hoặc người thua đúng <5 câu thì người
 * thắng không cộng tu vi thách đấu (đấu máy giữ nguyên).
 *
 * ĐỢT 3 (bảng xếp hạng Tuần + Tổng): battleLeaderboard trả top 50 + hạng của
 * chính người chơi. Tuần từ Thứ Hai 00:00 giờ VN (weekKey); bảng tuần chỉ
 * gồm doc weekKey = tuần hiện tại, tuViWeek reset lười khi ghi hồ sơ.
 * Chỉ người đã đăng nhập xem được.
 *
 * Collections (Admin SDK ghi; rules do luồng khác lo — battle_private,
 * battle_pair_days, battle_machine_sessions phải deny-all phía client,
 * battle_challenges/battle_players đọc khi đăng nhập, client không ghi):
 *   battle_challenges/{id}  public, thời gian là ms number.
 *   battle_private/{id}     seed + 20 câu + đáp án + bài làm 2 bên (bí mật).
 *   battle_players/{uid}    hồ sơ tu vi; chỉ server ghi.
 *   battle_pair_days/{hash} đếm trận tính tu vi của 1 cặp/ngày (bí mật).
 *   battle_machine_sessions/{id} phiên đấu máy + đáp án đúng (bí mật).
 *
 * Bảo mật đáp án: client chỉ nhận từng câu qua battleNextQuestion, payload
 * KHÔNG có correctIndex/meaning/explain/seed/thời gian đối thủ. Trường
 * word/reading bị ẩn khi chính nó là đáp án (type 'word' ẩn word, type
 * 'reading' ẩn reading) để không lộ đáp án qua field phụ.
 *
 * Thời gian hiệu lực mỗi câu = claimedMs kẹp [300, serverElapsed từ issuedAt].
 * Hạn câu 10s + 2s dung sai: nộp sau issuedAt+12s tính hết giờ (sai).
 * awaitingSince = mốc nộp câu trước; xin câu kế tiếp sau >15s kể từ mốc đó
 * thì câu kế tiếp tự tính hết giờ (client diễn chiêu xong xin tiếp).
 *
 * Answer record lưu thêm outcome/hpOpener/hpReceiver/right/totalMs (snapshot
 * sau câu đó) để nộp lại (idempotent) trả đúng kết quả cũ.
 * outcomes[i].outcome tính theo góc nhìn NGƯỜI NHẬN ('win' = người nhận
 * thắng câu i, người mở mất 5 máu).
 */

const crypto = require('crypto');
const vm = require('vm');

const REGION = 'asia-northeast1';
const LEVELS = ['N5', 'N4', 'N3', 'N2', 'N1'];
const MODES = ['vocab', 'kanji', 'grammar', 'particles'];
const MODE_ALIASES = { particle: 'particles', 'tro-tu': 'particles', 'tu-vung': 'vocab', 'ngu-phap': 'grammar', 'cach-doc': 'kanji', 'hantu': 'kanji', 'han-tu': 'kanji' };
const CHARS = ['swordsman', 'ninja', 'samurai', 'mage', 'archer', 'boxer'];

const QUESTION_COUNT = 20;
const START_HP = 100;
const HP_PER_LOST_QUESTION = 5;
const QUESTION_MS = 10000; // hạn 1 câu
const QUESTION_TOLERANCE_MS = 2000; // dung sai mạng
const MIN_ANSWER_MS = 300; // chặn khai siêu nhanh
const AWAITING_TIMEOUT_MS = 15000; // xin câu sau quá 15s từ mốc nộp câu trước -> câu kế hết giờ
const OPEN_TTL_MS = 48 * 3600 * 1000; // hạn nhận kèo / hạn draft
const CLAIM_TTL_MS = 15 * 60 * 1000; // người nhận có 15 phút từ claimedAt
const MAX_ACTIVE_PER_OPENER = 20; // chống spam tạo kèo (draft+open+claimed)
const DATA_CACHE_TTL_MS = 60 * 60 * 1000;
const TU_VI_PER_WIN = 10; // chỉ thắng mới có tu vi
const TU_VI_DAILY_CAP = 500; // trần/ngày, chung thách đấu + đấu máy (giờ VN)
const PAIR_DAILY_LIMIT = 3; // cùng 1 cặp chỉ tính tu vi 3 trận/ngày (giới hạn cũ, khác giới hạn lượt dưới)
// Mục 1 (2026-12-13): giới hạn LƯỢT thách đấu/ngày — mặc định khi chưa có
// tài liệu cấu hình battle_config/config; sửa config trên Firestore là có
// hiệu lực ngay, không cần deploy. Client bị rules cấm đọc/ghi config.
const DEFAULT_DAILY_TURN_LIMIT_PER_USER = 3; // mở + nhận kèo tính chung, ngày giờ VN
const DEFAULT_DAILY_CHALLENGE_LIMIT_GLOBAL = 60; // công tắc tổng: kèo MỚI/ngày toàn hệ thống
// Mục 2: biệt danh 3–16 ký tự, đổi tối đa 1 lần/30 ngày (server kiểm).
const NICKNAME_MIN_LEN = 3;
const NICKNAME_MAX_LEN = 16;
const NICKNAME_CHANGE_COOLDOWN_MS = 30 * 24 * 3600 * 1000;
// Mục 3: chống cày — tài khoản < 3 ngày tuổi thắng thách đấu không cộng tu
// vi; người thua phải đúng ít nhất 5 câu thì người thắng mới được tu vi
// (chỉ thách đấu; đấu máy giữ nguyên luật cũ).
const ACCOUNT_MIN_AGE_MS = 3 * 24 * 3600 * 1000;
const LOSER_MIN_CORRECT = 5;
const MACHINE_QUESTION_BATCH = 40; // câu server cấp mỗi lần start/extend đấu máy
const MACHINE_SESSION_TTL_MS = 60 * 60 * 1000; // phiên đấu máy sống 60 phút
const MACHINE_MIN_MS_PER_QUESTION = 500; // chống nộp tức thì: serverElapsed >= asked*500

const DATA_URLS = {
  grammar: 'https://sorakanji.com/battle/grammar.js',
  particles: 'https://sorakanji.com/battle/particles.js',
  vocabHigh: 'https://sorakanji.com/battle/vocab-high.js',
  vocabMinna: 'https://sorakanji.com/mobile/assets/vocab-minna.js',
};
const DATA_GLOBALS = {
  grammar: 'BATTLE_GRAMMAR',
  particles: 'BATTLE_PARTICLES',
  vocabHigh: 'BATTLE_VOCAB_HIGH',
  vocabMinna: 'VOCAB_MINNA',
};

// ---------------------------------------------------------------------------
// Cảnh giới (pure) — bảng MỚI chốt 2026-12-12, thay bảng cũ (Đại Đế 83.700):
// 9 cảnh giới × 9 tầng rồi Đại Đế = 82 bậc. Tu vi mỗi tầng theo cảnh giới:
// Luyện Khí 20, Trúc Cơ 40, Kim Đan 60, Nguyên Anh 100, Hóa Thần 150,
// Luyện Hư 220, Hợp Thể 320, Đại Thừa 450, Độ Kiếp 650.
// Mốc bắt đầu cảnh giới: 0, 180, 540, 1080, 1980, 3330, 5310, 8190, 12240;
// Đại Đế từ 18090 (= 12240 + 9×650). Phải qua đủ tầng 1–9 mới lên cảnh giới
// sau. Người có tu vi tích lũy theo bảng cũ giữ nguyên tổng, cảnh giới/tầng
// suy lại từ tổng theo bảng này.
// ---------------------------------------------------------------------------
const REALMS = ['Luyện Khí', 'Trúc Cơ', 'Kim Đan', 'Nguyên Anh', 'Hóa Thần', 'Luyện Hư', 'Hợp Thể', 'Đại Thừa', 'Độ Kiếp'];
const TIER_COSTS = [20, 40, 60, 100, 150, 220, 320, 450, 650]; // tu vi/tầng của từng cảnh giới
const REALM_STARTS = [];
{
  let acc = 0;
  for (let i = 0; i < REALMS.length; i++) {
    REALM_STARTS.push(acc);
    acc += TIER_COSTS[i] * 9;
  }
}
const DAI_DE_THRESHOLD = REALM_STARTS[REALMS.length - 1] + TIER_COSTS[REALMS.length - 1] * 9; // 18090

function realmForTuVi(total) {
  const t = typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0;
  if (t >= DAI_DE_THRESHOLD) return 'Đại Đế';
  let realmIdx = 0;
  while (realmIdx < REALMS.length - 1 && t >= REALM_STARTS[realmIdx + 1]) realmIdx += 1;
  const tier = Math.min(9, Math.floor((t - REALM_STARTS[realmIdx]) / TIER_COSTS[realmIdx]) + 1);
  return `${REALMS[realmIdx]} tầng ${tier}`;
}

// ---------------------------------------------------------------------------
// Logic thuần: so câu, máu, thắng thua, kẹp thời gian.
// ---------------------------------------------------------------------------

/** So 1 câu theo góc nhìn của `mine`: 'win' | 'lose' | 'draw'. */
function compareAnswers(mine, opp) {
  const myRight = !!(mine && mine.correct);
  const oppRight = !!(opp && opp.correct);
  if (myRight && oppRight) {
    const myTenth = Math.round((mine.ms || 0) / 100); // làm tròn 0,1s
    const oppTenth = Math.round((opp.ms || 0) / 100);
    if (myTenth < oppTenth) return 'win';
    if (myTenth > oppTenth) return 'lose';
    return 'draw';
  }
  if (myRight) return 'win';
  if (oppRight) return 'lose';
  return 'draw';
}

/** Máu hai bên từ outcomes (góc nhìn người nhận). */
function hpFromOutcomes(outcomes) {
  let hpOpener = START_HP;
  let hpReceiver = START_HP;
  for (const o of outcomes || []) {
    if (!o) continue;
    if (o.outcome === 'win') hpOpener -= HP_PER_LOST_QUESTION;
    else if (o.outcome === 'lose') hpReceiver -= HP_PER_LOST_QUESTION;
  }
  return { hpOpener: Math.max(0, hpOpener), hpReceiver: Math.max(0, hpReceiver) };
}

/** Chốt thắng thua: máu -> tổng thời gian (nhỏ hơn thắng) -> hòa (null). */
function decideWinner(priv) {
  if (priv.hpOpener !== priv.hpReceiver) {
    return priv.hpOpener > priv.hpReceiver ? priv.openerUid : priv.receiverUid;
  }
  const oMs = (priv.opener && priv.opener.totalMs) || 0;
  const rMs = (priv.receiver && priv.receiver.totalMs) || 0;
  if (oMs !== rMs) return oMs < rMs ? priv.openerUid : priv.receiverUid;
  return null; // hòa
}

/** ms hiệu lực = claimedMs kẹp [300, serverElapsed]. claimedMs hỏng -> serverElapsed. */
function clampMs(claimedMs, serverElapsed) {
  const elapsed = Math.max(0, Math.floor(serverElapsed || 0));
  let claimed = typeof claimedMs === 'number' && Number.isFinite(claimedMs) ? Math.floor(claimedMs) : elapsed;
  if (claimed > elapsed) claimed = elapsed;
  if (claimed < MIN_ANSWER_MS) claimed = MIN_ANSWER_MS;
  return claimed;
}

/** Sát thương đấu máy theo combo đúng liên tiếp (luật client hiện tại):
 *  combo 1–2: 6, 3–4: 8, 5–6: 10, 7/14/21… (bội của 7): 20, còn lại 8+: 12. */
function machineDamage(combo) {
  if (combo % 7 === 0) return 20;
  if (combo <= 2) return 6;
  if (combo <= 4) return 8;
  if (combo <= 6) return 10;
  return 12;
}

/**
 * Chấm lại trận đấu máy phía server (pure): HP 100/100, đúng combo++ và địch
 * mất machineDamage(combo), sai/hết giờ (choice null/-1) mình −10, combo = 0;
 * dừng ngay khi một bên <= 0. answers đã được validate hình dạng trước.
 * Trả { finished, outcome, right, asked, hpP, hpE } — hp kẹp về [0,100];
 * outcome null khi chưa KO (finished=false). asked = số câu đã chấm tới KO.
 */
function replayMachine(questions, answers) {
  let hpP = START_HP;
  let hpE = START_HP;
  let combo = 0;
  let right = 0;
  let asked = 0;
  for (let i = 0; i < answers.length; i++) {
    const q = questions[i];
    const choice = answers[i].choice === -1 ? null : answers[i].choice;
    asked = i + 1;
    if (choice !== null && q && choice === q.correctIndex) {
      combo += 1;
      right += 1;
      hpE -= machineDamage(combo);
    } else {
      combo = 0;
      hpP -= 10;
    }
    if (hpE <= 0 || hpP <= 0) break;
  }
  const finished = hpE <= 0 || hpP <= 0;
  let outcome = null;
  if (finished) outcome = hpE <= 0 && hpP <= 0 ? 'draw' : hpE <= 0 ? 'win' : 'lose';
  return {
    finished,
    outcome,
    right,
    asked,
    hpP: Math.max(0, hpP),
    hpE: Math.max(0, hpE),
  };
}

// ---------------------------------------------------------------------------
// Sinh câu hỏi (mirror logic client /battle: distractor an toàn).
// ---------------------------------------------------------------------------
function normStr(s) { return String(s == null ? '' : s).toLowerCase().trim(); }
function meaningTokens(s) {
  return normStr(s).split(/[;,、/]+/).map((t) => t.trim()).filter(Boolean);
}
function meaningsOverlap(a, b) {
  const na = normStr(a);
  const nb = normStr(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.indexOf(nb) !== -1 || nb.indexOf(na) !== -1) return true;
  const ta = meaningTokens(a);
  const tb = meaningTokens(b);
  for (let i = 0; i < ta.length; i++) for (let j = 0; j < tb.length; j++) if (ta[i] === tb[j]) return true;
  return false;
}
/* V21: Từ vựng = meaning/word; Cách đọc Hán tự (kanji) = reading/kword. */
const VOCAB_QTYPES = ['meaning', 'word'];
const KANJI_QTYPES = ['reading', 'kword'];
function vocabAnswerOf(entry, type) {
  if (type === 'meaning') return entry.meaning;
  if (type === 'reading') return entry.reading;
  return entry.word;
}
function vocabPromptOf(entry, type) {
  if (type === 'word') return entry.meaning;
  if (type === 'kword') return entry.reading;
  return entry.word;
}
function distractorUnsafe(entry, cand, type) {
  if (cand === entry) return true;
  const cv = vocabAnswerOf(cand, type);
  const ev = vocabAnswerOf(entry, type);
  if (!cv || !String(cv).trim()) return true;
  if (normStr(cv) === normStr(ev)) return true;
  if (type === 'meaning') {
    if (meaningsOverlap(cand.meaning, entry.meaning)) return true;
  } else if (type === 'reading') {
    if (normStr(cand.reading) === normStr(entry.reading)) return true;
  } else if (type === 'kword') {
    if (normStr(cand.word) === normStr(entry.word)) return true;
    if (normStr(cand.reading) === normStr(entry.reading)) return true;
  } else {
    if (normStr(cand.word) === normStr(entry.word)) return true;
    if (meaningsOverlap(cand.meaning, entry.meaning)) return true;
  }
  return false;
}
function shuffle(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}
/** 1 câu từ vựng (mirror buildQuestion của client). Trả null nếu không đủ distractor. */
function buildVocabQuestion(pool, rnd, usedIdx, mode) {
  const types = mode === 'kanji' ? KANJI_QTYPES : VOCAB_QTYPES;
  const type = types[Math.floor(rnd() * types.length)];
  let entry = null;
  let idx = -1;
  let tries = 0;
  while (tries < 60) {
    idx = Math.floor(rnd() * pool.length);
    const cand = pool[idx];
    tries++;
    if (usedIdx && usedIdx[idx]) continue;
    if (!cand || !cand.word || !cand.meaning) continue;
    if (type === 'reading' || type === 'kword') {
      if (normStr(cand.word) === normStr(cand.reading)) continue; // từ thuần kana lộ đáp án
      if (!cand.reading) continue;
    }
    entry = cand;
    break;
  }
  if (!entry) {
    for (let k = 0; k < pool.length; k++) {
      const c2 = pool[k];
      if (c2 && c2.word && c2.meaning && ((type !== 'reading' && type !== 'kword') || normStr(c2.word) !== normStr(c2.reading))) {
        entry = c2; idx = k; break;
      }
    }
  }
  if (!entry) return null;
  if (usedIdx) usedIdx[idx] = true;
  const correct = vocabAnswerOf(entry, type);
  const chosen = [];
  const chosenEntries = [];
  const seenVal = {};
  seenVal[normStr(correct)] = true;
  const order = shuffle(pool.map((_, i) => i), rnd);
  for (let oi = 0; oi < order.length && chosen.length < 3; oi++) {
    const c = pool[order[oi]];
    if (!c || distractorUnsafe(entry, c, type)) continue;
    const v = vocabAnswerOf(c, type);
    const nv = normStr(v);
    if (seenVal[nv]) continue;
    seenVal[nv] = true;
    chosen.push(v);
    chosenEntries.push(c);
  }
  if (chosen.length < 3) return null;
  const pairs = shuffle([{ v: correct, e: entry }].concat(
    chosen.map((v, i) => ({ v, e: chosenEntries[i] }))), rnd);
  const options = pairs.map((x) => x.v);
  return {
    type,
    prompt: vocabPromptOf(entry, type),
    options,
    optionReadings: pairs.map((x) => (x.e && x.e.reading) || null),
    correctIndex: options.indexOf(correct),
    word: entry.word,
    reading: entry.reading || null,
    meaning: entry.meaning,
    explain: null,
  };
}

/** RNG xác định từ seed (mulberry32) để seed lưu trong private có ý nghĩa. */
function rngFromSeed(seed) {
  let h = 2166136261;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return function rnd() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sinh đủ `count` câu từ dữ liệu đã parse (mặc định 20 cho PvP; đấu máy xin
 * 40/lần). data: { grammar?, particles?, vocabHigh?, vocabMinna? } (object
 * theo level). Ném Error('INSUFFICIENT_QUESTIONS') nếu bank không đủ.
 * Grammar/particles: bank >= count thì không lặp câu; bank nhỏ hơn count
 * (chỉ xảy ra khi đấu máy xin 40 mà bank cấp đó ít hơn) thì xáo lại theo
 * vòng, tránh lặp ngay câu vừa ra — trận đấu máy vốn có thể gặp lại câu.
 * PvP count=20 vẫn chặt: bank < 20 là lỗi. Vocab không lặp từ trong 1 lô.
 */
function generateQuestions({ level, mode, seed, data, count = QUESTION_COUNT }) {
  const rnd = rngFromSeed(seed);
  if (mode === 'grammar' || mode === 'particles') {
    const bank = (data[mode] || {})[level];
    if (!Array.isArray(bank) || bank.length < Math.min(count, QUESTION_COUNT)) {
      throw new Error('INSUFFICIENT_QUESTIONS');
    }
    let picked;
    if (bank.length >= count) {
      picked = shuffle(bank.map((_, i) => i), rnd).slice(0, count);
    } else {
      picked = [];
      while (picked.length < count) {
        const cycle = shuffle(bank.map((_, i) => i), rnd);
        if (picked.length && cycle.length > 1 && cycle[0] === picked[picked.length - 1]) {
          const t = cycle[0]; cycle[0] = cycle[1]; cycle[1] = t;
        }
        picked.push(...cycle);
      }
      picked = picked.slice(0, count);
    }
    return picked.map((i) => {
      const item = bank[i];
      const correctText = item.o[item.a];
      const options = shuffle(item.o.slice(), rnd);
      return {
        type: mode,
        prompt: item.q,
        options,
        correctIndex: options.indexOf(correctText),
        word: null,
        reading: null,
        meaning: null,
        explain: item.ex || null,
      };
    });
  }
  // vocab: N3/N2/N1 từ vocab-high, N5/N4 từ vocab-minna (mirror poolFor client).
  const high = (data.vocabHigh || {})[level];
  const pool = Array.isArray(high) ? high : (data.vocabMinna || {})[level];
  if (!Array.isArray(pool) || pool.length < 50) throw new Error('INSUFFICIENT_QUESTIONS');
  const questions = [];
  const usedIdx = {};
  const usedWords = {};
  let guard = 0;
  while (questions.length < count && guard < Math.max(500, count * 25)) {
    guard++;
    const q = buildVocabQuestion(pool, rnd, usedIdx, mode);
    if (!q) continue;
    if (usedWords[normStr(q.word)]) continue; // không lặp từ trong 1 lô câu
    usedWords[normStr(q.word)] = true;
    questions.push(q);
  }
  if (questions.length < count) throw new Error('INSUFFICIENT_QUESTIONS');
  return questions;
}

/**
 * Câu đấu máy gửi xuống client: KÈM correctIndex/meaning/explain vì client
 * phải hiện đúng/sai + chạy đòn ngay như hiện tại, không chờ server từng câu.
 * Giới hạn nói rõ: đáp án vốn tra được từ dữ liệu câu hỏi công khai của game
 * nên việc gửi correctIndex không lộ thêm bí mật nào của người khác; chống
 * khai khống tu vi dựa vào chấm lại cuối trận (replay + kiểm nhịp thời gian
 * + trần 500/ngày), không dựa vào giấu đáp án đấu máy. Khác hẳn PvP, nơi
 * correctIndex/thời gian đối thủ tuyệt đối không gửi xuống (sanitizeQuestion).
 */
function machineQuestionForClient(q) {
  return {
    type: q.type,
    prompt: q.prompt,
    options: q.options.slice(),
    optionReadings: Array.isArray(q.optionReadings) ? q.optionReadings.slice() : null,
    correctIndex: q.correctIndex,
    word: q.word || null,
    reading: q.reading || null,
    meaning: q.meaning || null,
    explain: q.explain || null,
  };
}

/** Câu PvP gửi xuống client: bỏ correctIndex/meaning/explain; ẩn field lộ đáp án. */
function sanitizeQuestion(q) {
  return {
    type: q.type,
    prompt: q.prompt,
    options: q.options.slice(),
    optionReadings: q.type === 'kword' ? null
      : (Array.isArray(q.optionReadings) ? q.optionReadings.slice() : null),
    word: (q.type === 'word' || q.type === 'kword') ? null : (q.word || null),
    reading: q.type === 'reading' ? null : (q.reading || null),
  };
}

// ---------------------------------------------------------------------------
// Ngày/tuần giờ Việt Nam cho battle_players (đợt 2 dùng).
// ---------------------------------------------------------------------------
const VN_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
});
function vnYmd(ms) {
  const parts = {};
  for (const p of VN_DATE_FMT.formatToParts(new Date(ms))) parts[p.type] = p.value;
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
}
function fmtYmd(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function dayKeyVN(ms) {
  const { y, m, d } = vnYmd(ms);
  return fmtYmd(y, m, d);
}
/** weekKey = ngày Thứ Hai của tuần (giờ VN), dạng YYYY-MM-DD. */
function weekKeyVN(ms) {
  const { y, m, d } = vnYmd(ms);
  const utc = Date.UTC(y, m - 1, d);
  const dow = new Date(utc).getUTCDay(); // 0=CN..6=T7
  const backToMonday = (dow + 6) % 7;
  const mon = new Date(utc - backToMonday * 86400000);
  return fmtYmd(mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate());
}

// ---------------------------------------------------------------------------
// Mục 1: cấu hình giới hạn lượt (pure). battle_config/config do admin sửa
// trực tiếp trên Firestore (client bị rules cấm đọc/ghi); server đọc mỗi lần
// mở/nhận kèo nên đổi config có hiệu lực ngay không cần deploy. Giá trị hỏng
// (không phải số nguyên >= 0) rơi về mặc định; 0 = khóa hẳn (công tắc tắt).
// ---------------------------------------------------------------------------
function normalizeBattleConfig(data) {
  const d = data && typeof data === 'object' ? data : {};
  const pick = (v, def) => (Number.isInteger(v) && v >= 0 && v <= 100000 ? v : def);
  return {
    dailyTurnLimitPerUser: pick(d.dailyTurnLimitPerUser, DEFAULT_DAILY_TURN_LIMIT_PER_USER),
    dailyChallengeLimitGlobal: pick(d.dailyChallengeLimitGlobal, DEFAULT_DAILY_CHALLENGE_LIMIT_GLOBAL),
  };
}

// ---------------------------------------------------------------------------
// Mục 2: biệt danh (pure). 3–16 ký tự (đếm theo code point), chữ/số/khoảng
// trắng/_/./-; lọc từ tục + tên dành riêng trên bản đã bỏ dấu + bỏ ký tự
// ngăn cách (chống "c.ặ.c", "c a c"). Khóa duy nhất = bỏ dấu + thường hóa +
// gộp khoảng trắng (chống trùng/giả mạo khác dấu). Server kiểm trong
// transaction với battle_nicknames/{key} nên hai người giành cùng tên chỉ
// một người được.
// ---------------------------------------------------------------------------
function stripDiacritics(s) {
  return String(s == null ? '' : s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D');
}
function nicknameKeyOf(nickname) {
  return stripDiacritics(String(nickname || '').trim().replace(/\s+/g, ' ')).toLowerCase();
}
const NICKNAME_RESERVED = new Set([
  'khach', 'yeu thu', 'nguoi choi', 'da xoa', 'admin', 'administrator',
  'mod', 'moderator', 'system', 'sorakanji', 'sora kanji', 'ban quan tri',
  'quan tri vien', 'nhan vien', 'ho tro', 'support',
]);
// Từ tục (bản bỏ dấu, so trên chuỗi đã bỏ mọi ký tự ngăn cách). Chỉ liệt kê
// từ mạnh để tránh chặn nhầm tên thường; danh sách bổ sung được khi cần.
const NICKNAME_PROFANITY = [
  'cac', 'buoi', 'ditme', 'duma', 'dume', 'ducha', 'dcm', 'dmm', 'vcl',
  'lonme', 'conlon', 'cailon', 'loz', 'l0n', 'c4c', 'd1t', 'ditconme',
  'meocho', 'cho de', 'sucvat', 'matday', 'khon nan', 'fuck', 'fck',
  'shit', 'bitch', 'pussy', 'dick', 'porn', 'sex', 'xxx',
];
function validateNickname(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Biệt danh không hợp lệ.' };
  const nickname = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().replace(/\s+/g, ' ');
  const len = [...nickname].length;
  if (len < NICKNAME_MIN_LEN || len > NICKNAME_MAX_LEN) {
    return { ok: false, error: `Biệt danh phải từ ${NICKNAME_MIN_LEN} đến ${NICKNAME_MAX_LEN} ký tự.` };
  }
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(nickname)) {
    return { ok: false, error: 'Biệt danh chỉ gồm chữ, số, khoảng trắng và _ . -' };
  }
  if (!/\p{L}/u.test(nickname)) {
    return { ok: false, error: 'Biệt danh phải có ít nhất một chữ cái.' };
  }
  const key = nicknameKeyOf(nickname);
  if (NICKNAME_RESERVED.has(key)) {
    return { ok: false, error: 'Biệt danh này không dùng được. Hãy chọn tên khác.' };
  }
  const tokens = key.split(/[^a-z0-9]+/).filter(Boolean);
  const badTokens = ['cac', 'lon', 'dit', 'du', 'dm', 'vl', 'cc', 'buoi', 'loz'];
  if (tokens.some((t) => badTokens.includes(t))) {
    return { ok: false, error: 'Biệt danh chứa từ không phù hợp. Hãy chọn tên khác.' };
  }
  const compact = key.replace(/[^a-z0-9]/g, '');
  for (const bad of NICKNAME_PROFANITY) {
    const b = bad.replace(/[^a-z0-9]/g, '');
    if (b && compact.includes(b)) {
      return { ok: false, error: 'Biệt danh chứa từ không phù hợp. Hãy chọn tên khác.' };
    }
  }
  return { ok: true, nickname, key };
}

/** Tên hiển thị công khai của 1 hồ sơ: CHỈ biệt danh; chưa đặt -> 'Người
 *  chơi'. Tuyệt đối không rơi về tên Google/email (displayName cũ). */
function publicNameOf(playerData) {
  const n = playerData && typeof playerData.nickname === 'string'
    ? playerData.nickname.trim() : '';
  return n || 'Người chơi';
}

// ---------------------------------------------------------------------------
// battle_players + cộng tu vi (pure): chuẩn hóa hồ sơ, kẹp trần ngày, ghi
// thắng/hòa/thua. Mọi đường cộng điểm (PvP chốt trận, đấu máy submit) đều qua
// applyPlayerResult trong transaction của đường đó.
// ---------------------------------------------------------------------------
function numOr0(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Hồ sơ chuẩn từ doc cũ/thiếu field; tuViToday/tuViWeek reset khi sang
 *  ngày/tuần mới (giờ VN). tuViTotal giữ nguyên (cảnh giới suy lại từ tổng). */
function normalizePlayer(data, now, fallbackName) {
  const d = data && typeof data === 'object' ? data : {};
  const dayKey = dayKeyVN(now);
  const weekKey = weekKeyVN(now);
  const { displayName: _legacyGoogleName, ...rest } = d; // mục 2: xóa tên Google cũ khỏi hồ sơ
  return {
    ...rest, // giữ field lạ (nickname, accountCreatedAt…) khi ghi lại hồ sơ
    nickname: typeof d.nickname === 'string' && d.nickname ? d.nickname : null,
    nicknameKey: typeof d.nicknameKey === 'string' && d.nicknameKey ? d.nicknameKey : null,
    nicknameChangedAt: typeof d.nicknameChangedAt === 'number' ? d.nicknameChangedAt : null,
    accountCreatedAt: typeof d.accountCreatedAt === 'number' ? d.accountCreatedAt : null,
    tuViTotal: numOr0(d.tuViTotal),
    tuViToday: d.dayKey === dayKey ? numOr0(d.tuViToday) : 0,
    dayKey,
    tuViWeek: d.weekKey === weekKey ? numOr0(d.tuViWeek) : 0,
    weekKey,
    wins: numOr0(d.wins),
    draws: numOr0(d.draws),
    losses: numOr0(d.losses),
    updatedAt: now,
  };
}

/**
 * Áp 1 kết quả trận vào hồ sơ: outcome 'win'|'draw'|'lose' của chính người
 * này. Chỉ win mới xét +10 tu vi; capped = true khi thắng nhưng hôm nay đã
 * nhận đủ (tuViToday + 10 > 500) — khi đó amount = 0, không cộng phần lẻ.
 * pairLimited (PvP, cặp quá 3 trận tính tu vi/ngày) do caller xét trước và
 * truyền vào: amount = 0 dù chưa chạm trần ngày. Trả { doc, amount, capped }.
 */
function applyPlayerResult(data, now, outcome, { fallbackName, pairLimited = false, blockedReason = null } = {}) {
  const doc = normalizePlayer(data, now, fallbackName);
  if (outcome === 'win') doc.wins += 1;
  else if (outcome === 'draw') doc.draws += 1;
  else doc.losses += 1;
  let amount = 0;
  let capped = false;
  if (outcome === 'win') {
    capped = doc.tuViToday + TU_VI_PER_WIN > TU_VI_DAILY_CAP;
    // blockedReason (mục 3: tài khoản <3 ngày / người thua đúng <5 câu) chặn
    // cộng tu vi thách đấu; vẫn ghi trận thắng, không tiêu suất cặp/ngày.
    if (!capped && !pairLimited && !blockedReason) amount = TU_VI_PER_WIN;
  }
  doc.tuViTotal += amount;
  doc.tuViToday += amount;
  doc.tuViWeek += amount;
  return { doc, amount, capped };
}

// ---------------------------------------------------------------------------
// Factory: tiêm dependency để test bằng fake Firestore / fetch giả / giờ giả.
// deps: { admin, onCall, HttpsError, onSchedule, functionsV1, db?, fetchImpl?, now? }
// ---------------------------------------------------------------------------
function createBattlePvp(deps) {
  const { HttpsError } = deps;
  const nowFn = deps.now || (() => Date.now());
  const fetchImpl = deps.fetchImpl || ((url) => fetch(url)); // Node 22 global fetch
  const getDb = deps.db ? () => deps.db : () => deps.admin.firestore();

  const col = (db, name) => db.collection(name);
  const pubRef = (db, id) => col(db, 'battle_challenges').doc(id);
  const privRef = (db, id) => col(db, 'battle_private').doc(id);
  const playerRef = (db, uid) => col(db, 'battle_players').doc(uid);
  const machineRef = (db, id) => col(db, 'battle_machine_sessions').doc(id);
  // Mục 1: config + bộ đếm lượt/ngày (client bị rules cấm đọc/ghi).
  const configRef = (db) => col(db, 'battle_config').doc('config');
  const globalDayRef = (db, dayKey) => col(db, 'battle_daily').doc(dayKey);
  function userDayRef(db, uid, dayKey) {
    const id = crypto.createHash('sha256').update(`${uid}\0${dayKey}`).digest('hex');
    return col(db, 'battle_user_days').doc(id);
  }
  // Mục 2: khóa duy nhất biệt danh (client bị rules cấm đọc/ghi).
  const nicknameRef = (db, key) => col(db, 'battle_nicknames').doc(key);
  /** Mốc tuổi tài khoản (mục 3): Firebase Auth metadata.creationTime qua
   *  Admin SDK — client không sửa được. Cache vào battle_players lúc vào
   *  game; thiếu thì lấy tại chỗ lúc chốt trận. Lấy không được -> null
   *  (chốt trận coi như chưa đủ tuổi, không cộng tu vi thách đấu). */
  async function fetchAccountCreatedAt(uid) {
    try {
      if (deps.getAccountCreatedAt) {
        const v = await deps.getAccountCreatedAt(uid);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      }
      if (deps.admin && deps.admin.auth) {
        const user = await deps.admin.auth().getUser(uid);
        const t = user && user.metadata && user.metadata.creationTime
          ? Date.parse(user.metadata.creationTime) : NaN;
        return Number.isFinite(t) ? t : null;
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[battle-pvp] getUser creationTime failed', uid, err && err.message);
    }
    return null;
  }
  function fieldDelete() {
    try {
      if (deps.admin && deps.admin.firestore && deps.admin.firestore.FieldValue) {
        return deps.admin.firestore.FieldValue.delete();
      }
    } catch (_) { /* test fake: không có sentinel */ }
    return undefined;
  }
  /** Doc đếm trận tính tu vi của 1 cặp trong 1 ngày; id là hash của
   *  (uid đã sắp xếp + dayKey) để không phụ thuộc ký tự trong uid. Doc chứa
   *  uids:[a,b] + dayKey + count để xóa dữ liệu user query array-contains. */
  function pairDayRef(db, uidA, uidB, dayKey) {
    const uids = [uidA, uidB].sort();
    const id = crypto.createHash('sha256').update(`${uids.join('\0')}\0${dayKey}`).digest('hex');
    return { ref: col(db, 'battle_pair_days').doc(id), uids };
  }

  // ---- auth / input helpers ----
  function requireAuth(request) {
    const auth = request && request.auth;
    if (!auth || !auth.uid) throw new HttpsError('unauthenticated', 'Cần đăng nhập để thách đấu.');
    const provider = auth.token && auth.token.firebase && auth.token.firebase.sign_in_provider;
    if (provider === 'anonymous') {
      throw new HttpsError('permission-denied', 'Tài khoản khách không thách đấu được. Hãy đăng nhập.');
    }
    return auth;
  }
  // Mục 2: KHÔNG còn lấy tên Google/email làm tên hiển thị ở bất cứ đâu.
  function requireNickname(player) {
    if (!player || !player.nickname) {
      throw new HttpsError('failed-precondition',
        'Hãy đặt biệt danh trước khi thách đấu. Biệt danh 3–16 ký tự, không trùng người khác.');
    }
    return player.nickname;
  }
  function validLevel(level) {
    const lv = typeof level === 'string' ? level.trim().toUpperCase() : '';
    if (!LEVELS.includes(lv)) throw new HttpsError('invalid-argument', 'Cấp không hợp lệ (N5–N1).');
    return lv;
  }
  function validMode(mode, { required = true } = {}) {
    if (mode == null || mode === '') {
      if (required) throw new HttpsError('invalid-argument', 'Chế độ không hợp lệ.');
      return null;
    }
    let m = String(mode).trim().toLowerCase();
    if (MODE_ALIASES[m]) m = MODE_ALIASES[m];
    if (!MODES.includes(m)) throw new HttpsError('invalid-argument', 'Chế độ không hợp lệ (vocab/kanji/grammar/particles).');
    return m;
  }
  function validChar(char) {
    const c = typeof char === 'string' ? char.trim().toLowerCase() : '';
    return CHARS.includes(c) ? c : 'swordsman';
  }
  function validId(id) {
    if (typeof id !== 'string' || !id.trim() || id.length > 128) {
      throw new HttpsError('invalid-argument', 'Mã kèo không hợp lệ.');
    }
    return id.trim();
  }

  // ---- dữ liệu câu hỏi: fetch + cache + parse bằng vm ----
  const dataCache = {}; // key -> { at, data }
  async function loadDataFile(key) {
    const cached = dataCache[key];
    if (cached && nowFn() - cached.at < DATA_CACHE_TTL_MS) return cached.data;
    try {
      const res = await fetchImpl(DATA_URLS[key]);
      if (!res || (res.ok === false)) throw new Error(`HTTP ${res && res.status}`);
      const code = await res.text();
      const sandbox = { window: {} };
      vm.createContext(sandbox);
      vm.runInContext(code, sandbox, { timeout: 5000 });
      const data = sandbox.window[DATA_GLOBALS[key]];
      if (!data || typeof data !== 'object') throw new Error('bad data shape');
      dataCache[key] = { at: nowFn(), data };
      return data;
    } catch (err) {
      if (cached) return cached.data; // dùng bản cũ khi mạng lỗi
      // eslint-disable-next-line no-console
      console.error('[battle-pvp] load data failed', key, err && err.message);
      throw new HttpsError('unavailable', 'Không tải được dữ liệu câu hỏi. Thử lại sau ít phút.');
    }
  }
  async function loadDataFor(level, mode) {
    if (mode === 'grammar') return { grammar: await loadDataFile('grammar') };
    if (mode === 'particles') return { particles: await loadDataFile('particles') };
    // vocab: chỉ tải file cần theo cấp (N5/N4 minna, N3/N2/N1 high).
    if (level === 'N5' || level === 'N4') return { vocabMinna: await loadDataFile('vocabMinna') };
    return { vocabHigh: await loadDataFile('vocabHigh') };
  }

  // ---- battle_players: tạo hồ sơ / cập nhật tên / bổ sung field thiếu.
  // KHÔNG reset tuViToday/tuViWeek ở đây (ghi ngoài transaction có thể đè
  // bộ đếm vừa cộng); việc reset theo ngày/tuần nằm trong applyPlayerResult
  // lúc chốt trận. Client không ghi trực tiếp được (rules cấm).
  async function ensurePlayer(db, uid) {
    const ref = playerRef(db, uid);
    const snap = await ref.get();
    const now = nowFn();
    if (!snap.exists) {
      const doc = normalizePlayer(null, now);
      doc.accountCreatedAt = await fetchAccountCreatedAt(uid);
      await ref.set(doc);
      return doc;
    }
    const data = snap.data() || {};
    // Dọn tên Google cũ + đóng dấu tuổi tài khoản (merge, không đụng bộ đếm).
    const patch = {};
    if ('displayName' in data) {
      const del = fieldDelete();
      if (del !== undefined) patch.displayName = del;
      delete data.displayName;
    }
    if (typeof data.accountCreatedAt !== 'number') {
      const created = await fetchAccountCreatedAt(uid);
      if (created != null) {
        patch.accountCreatedAt = created;
        data.accountCreatedAt = created;
      }
    }
    if (Object.keys(patch).length) {
      patch.updatedAt = now;
      await ref.set(patch, { merge: true });
    }
    return data;
  }

  /** Đọc config + lượt hôm nay của user (ngoài transaction, cho profile/UI). */
  async function readTurnState(db, uid, now) {
    const dayKey = dayKeyVN(now);
    const [cfgSnap, userSnap, globalSnap] = await Promise.all([
      configRef(db).get(),
      userDayRef(db, uid, dayKey).get(),
      globalDayRef(db, dayKey).get(),
    ]);
    const config = normalizeBattleConfig(cfgSnap.exists ? cfgSnap.data() : null);
    return {
      dayKey,
      config,
      turnsUsedToday: userSnap.exists ? numOr0((userSnap.data() || {}).count) : 0,
      challengesTodayGlobal: globalSnap.exists ? numOr0((globalSnap.data() || {}).count) : 0,
    };
  }

  function emptySide() {
    return { answers: [], current: 0, issuedAt: null, awaitingSince: null, totalMs: 0, right: 0 };
  }

  // ---- ghi 1 câu trả lời vào priv (mutate), xử lý outcome/máu nếu receiver ----
  function recordAnswer(priv, role, qIndex, ans, now) {
    const side = priv[role];
    side.answers[qIndex] = ans;
    side.current = qIndex + 1;
    side.issuedAt = null;
    side.awaitingSince = now;
    side.right = side.answers.filter((a) => a && a.correct).length;
    side.totalMs = side.answers.reduce((sum, a) => sum + ((a && a.ms) || 0), 0);
    let outcome = null;
    if (role === 'receiver') {
      outcome = compareAnswers(ans, priv.opener.answers[qIndex]);
      priv.outcomes[qIndex] = { qIndex, outcome };
      const hp = hpFromOutcomes(priv.outcomes);
      priv.hpOpener = hp.hpOpener;
      priv.hpReceiver = hp.hpReceiver;
    }
    // Snapshot để nộp lại trả đúng kết quả cũ (idempotent).
    ans.outcome = outcome;
    ans.hpOpener = priv.hpOpener;
    ans.hpReceiver = priv.hpReceiver;
    ans.right = side.right;
    ans.totalMs = side.totalMs;
    return outcome;
  }

  // ---- chốt trận (mutate priv+pub; caller ghi trong transaction) ----
  function finalizeOpener(priv, pub, now) {
    priv.status = 'open';
    pub.status = 'open';
    pub.openAt = now;
    pub.expiresAt = now + OPEN_TTL_MS;
    priv.expiresAt = pub.expiresAt;
  }
  function finalizeReceiver(priv, pub, now) {
    const winnerUid = decideWinner(priv);
    priv.status = 'done';
    pub.status = 'done';
    pub.winnerUid = winnerUid;
    pub.hpOpener = priv.hpOpener;
    pub.hpReceiver = priv.hpReceiver;
    pub.finishedAt = now;
    return winnerUid;
  }
  /** Sau khi ghi câu thứ 20: opener -> open; receiver -> done. Trả finished (done). */
  function maybeFinalize(priv, pub, role, now) {
    if (priv[role].current < QUESTION_COUNT) return false;
    if (role === 'opener' && priv.status === 'draft') finalizeOpener(priv, pub, now);
    if (role === 'receiver' && priv.status === 'claimed') {
      finalizeReceiver(priv, pub, now);
      return true;
    }
    return priv.status === 'done';
  }
  function syncPublic(pub, priv, now) {
    pub.hpOpener = priv.hpOpener;
    pub.hpReceiver = priv.hpReceiver;
    pub.updatedAt = now;
  }

  function roleOf(pub, priv, uid) {
    if (pub.openerUid === uid || priv.openerUid === uid) return 'opener';
    if ((pub.claimedByUid && pub.claimedByUid === uid) || (priv.receiverUid && priv.receiverUid === uid)) return 'receiver';
    return null;
  }

  async function readPairTx(tx, db, id) {
    const pSnap = await tx.get(pubRef(db, id));
    const vSnap = await tx.get(privRef(db, id));
    if (!pSnap.exists || !vSnap.exists) throw new HttpsError('not-found', 'Không tìm thấy kèo này.');
    return { pub: pSnap.data(), priv: vSnap.data() };
  }

  /** Cảnh giới snapshot để hiển thị: có số tu vi snapshot thì tính lại theo
   *  bảng mới; kèo cũ chỉ có chuỗi snapshot (bảng cũ) thì giữ nguyên chuỗi. */
  function snapshotRealm(tuViSnapshot, realmSnapshot) {
    return typeof tuViSnapshot === 'number' && Number.isFinite(tuViSnapshot)
      ? realmForTuVi(tuViSnapshot)
      : (realmSnapshot || null);
  }

  /**
   * Cộng tu vi + wins/draws/losses khi trận PvP vừa chốt (pub.status='done').
   * Gọi trong CÙNG transaction chốt trận, TRƯỚC mọi tx.set của caller: hàm
   * này tx.get hồ sơ 2 bên + doc cặp/ngày rồi mới tx.set (Firestore bắt mọi
   * read trước mọi write). Chỉ người thắng +10, kẹp trần 500/ngày, cặp tối
   * đa 3 trận tính tu vi/ngày (chỉ đếm trận thật sự được cộng). Cờ
   * priv.tuViAwarded chống cộng hai lần khi chốt lại/nộp lại/sweep trùng.
   * Lưu pub.tuViAward = { winnerUid, amount, capped, pairLimited, dayKey,
   * winnerTuViTotal, winnerRealm } (hòa: winnerUid/winnerTuViTotal/
   * winnerRealm = null, amount 0). Trả tuViAward (hoặc bản đã lưu nếu đã
   * cộng trước đó, null nếu trận chưa chốt).
   */
  async function awardPvpIfFinished(tx, db, pub, priv, now) {
    if (pub.status !== 'done') return null;
    if (priv.tuViAwarded) return pub.tuViAward || priv.tuViAward || null;
    const openerUid = pub.openerUid || priv.openerUid || null;
    const receiverUid = pub.claimedByUid || priv.receiverUid || null;
    const winnerUid = pub.winnerUid || null;
    const dayKey = dayKeyVN(now);

    // --- mọi read trước mọi write ---
    const openerSnap = openerUid ? await tx.get(playerRef(db, openerUid)) : null;
    const receiverSnap = receiverUid ? await tx.get(playerRef(db, receiverUid)) : null;
    let pair = null;
    let pairCount = 0;
    if (winnerUid && openerUid && receiverUid) {
      pair = pairDayRef(db, openerUid, receiverUid, dayKey);
      const pairSnap = await tx.get(pair.ref);
      pairCount = pairSnap.exists ? numOr0((pairSnap.data() || {}).count) : 0;
    }
    const pairLimited = !!pair && pairCount >= PAIR_DAILY_LIMIT;

    // Mục 3 chống cày (chỉ thách đấu, server kiểm lúc chốt):
    //  - người thua đúng < 5 câu -> người thắng không được tu vi;
    //  - tài khoản người thắng < 3 ngày tuổi (Firebase Auth creationTime,
    //    cache trong hồ sơ; thiếu thì lấy tại chỗ) -> không được tu vi.
    // Trận vẫn ghi thắng/thua; suất cặp 3 trận/ngày không bị tiêu.
    let blockedReason = null;
    let loserRight = null;
    let winnerAccountAgeDays = null;
    if (winnerUid) {
      const loserSide = winnerUid === openerUid ? priv.receiver : priv.opener;
      loserRight = loserSide ? numOr0(loserSide.right) : 0;
      const winnerSnap = winnerUid === openerUid ? openerSnap : receiverSnap;
      let createdAt = winnerSnap && winnerSnap.exists
        ? (winnerSnap.data() || {}).accountCreatedAt : null;
      if (typeof createdAt !== 'number') createdAt = await fetchAccountCreatedAt(winnerUid);
      if (typeof createdAt === 'number') {
        winnerAccountAgeDays = Math.floor((now - createdAt) / 86400000);
      }
      if (loserRight < LOSER_MIN_CORRECT) blockedReason = 'loserTooFewCorrect';
      else if (typeof createdAt !== 'number' || now - createdAt < ACCOUNT_MIN_AGE_MS) {
        blockedReason = 'accountTooYoung';
      }
    }

    const outcomeOf = (uid) => (!winnerUid ? 'draw' : uid === winnerUid ? 'win' : 'lose');
    let winnerResult = null;
    const sides = [
      { uid: openerUid, snap: openerSnap },
      { uid: receiverUid, snap: receiverSnap },
    ];
    for (const side of sides) {
      if (!side.uid) continue;
      const isWinner = side.uid === winnerUid;
      const result = applyPlayerResult(
        side.snap && side.snap.exists ? side.snap.data() : null,
        now,
        outcomeOf(side.uid),
        {
          pairLimited: isWinner && pairLimited,
          blockedReason: isWinner ? blockedReason : null,
        }
      );
      // Đóng dấu tuổi tài khoản nếu vừa lấy được lúc chốt (hồ sơ cũ).
      tx.set(playerRef(db, side.uid), result.doc);
      if (isWinner) winnerResult = result;
    }

    const amount = winnerResult ? winnerResult.amount : 0;
    if (pair && amount > 0) {
      tx.set(pair.ref, {
        uids: pair.uids,
        dayKey,
        count: pairCount + 1,
        updatedAt: now,
      });
    }
    const award = {
      winnerUid,
      amount,
      capped: winnerResult ? winnerResult.capped : false,
      pairLimited: winnerUid ? pairLimited : false,
      blockedReason: winnerUid ? blockedReason : null,
      loserRight,
      loserMinCorrect: LOSER_MIN_CORRECT,
      winnerAccountAgeDays,
      dayKey,
      winnerTuViTotal: winnerResult ? winnerResult.doc.tuViTotal : null,
      winnerRealm: winnerResult ? realmForTuVi(winnerResult.doc.tuViTotal) : null,
    };
    priv.tuViAwarded = true;
    priv.tuViAward = award;
    pub.tuViAward = award;
    return award;
  }

  // =========================================================================
  // battleCreateChallenge({level, mode, char}) -> {id}
  // =========================================================================
  async function createChallenge(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const level = validLevel(data.level);
    const mode = validMode(data.mode);
    const char = validChar(data.char);
    const db = getDb();
    const player = await ensurePlayer(db, auth.uid);
    const name = requireNickname(player); // mục 2: chưa có biệt danh thì không mở kèo

    // Mục 1 kiểm nhanh trước khi sinh câu (kiểm authoritative trong tx dưới):
    // lượt cá nhân/ngày + công tắc tổng kèo/ngày, config đọc tươi mỗi lần.
    {
      const st = await readTurnState(db, auth.uid, nowFn());
      if (st.turnsUsedToday >= st.config.dailyTurnLimitPerUser) {
        throw new HttpsError('resource-exhausted',
          `Bạn đã dùng hết ${st.config.dailyTurnLimitPerUser} lượt thách đấu hôm nay (mở + nhận kèo tính chung, giờ Việt Nam). Mai quay lại nhé!`);
      }
      if (st.challengesTodayGlobal >= st.config.dailyChallengeLimitGlobal) {
        throw new HttpsError('resource-exhausted',
          'Hôm nay hệ thống đã đủ số kèo thách đấu. Mai quay lại nhé!');
      }
    }

    // Chống spam: tối đa MAX_ACTIVE_PER_OPENER kèo đang sống của 1 người mở.
    const mine = await col(db, 'battle_challenges').where('openerUid', '==', auth.uid).limit(100).get();
    const active = mine.docs.filter((d) => ['draft', 'open', 'claimed'].includes((d.data() || {}).status)).length;
    if (active >= MAX_ACTIVE_PER_OPENER) {
      throw new HttpsError('resource-exhausted', 'Bạn đang có quá nhiều kèo chưa xong. Hoàn thành hoặc chờ kèo hết hạn rồi tạo tiếp.');
    }

    const bank = await loadDataFor(level, mode);
    const seed = crypto.randomBytes(16).toString('hex');
    let questions;
    try {
      questions = generateQuestions({ level, mode, seed, data: bank });
    } catch (err) {
      if (err && err.message === 'INSUFFICIENT_QUESTIONS') {
        throw new HttpsError('failed-precondition', 'Ngân hàng câu hỏi cấp này chưa đủ 20 câu.');
      }
      throw err;
    }

    const now = nowFn();
    const id = col(db, 'battle_challenges').doc().id;
    const pub = {
      status: 'draft',
      level,
      mode,
      openerUid: auth.uid,
      openerName: name,
      openerTuVi: numOr0(player.tuViTotal),
      openerRealm: realmForTuVi(player.tuViTotal),
      openerChar: char,
      createdAt: now,
      openAt: null,
      expiresAt: now + OPEN_TTL_MS, // draft bỏ dở cũng hết hạn sau 48h
      claimedByUid: null,
      claimedAt: null,
      receiverName: null,
      receiverTuVi: null,
      receiverRealm: null,
      receiverChar: null,
      winnerUid: null,
      tuViAward: null,
      hpOpener: START_HP,
      hpReceiver: START_HP,
      finishedAt: null,
      updatedAt: now,
    };
    const priv = {
      seed,
      questions,
      opener: emptySide(),
      receiver: emptySide(),
      hpOpener: START_HP,
      hpReceiver: START_HP,
      outcomes: [],
      status: 'draft',
      claimedAt: null,
      expiresAt: pub.expiresAt,
      level,
      mode,
      openerUid: auth.uid,
      receiverUid: null,
      tuViAwarded: false,
      tuViAward: null,
      openerTurnDayKey: null, // mục 1: ngày đã trừ lượt (để hoàn khi hệ thống hủy)
      receiverTurnDayKey: null,
      openerTurnRefunded: false,
      receiverTurnRefunded: false,
      globalTurnRefunded: false,
    };
    let turnInfo = null;
    await db.runTransaction(async (tx) => {
      // Mục 1: trừ lượt nguyên tử cùng lúc tạo kèo — đọc config + 2 bộ đếm
      // + hồ sơ trong tx (mọi read trước mọi write). Hai request đồng thời
      // giành lượt cuối: Firestore tx retry, chỉ một qua được.
      const dayKey = dayKeyVN(now);
      const cfgSnap = await tx.get(configRef(db));
      const config = normalizeBattleConfig(cfgSnap.exists ? cfgSnap.data() : null);
      const userDaySnap = await tx.get(userDayRef(db, auth.uid, dayKey));
      const globalSnap = await tx.get(globalDayRef(db, dayKey));
      const pSnap = await tx.get(playerRef(db, auth.uid));
      const pData = pSnap.exists ? (pSnap.data() || {}) : {};
      requireNickname(pData);
      const userCount = userDaySnap.exists ? numOr0((userDaySnap.data() || {}).count) : 0;
      const globalCount = globalSnap.exists ? numOr0((globalSnap.data() || {}).count) : 0;
      if (userCount >= config.dailyTurnLimitPerUser) {
        throw new HttpsError('resource-exhausted',
          `Bạn đã dùng hết ${config.dailyTurnLimitPerUser} lượt thách đấu hôm nay (mở + nhận kèo tính chung, giờ Việt Nam). Mai quay lại nhé!`);
      }
      if (globalCount >= config.dailyChallengeLimitGlobal) {
        throw new HttpsError('resource-exhausted',
          'Hôm nay hệ thống đã đủ số kèo thách đấu. Mai quay lại nhé!');
      }
      const total = numOr0(pData.tuViTotal);
      pub.openerName = pData.nickname; // snapshot biệt danh, không bao giờ tên Google
      pub.openerTuVi = total;
      pub.openerRealm = realmForTuVi(total);
      priv.openerTurnDayKey = dayKey;
      tx.set(userDayRef(db, auth.uid, dayKey),
        { uid: auth.uid, dayKey, count: userCount + 1, updatedAt: now });
      tx.set(globalDayRef(db, dayKey),
        { dayKey, count: globalCount + 1, updatedAt: now });
      turnInfo = {
        dayKey,
        turnsUsedToday: userCount + 1,
        dailyTurnLimitPerUser: config.dailyTurnLimitPerUser,
        challengesTodayGlobal: globalCount + 1,
        dailyChallengeLimitGlobal: config.dailyChallengeLimitGlobal,
      };
      tx.set(pubRef(db, id), pub);
      tx.set(privRef(db, id), priv);
    });
    return { id, ...turnInfo };
  }

  // =========================================================================
  // battleNextQuestion({id}) -> câu kế tiếp / timeoutResult / done
  // =========================================================================
  async function nextQuestion(request) {
    const auth = requireAuth(request);
    const id = validId((request.data || {}).id);
    const db = getDb();
    return db.runTransaction(async (tx) => {
      const { pub, priv } = await readPairTx(tx, db, id);
      const role = roleOf(pub, priv, auth.uid);
      if (!role) throw new HttpsError('permission-denied', 'Bạn không tham gia kèo này.');
      const now = nowFn();
      const side = priv[role];
      const base = {
        role,
        status: pub.status,
        hpOpener: priv.hpOpener,
        hpReceiver: priv.hpReceiver,
        winnerUid: pub.winnerUid || null,
        tuViAward: pub.tuViAward || null,
      };
      if (pub.status === 'done' || pub.status === 'expired' || side.current >= QUESTION_COUNT) {
        return { ...base, done: true, qIndex: side.current, finished: pub.status === 'done' };
      }
      // Xin câu kế quá 15s từ mốc nộp câu trước -> câu kế tự hết giờ.
      if (side.issuedAt == null && side.awaitingSince != null && now - side.awaitingSince > AWAITING_TIMEOUT_MS) {
        const qIndex = side.current;
        const ans = { choice: null, correct: false, ms: QUESTION_MS, timeout: true };
        const outcome = recordAnswer(priv, role, qIndex, ans, now);
        const finished = maybeFinalize(priv, pub, role, now);
        // Câu 20 hết giờ chốt trận tại đây: cộng tu vi cùng transaction,
        // đọc hồ sơ/cặp trước mọi tx.set bên dưới.
        const tuViAward = finished ? await awardPvpIfFinished(tx, db, pub, priv, now) : null;
        syncPublic(pub, priv, now);
        tx.set(privRef(db, id), priv);
        tx.set(pubRef(db, id), pub);
        const donePlaying = side.current >= QUESTION_COUNT;
        return {
          ...base,
          status: pub.status,
          hpOpener: priv.hpOpener,
          hpReceiver: priv.hpReceiver,
          winnerUid: pub.winnerUid || null,
          tuViAward: tuViAward || pub.tuViAward || null,
          done: donePlaying,
          finished,
          qIndex,
          needNext: !donePlaying,
          timeoutResult: {
            qIndex,
            correct: false,
            outcome,
            hpOpener: priv.hpOpener,
            hpReceiver: priv.hpReceiver,
            finished,
            tuViAward: tuViAward || pub.tuViAward || null,
          },
        };
      }
      // Phát câu mới hoặc trả lại đúng câu đã phát (không reset issuedAt).
      if (side.issuedAt == null) {
        side.issuedAt = now;
        side.awaitingSince = null;
        tx.set(privRef(db, id), priv);
      }
      const qIndex = side.current;
      return {
        ...base,
        done: false,
        finished: false,
        qIndex,
        question: sanitizeQuestion(priv.questions[qIndex]),
        issuedAt: side.issuedAt,
        serverNow: now,
        questionMs: QUESTION_MS,
      };
    });
  }

  // =========================================================================
  // battleSubmitAnswer({id, qIndex, choice, claimedMs})
  // =========================================================================
  async function submitAnswer(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const id = validId(data.id);
    const qIndex = data.qIndex;
    if (!Number.isInteger(qIndex) || qIndex < 0 || qIndex >= QUESTION_COUNT) {
      throw new HttpsError('invalid-argument', 'Số thứ tự câu không hợp lệ.');
    }
    let choice = data.choice;
    if (choice === -1) choice = null;
    if (choice !== null && (!Number.isInteger(choice) || choice < 0 || choice > 3)) {
      throw new HttpsError('invalid-argument', 'Lựa chọn không hợp lệ.');
    }
    const db = getDb();
    return db.runTransaction(async (tx) => {
      const { pub, priv } = await readPairTx(tx, db, id);
      const role = roleOf(pub, priv, auth.uid);
      if (!role) throw new HttpsError('permission-denied', 'Bạn không tham gia kèo này.');
      const side = priv[role];
      const question = priv.questions[qIndex];

      // Idempotent: câu đã chấm -> trả kết quả cũ, không chấm lại.
      const prev = side.answers[qIndex];
      if (prev) {
        return {
          correct: !!prev.correct,
          correctIndex: question.correctIndex,
          outcome: prev.outcome != null ? prev.outcome : null,
          hpOpener: prev.hpOpener != null ? prev.hpOpener : priv.hpOpener,
          hpReceiver: prev.hpReceiver != null ? prev.hpReceiver : priv.hpReceiver,
          finished: pub.status === 'done',
          winnerUid: pub.winnerUid || null,
          tuViAward: pub.tuViAward || null,
          right: prev.right != null ? prev.right : side.right,
          totalMs: prev.totalMs != null ? prev.totalMs : side.totalMs,
          qIndex,
          timeout: !!prev.timeout,
          ms: prev.ms,
          status: pub.status,
          done: side.current >= QUESTION_COUNT,
          word: question.word || null,
          reading: question.reading || null,
          meaning: question.meaning || null,
          explain: question.explain || null,
        };
      }
      if (pub.status === 'done' || pub.status === 'expired') {
        throw new HttpsError('failed-precondition', 'Kèo đã kết thúc.');
      }
      if (qIndex !== side.current) {
        throw new HttpsError('failed-precondition', 'Chưa tới câu này. Hãy xin câu hiện tại trước.');
      }
      if (side.issuedAt == null) {
        throw new HttpsError('failed-precondition', 'Câu chưa được phát. Hãy xin câu trước khi nộp.');
      }
      const now = nowFn();
      const serverElapsed = now - side.issuedAt;
      const late = serverElapsed > QUESTION_MS + QUESTION_TOLERANCE_MS;
      const timeout = late || choice === null;
      const correct = !timeout && choice === question.correctIndex;
      const ms = timeout ? QUESTION_MS : clampMs(data.claimedMs, serverElapsed);
      const ans = { choice, correct, ms, timeout };
      const outcome = recordAnswer(priv, role, qIndex, ans, now);
      const finished = maybeFinalize(priv, pub, role, now);
      // Câu 20 của người nhận chốt trận: cộng tu vi cùng transaction, đọc
      // hồ sơ/cặp trước mọi tx.set bên dưới.
      const tuViAward = finished ? await awardPvpIfFinished(tx, db, pub, priv, now) : null;
      syncPublic(pub, priv, now);
      tx.set(privRef(db, id), priv);
      tx.set(pubRef(db, id), pub);
      return {
        correct,
        correctIndex: question.correctIndex,
        outcome,
        hpOpener: priv.hpOpener,
        hpReceiver: priv.hpReceiver,
        finished,
        winnerUid: pub.winnerUid || null,
        tuViAward: tuViAward || pub.tuViAward || null,
        right: side.right,
        totalMs: side.totalMs,
        qIndex,
        timeout,
        ms,
        status: pub.status,
        done: side.current >= QUESTION_COUNT,
        word: question.word || null,
        reading: question.reading || null,
        meaning: question.meaning || null,
        explain: question.explain || null,
      };
    });
  }

  /** Mục 2: tên công khai luôn là biệt danh HIỆN TẠI tra từ hồ sơ; snapshot
   *  cũ chứa tên Google không bao giờ được trả xuống. Chưa đặt biệt danh ->
   *  'Người chơi'; tài khoản đã xóa (uid null) -> 'Đã xóa'. */
  async function resolvePublicNames(db, pubs) {
    const uids = new Set();
    for (const pub of pubs) {
      if (pub.openerUid) uids.add(pub.openerUid);
      if (pub.claimedByUid) uids.add(pub.claimedByUid);
    }
    const names = {};
    await Promise.all([...uids].map(async (uid) => {
      const snap = await playerRef(db, uid).get();
      names[uid] = snap.exists ? publicNameOf(snap.data()) : 'Người chơi';
    }));
    const nameFor = (uid) => (uid ? (names[uid] || 'Người chơi') : 'Đã xóa');
    return { opener: (pub) => nameFor(pub.openerUid),
             receiver: (pub) => (pub.claimedByUid || pub.receiverName ? nameFor(pub.claimedByUid) : null) };
  }

  // =========================================================================
  // battleListChallenges({level?, mode?}) -> {items:[public + id + msLeft]}
  // =========================================================================
  async function listChallenges(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const level = data.level ? validLevel(data.level) : null;
    const mode = validMode(data.mode, { required: false });
    const db = getDb();
    const now = nowFn();
    // Không dùng composite index đợt 1: lấy tối đa 200 kèo open rồi lọc/sắp
    // trong bộ nhớ. Quy mô lớn hơn cần index (status, expiresAt).
    const snap = await col(db, 'battle_challenges').where('status', '==', 'open').limit(200).get();
    const items = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() || {}) }))
      .filter((it) => it.expiresAt > now)
      .filter((it) => !level || it.level === level)
      .filter((it) => !mode || it.mode === mode)
      .sort((a, b) => a.expiresAt - b.expiresAt)
      .slice(0, 20);
    const names = await resolvePublicNames(db, items);
    const out = items.map((it) => ({
        ...it,
        openerName: names.opener(it),
        receiverName: names.receiver(it),
        openerTuVi: typeof it.openerTuVi === 'number' ? it.openerTuVi : null,
        openerRealm: snapshotRealm(it.openerTuVi, it.openerRealm),
        receiverTuVi: typeof it.receiverTuVi === 'number' ? it.receiverTuVi : null,
        receiverRealm: snapshotRealm(it.receiverTuVi, it.receiverRealm),
        msLeft: it.expiresAt - now,
        isMine: it.openerUid === auth.uid,
      }));
    // V24: kèo của chính người gọi đang làm dở (draft = chưa xong 20 câu
    // nên chưa lên bảng; claimed = đang nhận dở) để giao diện hiện rõ +
    // nút chơi tiếp, thay vì bảng trống không giải thích.
    const [mineOpen, mineClaimed] = await Promise.all([
      col(db, 'battle_challenges').where('openerUid', '==', auth.uid).limit(100).get(),
      col(db, 'battle_challenges').where('claimedByUid', '==', auth.uid).limit(100).get(),
    ]);
    const myDocs = [...mineOpen.docs, ...mineClaimed.docs]
      .map((d) => ({ id: d.id, ...(d.data() || {}) }))
      .filter((it) => ['draft', 'open', 'claimed'].includes(it.status) && it.expiresAt > now)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 5);
    const myNames = await resolvePublicNames(db, myDocs);
    const myActive = myDocs.map((it) => ({
      id: it.id,
      status: it.status,
      level: it.level,
      mode: it.mode,
      openerName: myNames.opener(it),
      openerRealm: snapshotRealm(it.openerTuVi, it.openerRealm),
      openerChar: it.openerChar,
      msLeft: it.expiresAt - now,
      isMine: it.openerUid === auth.uid,
    }));
    const turn = await readTurnState(db, auth.uid, now);
    return { items: out, myActive, ...turn };
  }

  // =========================================================================
  // battleClaimChallenge({id, char}) — giành kèo nguyên tử trong transaction.
  // =========================================================================
  async function claimChallenge(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const id = validId(data.id);
    const char = validChar(data.char);
    const db = getDb();
    const player = await ensurePlayer(db, auth.uid);
    requireNickname(player); // mục 2
    let realm = realmForTuVi(player.tuViTotal);
    return db.runTransaction(async (tx) => {
      const { pub, priv } = await readPairTx(tx, db, id);
      const now = nowFn();
      if (pub.openerUid === auth.uid) {
        throw new HttpsError('failed-precondition', 'Không thể nhận kèo của chính mình.');
      }
      if (pub.status !== 'open') {
        throw new HttpsError('failed-precondition', 'Kèo đã có người nhận');
      }
      if (pub.expiresAt <= now) {
        throw new HttpsError('failed-precondition', 'Kèo đã hết hạn.');
      }
      // Mục 1: nhận kèo cũng trừ 1 lượt của người nhận (mở+nhận tính
      // chung). Công tắc tổng 60 đếm kèo MỚI lúc mở nên nhận kèo có sẵn
      // không trừ thêm suất toàn hệ thống. Mọi read trước mọi write.
      const dayKey = dayKeyVN(now);
      const cfgSnap = await tx.get(configRef(db));
      const config = normalizeBattleConfig(cfgSnap.exists ? cfgSnap.data() : null);
      const userDaySnap = await tx.get(userDayRef(db, auth.uid, dayKey));
      const userCount = userDaySnap.exists ? numOr0((userDaySnap.data() || {}).count) : 0;
      if (userCount >= config.dailyTurnLimitPerUser) {
        throw new HttpsError('resource-exhausted',
          `Bạn đã dùng hết ${config.dailyTurnLimitPerUser} lượt thách đấu hôm nay (mở + nhận kèo tính chung, giờ Việt Nam). Mai quay lại nhé!`);
      }
      const pSnap = await tx.get(playerRef(db, auth.uid));
      const pData = pSnap.exists ? (pSnap.data() || {}) : {};
      const name = requireNickname(pData);
      const openerSnap = pub.openerUid ? await tx.get(playerRef(db, pub.openerUid)) : null;
      const openerName = openerSnap && openerSnap.exists
        ? publicNameOf(openerSnap.data()) : 'Người chơi';
      const receiverTotal = numOr0(pData.tuViTotal);
      realm = realmForTuVi(receiverTotal);
      pub.openerName = openerName; // làm sạch snapshot cũ (tên Google) khi ghi lại
      priv.receiverTurnDayKey = dayKey;
      tx.set(userDayRef(db, auth.uid, dayKey),
        { uid: auth.uid, dayKey, count: userCount + 1, updatedAt: now });
      pub.status = 'claimed';
      pub.claimedByUid = auth.uid;
      pub.claimedAt = now;
      pub.receiverName = name;
      pub.receiverTuVi = receiverTotal;
      pub.receiverRealm = realm;
      pub.receiverChar = char;
      pub.updatedAt = now;
      priv.status = 'claimed';
      priv.receiverUid = auth.uid;
      priv.claimedAt = now;
      priv.receiver = emptySide();
      // Nhận sát hết hạn vẫn đủ 15 phút: finalize theo claimedAt + 15p,
      // không theo expiresAt (sweep dùng claimedAt).
      tx.set(pubRef(db, id), pub);
      tx.set(privRef(db, id), priv);
      return {
        id,
        level: pub.level,
        mode: pub.mode,
        openerName,
        openerTuVi: typeof pub.openerTuVi === 'number' ? pub.openerTuVi : null,
        openerRealm: snapshotRealm(pub.openerTuVi, pub.openerRealm),
        openerChar: pub.openerChar,
        receiverName: name,
        turnsUsedToday: userCount + 1,
        dailyTurnLimitPerUser: config.dailyTurnLimitPerUser,
        receiverTuVi: pub.receiverTuVi,
        receiverRealm: realm,
        receiverChar: char,
        claimedAt: now,
        claimDeadline: now + CLAIM_TTL_MS,
      };
    });
  }

  // =========================================================================
  // battleGetChallenge({id}) — khôi phục phiên / xem công khai.
  // =========================================================================
  async function getChallenge(request) {
    const auth = requireAuth(request);
    const id = validId((request.data || {}).id);
    const db = getDb();
    const pSnap = await pubRef(db, id).get();
    if (!pSnap.exists) throw new HttpsError('not-found', 'Không tìm thấy kèo này.');
    const pub = pSnap.data() || {};
    const now = nowFn();
    const isOpener = pub.openerUid === auth.uid;
    const isReceiver = pub.claimedByUid && pub.claimedByUid === auth.uid;
    const names = await resolvePublicNames(db, [pub]); // mục 2: không lộ snapshot tên Google cũ
    if (!isOpener && !isReceiver) {
      if (pub.status !== 'open') {
        throw new HttpsError('permission-denied', 'Kèo này không còn trên bảng thách đấu.');
      }
      return {
        id,
        role: null,
        ...pub,
        openerName: names.opener(pub),
        receiverName: names.receiver(pub),
        openerTuVi: typeof pub.openerTuVi === 'number' ? pub.openerTuVi : null,
        openerRealm: snapshotRealm(pub.openerTuVi, pub.openerRealm),
        receiverTuVi: typeof pub.receiverTuVi === 'number' ? pub.receiverTuVi : null,
        receiverRealm: snapshotRealm(pub.receiverTuVi, pub.receiverRealm),
        msLeft: Math.max(0, pub.expiresAt - now),
        isMine: false,
      };
    }
    const vSnap = await privRef(db, id).get();
    const priv = vSnap.exists ? vSnap.data() : null;
    const role = isOpener ? 'opener' : 'receiver';
    const side = priv ? priv[role] : emptySide();
    const out = {
      id,
      role,
      status: pub.status,
      level: pub.level,
      mode: pub.mode,
      current: side.current,
      qIndex: side.current,
      right: side.right,
      totalMs: side.totalMs,
      hpOpener: pub.hpOpener,
      hpReceiver: pub.hpReceiver,
      openerName: names.opener(pub),
      openerTuVi: typeof pub.openerTuVi === 'number' ? pub.openerTuVi : null,
      openerRealm: snapshotRealm(pub.openerTuVi, pub.openerRealm),
      openerChar: pub.openerChar,
      receiverName: names.receiver(pub),
      receiverTuVi: typeof pub.receiverTuVi === 'number' ? pub.receiverTuVi : null,
      receiverRealm: snapshotRealm(pub.receiverTuVi, pub.receiverRealm),
      receiverChar: pub.receiverChar,
      createdAt: pub.createdAt,
      openAt: pub.openAt,
      expiresAt: pub.expiresAt,
      claimedAt: pub.claimedAt,
      finishedAt: pub.finishedAt,
      winnerUid: pub.winnerUid || null,
      tuViAward: pub.tuViAward || null,
      finished: pub.status === 'done',
      isMine: isOpener,
      msLeft: Math.max(0, (pub.expiresAt || now) - now),
    };
    if (pub.status === 'done' && priv) {
      // Trận đã chốt: được xem tổng kết hai bên (không lộ từng câu đối thủ).
      out.result = {
        winnerUid: pub.winnerUid || null,
        draw: !pub.winnerUid,
        hpOpener: priv.hpOpener,
        hpReceiver: priv.hpReceiver,
        openerRight: priv.opener.right,
        receiverRight: priv.receiver.right,
        openerTotalMs: priv.opener.totalMs,
        receiverTotalMs: priv.receiver.totalMs,
        tuViAward: pub.tuViAward || null,
      };
    }
    return out;
  }

  // =========================================================================
  // battleSweepChallenges — mỗi 1 phút.
  // claimed quá claimedAt+15p: câu receiver còn lại tính sai/hết giờ, chốt trận.
  // draft/open quá expiresAt (draft = createdAt+48h): expired.
  // =========================================================================
  async function sweep() {
    const db = getDb();
    const now = nowFn();
    let finalized = 0;
    let expired = 0;

    const claimedSnap = await col(db, 'battle_challenges').where('status', '==', 'claimed').limit(100).get();
    for (const doc of claimedSnap.docs) {
      const pub0 = doc.data() || {};
      if (!pub0.claimedAt || pub0.claimedAt + CLAIM_TTL_MS > now) continue;
      const did = await db.runTransaction(async (tx) => {
        const { pub, priv } = await readPairTx(tx, db, doc.id);
        if (pub.status !== 'claimed' || !pub.claimedAt || pub.claimedAt + CLAIM_TTL_MS > now) return false;
        while (priv.receiver.current < QUESTION_COUNT) {
          const qIndex = priv.receiver.current;
          recordAnswer(priv, 'receiver', qIndex, { choice: null, correct: false, ms: QUESTION_MS, timeout: true }, now);
        }
        finalizeReceiver(priv, pub, now);
        // Người thắng (thường là người mở) +10 trong cùng transaction sweep;
        // cờ tuViAwarded + kiểm tra status ở đầu tx chống chốt/cộng hai lần.
        await awardPvpIfFinished(tx, db, pub, priv, now);
        syncPublic(pub, priv, now);
        tx.set(privRef(db, doc.id), priv);
        tx.set(pubRef(db, doc.id), pub);
        return true;
      });
      if (did) finalized++;
    }

    for (const status of ['draft', 'open']) {
      const snap = await col(db, 'battle_challenges').where('status', '==', status).limit(100).get();
      for (const doc of snap.docs) {
        const pub0 = doc.data() || {};
        const deadline = pub0.expiresAt || (pub0.createdAt ? pub0.createdAt + OPEN_TTL_MS : null);
        if (!deadline || deadline > now) continue;
        const did = await db.runTransaction(async (tx) => {
          const { pub, priv } = await readPairTx(tx, db, doc.id);
          if (pub.status !== status) return false;
          const dl = pub.expiresAt || (pub.createdAt ? pub.createdAt + OPEN_TTL_MS : null);
          if (!dl || dl > now) return false;
          pub.status = 'expired';
          priv.status = 'expired';
          pub.updatedAt = now;
          tx.set(pubRef(db, doc.id), pub);
          tx.set(privRef(db, doc.id), priv);
          return true;
        });
        if (did) expired++;
      }
    }
    return { finalized, expired };
  }

  // =========================================================================
  // ĐẤU MÁY chấm lại phía server (đợt 2).
  // Client chơi + hiện đúng/sai ngay trên máy như hiện tại (câu gửi kèm
  // correctIndex — xem machineQuestionForClient), xong trận nộp chuỗi
  // answers để server replay toàn bộ rồi mới cộng tu vi. Tu vi client tự
  // khai (nếu có) bị bỏ qua hoàn toàn.
  // Giới hạn còn lại: bot trả lời đúng thật với nhịp giả hợp lý vẫn qua được
  // replay; trần 500/ngày giới hạn thiệt hại. Chặt hơn cần App Check/phân
  // tích hành vi, để giai đoạn sau.
  // =========================================================================

  async function generateMachineQuestions(level, mode) {
    const bank = await loadDataFor(level, mode);
    const seed = crypto.randomBytes(16).toString('hex');
    try {
      return generateQuestions({ level, mode, seed, data: bank, count: MACHINE_QUESTION_BATCH });
    } catch (err) {
      if (err && err.message === 'INSUFFICIENT_QUESTIONS') {
        throw new HttpsError('failed-precondition', 'Ngân hàng câu hỏi cấp này chưa đủ câu cho đấu máy.');
      }
      throw err;
    }
  }

  function checkMachineSession(session, uid, now) {
    if (!session) throw new HttpsError('not-found', 'Không tìm thấy phiên đấu máy này.');
    if (session.uid !== uid) {
      throw new HttpsError('permission-denied', 'Phiên đấu máy này không phải của bạn.');
    }
    if (session.status !== 'open') {
      throw new HttpsError('failed-precondition', 'Phiên đấu máy đã kết thúc.');
    }
    if (!(session.expiresAt > now)) {
      throw new HttpsError('failed-precondition', 'Phiên đấu máy đã hết hạn. Hãy bắt đầu trận mới.');
    }
  }

  // battleMachineStart({level, mode})
  //   -> {sessionId, questions, tuViTotal, realm, level, mode, expiresAt}
  async function machineStart(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const level = validLevel(data.level);
    const mode = validMode(data.mode);
    const db = getDb();
    const player = await ensurePlayer(db, auth.uid);
    requireNickname(player); // mục 2: đã đăng nhập vào game phải có biệt danh (khách đấu máy không qua server, hiện 'Khách')
    const questions = await generateMachineQuestions(level, mode);
    const now = nowFn();
    const sessionId = col(db, 'battle_machine_sessions').doc().id;
    await machineRef(db, sessionId).set({
      uid: auth.uid,
      level,
      mode,
      questions, // đầy đủ gồm correctIndex, client bị cấm đọc collection này
      createdAt: now,
      expiresAt: now + MACHINE_SESSION_TTL_MS,
      status: 'open',
      result: null,
      submittedAnswers: null,
      submittedAt: null,
    });
    return {
      sessionId,
      questions: questions.map(machineQuestionForClient),
      tuViTotal: numOr0(player.tuViTotal),
      realm: realmForTuVi(player.tuViTotal),
      level,
      mode,
      expiresAt: now + MACHINE_SESSION_TTL_MS,
    };
  }

  // battleMachineExtend({sessionId}) -> {questions, totalQuestions, expiresAt}
  // Sinh thêm 40 câu nối vào session (chỉ chủ session, còn hạn, đang open).
  async function machineExtend(request) {
    const auth = requireAuth(request);
    const sessionId = validId((request.data || {}).sessionId);
    const db = getDb();
    // Đọc trước để biết level/mode sinh câu; transaction bên dưới kiểm lại
    // quyền/trạng thái/hạn trên bản mới nhất trước khi nối câu.
    const preSnap = await machineRef(db, sessionId).get();
    checkMachineSession(preSnap.exists ? preSnap.data() : null, auth.uid, nowFn());
    const pre = preSnap.data();
    const extra = await generateMachineQuestions(pre.level, pre.mode);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(machineRef(db, sessionId));
      const session = snap.exists ? snap.data() : null;
      checkMachineSession(session, auth.uid, nowFn());
      session.questions = (session.questions || []).concat(extra);
      tx.set(machineRef(db, sessionId), session);
      return {
        questions: extra.map(machineQuestionForClient),
        totalQuestions: session.questions.length,
        expiresAt: session.expiresAt,
      };
    });
  }

  // battleMachineSubmit({sessionId, answers:[{choice, claimedMs}]})
  //   -> {outcome, right, asked, hpP, hpE, tuViAward:{amount,capped,dayKey},
  //       tuViTotal, realm, realmBefore}
  // Nộp lại sau khi đã chốt: trả đúng result đã lưu (idempotent, không cộng
  // hai lần). Mọi kiểm tra thất bại đều giữ session 'open' để nộp lại đúng.
  async function machineSubmit(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const sessionId = validId(data.sessionId);
    const answers = data.answers;
    if (!Array.isArray(answers) || answers.length === 0 || answers.length > 1000) {
      throw new HttpsError('invalid-argument', 'Danh sách câu trả lời không hợp lệ.');
    }
    let totalClaimedMs = 0;
    for (const ans of answers) {
      if (!ans || typeof ans !== 'object') {
        throw new HttpsError('invalid-argument', 'Câu trả lời không hợp lệ.');
      }
      const choice = ans.choice === -1 ? null : ans.choice;
      if (choice !== null && (!Number.isInteger(choice) || choice < 0 || choice > 3)) {
        throw new HttpsError('invalid-argument', 'Lựa chọn không hợp lệ.');
      }
      if (typeof ans.claimedMs !== 'number' || !Number.isFinite(ans.claimedMs)
        || ans.claimedMs < 0 || ans.claimedMs > QUESTION_MS) {
        throw new HttpsError('invalid-argument', 'Thời gian trả lời không hợp lệ.');
      }
      // Câu hết giờ tính đủ 10s khi kiểm nhịp, dù client khai nhỏ hơn.
      totalClaimedMs += choice === null ? QUESTION_MS : ans.claimedMs;
    }
    const db = getDb();
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(machineRef(db, sessionId));
      const session = snap.exists ? snap.data() : null;
      if (!session) throw new HttpsError('not-found', 'Không tìm thấy phiên đấu máy này.');
      if (session.uid !== auth.uid) {
        throw new HttpsError('permission-denied', 'Phiên đấu máy này không phải của bạn.');
      }
      // Idempotent: đã chốt thì trả result cũ, kể cả khi session đã quá hạn.
      if (session.status === 'done' && session.result) return session.result;
      const now = nowFn();
      checkMachineSession(session, auth.uid, now);
      const questions = session.questions || [];
      if (answers.length > questions.length) {
        throw new HttpsError('invalid-argument', 'Số câu trả lời vượt quá số câu của phiên.');
      }
      const replay = replayMachine(questions, answers);
      if (!replay.finished) {
        throw new HttpsError('failed-precondition', 'Trận chưa kết thúc theo bài nộp.');
      }
      if (answers.length > replay.asked) {
        throw new HttpsError('failed-precondition', 'Bài nộp thừa câu sau khi trận đã kết thúc.');
      }
      const serverElapsed = now - session.createdAt;
      if (serverElapsed < replay.asked * MACHINE_MIN_MS_PER_QUESTION) {
        throw new HttpsError('failed-precondition', 'Nộp quá nhanh so với số câu đã chơi.');
      }
      if (totalClaimedMs > serverElapsed + QUESTION_TOLERANCE_MS) {
        throw new HttpsError('failed-precondition', 'Tổng thời gian khai vượt quá thời gian máy chủ đo.');
      }
      // Đọc hồ sơ (read cuối) trước mọi write bên dưới.
      const playerSnap = await tx.get(playerRef(db, auth.uid));
      const playerData = playerSnap.exists ? playerSnap.data() : null;
      const realmBefore = realmForTuVi(playerData ? playerData.tuViTotal : 0);
      // Mục 3 chỉ áp thách đấu: đấu máy GIỮ NGUYÊN (không xét tuổi tài
      // khoản, không xét số câu đúng của 'người thua' là máy).
      const applied = applyPlayerResult(playerData, now, replay.outcome, {});
      const result = {
        outcome: replay.outcome,
        right: replay.right,
        asked: replay.asked,
        hpP: replay.hpP,
        hpE: replay.hpE,
        tuViAward: {
          amount: applied.amount,
          capped: applied.capped,
          dayKey: dayKeyVN(now),
        },
        tuViTotal: applied.doc.tuViTotal,
        realm: realmForTuVi(applied.doc.tuViTotal),
        realmBefore,
      };
      session.status = 'done';
      session.result = result;
      session.submittedAnswers = answers;
      session.submittedAt = now;
      tx.set(playerRef(db, auth.uid), applied.doc);
      tx.set(machineRef(db, sessionId), session);
      return result;
    });
  }

  // =========================================================================
  // Xóa dữ liệu battle của 1 user (callable + trigger xóa tài khoản).
  // Giới hạn nói rõ:
  //  - Kèo claimed/done giữ lại cho đối thủ xem kết quả, chỉ ẩn danh phía
  //    người xóa (tên 'Đã xóa', uid null) và xóa bài làm của họ trong private.
  //  - Trận chưa chốt mà một bên bị xóa -> hủy kèo (expired), không tính thắng thua.
  //  - winnerUid nếu là người bị xóa sẽ thành null (kết quả máu vẫn giữ);
  //    snapshot tu vi/cảnh giới của họ cũng bị xóa, tuViAward.winnerUid
  //    của họ thành null.
  //  - Xóa thêm battle_machine_sessions của uid và battle_pair_days liên
  //    quan (query uids array-contains; doc cặp cũ không có uids thì query
  //    không khớp, bỏ qua).
  //  - Quét tối đa 500 kèo mỗi vai / 500 session / 500 doc cặp; user có hơn
  //    cần chạy lại.
  // =========================================================================
  async function deleteUserBattleData(uid) {
    const db = getDb();
    const now = nowFn();
    let deletedChallenges = 0;
    let anonymized = 0;
    let cancelled = 0;
    let deletedMachineSessions = 0;
    let deletedPairDays = 0;

    // Mục 2: giải phóng biệt danh để người khác dùng lại sau khi xóa tài khoản.
    const meSnap = await playerRef(db, uid).get();
    const meData = meSnap.exists ? (meSnap.data() || {}) : {};
    if (meData.nicknameKey) {
      const nickSnap = await nicknameRef(db, meData.nicknameKey).get();
      if (nickSnap.exists && (nickSnap.data() || {}).uid === uid) {
        await nicknameRef(db, meData.nicknameKey).delete();
      }
    }
    await playerRef(db, uid).delete();

    const [machineSnap, pairSnap] = await Promise.all([
      col(db, 'battle_machine_sessions').where('uid', '==', uid).limit(500).get(),
      col(db, 'battle_pair_days').where('uids', 'array-contains', uid).limit(500).get(),
    ]);
    for (const d of machineSnap.docs) {
      await machineRef(db, d.id).delete();
      deletedMachineSessions++;
    }
    for (const d of pairSnap.docs) {
      await col(db, 'battle_pair_days').doc(d.id).delete();
      deletedPairDays++;
    }

    const [asOpener, asReceiver] = await Promise.all([
      col(db, 'battle_challenges').where('openerUid', '==', uid).limit(500).get(),
      col(db, 'battle_challenges').where('claimedByUid', '==', uid).limit(500).get(),
    ]);
    const seen = new Set();
    const docs = [];
    for (const d of [...asOpener.docs, ...asReceiver.docs]) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      docs.push(d);
    }

    for (const doc of docs) {
      const pub = doc.data() || {};
      const isOpener = pub.openerUid === uid;
      if (isOpener && (pub.status === 'draft' || pub.status === 'open')) {
        await Promise.all([pubRef(db, doc.id).delete(), privRef(db, doc.id).delete()]);
        deletedChallenges++;
        continue;
      }
      // claimed/done/expired: ẩn danh + xóa bài làm của mình; chưa chốt -> hủy.
      const vSnap = await privRef(db, doc.id).get();
      const priv = vSnap.exists ? vSnap.data() : null;
      // Mục 1: kèo claimed bị HỆ THỐNG hủy (một bên xóa tài khoản) -> hoàn
      // lượt cho cả hai bên + hoàn suất toàn hệ thống, đúng ngày đã trừ,
      // cờ *Refunded chống hoàn hai lần. Kèo hết hạn/bỏ dở KHÔNG hoàn.
      if (pub.status === 'claimed' && priv) {
        await db.runTransaction(async (tx) => {
          const freshPrivSnap = await tx.get(privRef(db, doc.id));
          const fp = freshPrivSnap.exists ? (freshPrivSnap.data() || {}) : {};
          const jobs = [];
          const plan = (turnUid, dayKey, flag) => {
            if (turnUid && dayKey && !fp[flag]) jobs.push({ ref: userDayRef(db, turnUid, dayKey), flag });
          };
          plan(pub.openerUid, fp.openerTurnDayKey, 'openerTurnRefunded');
          plan(pub.claimedByUid, fp.receiverTurnDayKey, 'receiverTurnRefunded');
          if (fp.openerTurnDayKey && !fp.globalTurnRefunded) {
            jobs.push({ ref: globalDayRef(db, fp.openerTurnDayKey), flag: 'globalTurnRefunded' });
          }
          const snaps = [];
          for (const j of jobs) snaps.push(await tx.get(j.ref));
          jobs.forEach((j, i) => {
            const cur = snaps[i].exists ? numOr0((snaps[i].data() || {}).count) : 0;
            const data = snaps[i].exists ? { ...(snaps[i].data() || {}) } : {};
            data.count = Math.max(0, cur - 1);
            data.updatedAt = now;
            tx.set(j.ref, data);
            fp[j.flag] = true;
            priv[j.flag] = true;
          });
          if (jobs.length) tx.set(privRef(db, doc.id), fp);
        });
      }
      if (isOpener) {
        pub.openerUid = null;
        pub.openerName = 'Đã xóa';
        pub.openerTuVi = null;
        pub.openerRealm = 'Đã xóa';
      } else {
        pub.claimedByUid = null;
        pub.receiverName = 'Đã xóa';
        pub.receiverTuVi = null;
        pub.receiverRealm = 'Đã xóa';
      }
      if (pub.winnerUid === uid) pub.winnerUid = null;
      if (pub.tuViAward && pub.tuViAward.winnerUid === uid) pub.tuViAward.winnerUid = null;
      if (pub.status === 'claimed') {
        pub.status = 'expired';
        cancelled++;
      }
      pub.updatedAt = now;
      await pubRef(db, doc.id).set(pub);
      if (priv) {
        if (isOpener) {
          priv.openerUid = null;
          priv.opener = emptySide();
        } else {
          priv.receiverUid = null;
          priv.receiver = emptySide();
        }
        if (priv.tuViAward && priv.tuViAward.winnerUid === uid) priv.tuViAward.winnerUid = null;
        if (priv.status === 'claimed') priv.status = 'expired';
        await privRef(db, doc.id).set(priv);
      }
      anonymized++;
    }
    return {
      deletedPlayer: true, deletedChallenges, anonymized, cancelled,
      deletedMachineSessions, deletedPairDays,
    };
  }

  // =========================================================================
  // battleLeaderboard({scope:'week'|'total'}) — đợt 3.
  // Top 50 + hạng của chính người chơi (kể cả ngoài top 50). Tuần tính từ
  // Thứ Hai 00:00 giờ VN: chỉ doc có weekKey = tuần hiện tại mới vào bảng
  // tuần (tuViWeek của tuần cũ bị loại, reset lười khi ghi — không quét toàn
  // bộ). tuViWeek chỉ cộng phần thực nhận sau trần 500/ngày (applyPlayerResult).
  // Chỉ người đã đăng nhập xem được (đúng thiết kế: battle_players đăng nhập
  // mới đọc). Chi phí 1 lần xem ~52 reads (50 top + hồ sơ mình + count hạng),
  // không listener. Hạng = số người có tu vi cao hơn + 1 (đồng hạng khi bằng).
  // Cần composite index (weekKey ASC, tuViWeek DESC) cho bảng tuần.
  // =========================================================================
  async function leaderboard(request) {
    const auth = requireAuth(request);
    const data = request.data || {};
    const scope = data.scope === 'total' ? 'total' : 'week';
    const db = getDb();
    const now = nowFn();
    const weekKey = weekKeyVN(now);
    const players = col(db, 'battle_players');
    const scoreField = scope === 'week' ? 'tuViWeek' : 'tuViTotal';
    const baseQuery = () => (scope === 'week'
      ? players.where('weekKey', '==', weekKey)
      : players);

    const [topSnap, meSnap] = await Promise.all([
      baseQuery().where(scoreField, '>', 0).orderBy(scoreField, 'desc').limit(50).get(),
      playerRef(db, auth.uid).get(),
    ]);
    const meData = meSnap.exists ? (meSnap.data() || {}) : null;
    const myScore = !meData ? 0
      : scope === 'week'
        ? (meData.weekKey === weekKey ? numOr0(meData.tuViWeek) : 0)
        : numOr0(meData.tuViTotal);
    let myRank = null;
    if (myScore > 0) {
      const cntSnap = await baseQuery().where(scoreField, '>', myScore).count().get();
      myRank = cntSnap.data().count + 1;
    }
    let lastScore = null;
    let lastRank = 0;
    const items = topSnap.docs.map((d, i) => {
      const p = d.data() || {};
      const score = numOr0(p[scoreField]);
      if (score !== lastScore) { lastRank = i + 1; lastScore = score; }
      return {
        rank: lastRank,
        name: publicNameOf(p), // mục 2: chỉ biệt danh
        realm: realmForTuVi(numOr0(p.tuViTotal)),
        tuVi: score,
        tuViTotal: numOr0(p.tuViTotal),
        wins: numOr0(p.wins),
        isMe: d.id === auth.uid,
      };
    });
    return {
      scope,
      weekKey,
      items,
      me: {
        rank: myRank,
        tuVi: myScore,
        tuViTotal: meData ? numOr0(meData.tuViTotal) : 0,
        realm: realmForTuVi(meData ? numOr0(meData.tuViTotal) : 0),
        name: publicNameOf(meData), // mục 2: chỉ biệt danh, chưa đặt -> 'Người chơi'
        inTop: items.some((it) => it.isMe),
      },
    };
  }

  // =========================================================================
  // battleGetProfile({}) — mục 1+2: biệt danh, tu vi, lượt hôm nay + giới
  // hạn từ config (client chỉ đọc kết quả, không tự sửa config được).
  // battleSetNickname({nickname}) — đặt lần đầu / đổi tối đa 1 lần/30 ngày;
  // duy nhất nguyên tử qua battle_nicknames/{key} trong transaction.
  // =========================================================================
  async function getProfile(request) {
    const auth = requireAuth(request);
    const db = getDb();
    const player = await ensurePlayer(db, auth.uid);
    const now = nowFn();
    const turn = await readTurnState(db, auth.uid, now);
    const changedAt = typeof player.nicknameChangedAt === 'number' ? player.nicknameChangedAt : null;
    return {
      nickname: player.nickname || null,
      needsNickname: !player.nickname,
      nicknameChangedAt: changedAt,
      nicknameChangeAvailableAt: player.nickname && changedAt
        ? changedAt + NICKNAME_CHANGE_COOLDOWN_MS : null,
      tuViTotal: numOr0(player.tuViTotal),
      realm: realmForTuVi(player.tuViTotal),
      accountCreatedAt: typeof player.accountCreatedAt === 'number' ? player.accountCreatedAt : null,
      ...turn,
    };
  }

  async function setNickname(request) {
    const auth = requireAuth(request);
    const v = validateNickname((request.data || {}).nickname);
    if (!v.ok) throw new HttpsError('invalid-argument', v.error);
    const db = getDb();
    await ensurePlayer(db, auth.uid);
    const now = nowFn();
    return db.runTransaction(async (tx) => {
      const pSnap = await tx.get(playerRef(db, auth.uid));
      const pData = pSnap.exists ? (pSnap.data() || {}) : {};
      const oldKey = pData.nicknameKey || null;
      if (oldKey === v.key && pData.nickname === v.nickname) {
        return { nickname: v.nickname, unchanged: true };
      }
      const nickSnap = await tx.get(nicknameRef(db, v.key));
      if (nickSnap.exists && (nickSnap.data() || {}).uid !== auth.uid) {
        throw new HttpsError('already-exists', 'Biệt danh này đã có người dùng. Hãy chọn tên khác.');
      }
      if (pData.nickname && typeof pData.nicknameChangedAt === 'number'
          && now - pData.nicknameChangedAt < NICKNAME_CHANGE_COOLDOWN_MS) {
        const next = new Date(pData.nicknameChangedAt + NICKNAME_CHANGE_COOLDOWN_MS);
        throw new HttpsError('failed-precondition',
          `Biệt danh chỉ đổi được 1 lần trong 30 ngày. Bạn đổi lại được từ ${dayKeyVN(next.getTime())}.`);
      }
      const doc = normalizePlayer(pData, now);
      doc.nickname = v.nickname;
      doc.nicknameKey = v.key;
      doc.nicknameChangedAt = now;
      tx.set(nicknameRef(db, v.key), { uid: auth.uid, nickname: v.nickname, updatedAt: now });
      if (oldKey && oldKey !== v.key) tx.delete(nicknameRef(db, oldKey));
      tx.set(playerRef(db, auth.uid), doc);
      return {
        nickname: v.nickname,
        nicknameChangedAt: now,
        nicknameChangeAvailableAt: now + NICKNAME_CHANGE_COOLDOWN_MS,
      };
    });
  }

  async function deleteMyData(request) {
    const auth = requireAuth(request);
    return deleteUserBattleData(auth.uid);
  }

  // ---- đăng ký Cloud Functions ----
  const callOpts = { region: REGION, memory: '256MiB', timeoutSeconds: 60, minInstances: 0, maxInstances: 10 };
  const wrap = (fn, tag) => async (request) => {
    try {
      return await fn(request);
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      // eslint-disable-next-line no-console
      console.error(`[battle-pvp:${tag}]`, err);
      throw new HttpsError('internal', 'Lỗi máy chủ. Thử lại sau ít phút.');
    }
  };

  const exportsObj = {
    battleCreateChallenge: deps.onCall(callOpts, wrap(createChallenge, 'create')),
    battleNextQuestion: deps.onCall(callOpts, wrap(nextQuestion, 'next')),
    battleSubmitAnswer: deps.onCall(callOpts, wrap(submitAnswer, 'submit')),
    battleListChallenges: deps.onCall(callOpts, wrap(listChallenges, 'list')),
    battleClaimChallenge: deps.onCall(callOpts, wrap(claimChallenge, 'claim')),
    battleGetChallenge: deps.onCall(callOpts, wrap(getChallenge, 'get')),
    battleMachineStart: deps.onCall(callOpts, wrap(machineStart, 'machineStart')),
    battleMachineExtend: deps.onCall(callOpts, wrap(machineExtend, 'machineExtend')),
    battleMachineSubmit: deps.onCall(callOpts, wrap(machineSubmit, 'machineSubmit')),
    battleLeaderboard: deps.onCall(callOpts, wrap(leaderboard, 'leaderboard')),
    battleGetProfile: deps.onCall(callOpts, wrap(getProfile, 'getProfile')),
    battleSetNickname: deps.onCall(callOpts, wrap(setNickname, 'setNickname')),
    battleDeleteMyData: deps.onCall(callOpts, wrap(deleteMyData, 'deleteMyData')),
    battleSweepChallenges: deps.onSchedule(
      { schedule: 'every 1 minutes', region: REGION, timeZone: 'Asia/Ho_Chi_Minh', memory: '256MiB', timeoutSeconds: 120 },
      async () => {
        const result = await sweep();
        if (result.finalized || result.expired) {
          // eslint-disable-next-line no-console
          console.log('[battle-pvp:sweep]', result);
        }
      }
    ),
  };

  // Trigger xóa tài khoản (gen1 auth — firebase-functions v5 còn hỗ trợ).
  if (deps.functionsV1 && deps.functionsV1.region) {
    exportsObj.battleOnUserDeleted = deps.functionsV1
      .region(REGION)
      .auth.user()
      .onDelete(async (user) => {
        try {
          await deleteUserBattleData(user.uid);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error('[battle-pvp:onUserDeleted]', user.uid, err);
        }
      });
  }

  // Handler thô + logic thuần cho test local (không phải Cloud Functions).
  exportsObj._handlers = {
    createChallenge, nextQuestion, submitAnswer, listChallenges,
    claimChallenge, getChallenge, machineStart, machineExtend, machineSubmit,
    deleteMyData, sweep, deleteUserBattleData, leaderboard, getProfile, setNickname,
  };
  return exportsObj;
}

// Instance mặc định dùng firebase thật. KHÔNG gọi admin.firestore() lúc load
// (index.js initializeApp sau khi require) — chỉ gọi trong handler.
let defaultInstance = null;
function getDefault() {
  if (!defaultInstance) {
    const admin = require('firebase-admin');
    const { onCall, HttpsError } = require('firebase-functions/v2/https');
    const { onSchedule } = require('firebase-functions/v2/scheduler');
    let functionsV1 = null;
    try {
      functionsV1 = require('firebase-functions/v1');
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[battle-pvp] firebase-functions/v1 unavailable, auth onDelete trigger skipped:', err.message);
    }
    defaultInstance = createBattlePvp({ admin, onCall, HttpsError, onSchedule, functionsV1 });
  }
  return defaultInstance;
}

module.exports = {
  createBattlePvp,
  // Logic thuần cho test.
  _pure: {
    realmForTuVi, compareAnswers, hpFromOutcomes, decideWinner, clampMs,
    machineDamage, replayMachine, normalizePlayer, applyPlayerResult,
    meaningsOverlap, distractorUnsafe, buildVocabQuestion, generateQuestions,
    sanitizeQuestion, machineQuestionForClient, rngFromSeed, dayKeyVN, weekKeyVN,
    normalizeBattleConfig, validateNickname, nicknameKeyOf, publicNameOf,
    REALMS, TIER_COSTS, REALM_STARTS, DAI_DE_THRESHOLD, QUESTION_COUNT,
    TU_VI_PER_WIN, TU_VI_DAILY_CAP, PAIR_DAILY_LIMIT, MACHINE_QUESTION_BATCH,
    DEFAULT_DAILY_TURN_LIMIT_PER_USER, DEFAULT_DAILY_CHALLENGE_LIMIT_GLOBAL,
    ACCOUNT_MIN_AGE_MS, LOSER_MIN_CORRECT, NICKNAME_CHANGE_COOLDOWN_MS,
  },
  // Getter lười: index.js lấy từng export qua đây để không load firebase sớm.
  get functions() { return getDefault(); },
};

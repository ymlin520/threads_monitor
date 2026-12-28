// ── 文字分析：負面輿情關鍵字＋字典式情緒判斷 ──────────────────────────
// 字典都在後台「分析字典」可以改；改完按「重新分析全部」會套到舊資料。
import { db, getSettings } from "./db.js";

// ── 否定判斷 ──
// 從詞的前面往回一段一段比對：遇到否定詞就計數，遇到修飾語就略過，
// 遇到其他字（含標點、空白、表情符號）就停止，所以不會跨句誤判。
const NEGATORS = [
  "沒有任何人", "沒有一個人", "沒有人", "沒人", "無人",
  "沒有", "毫無", "不", "沒", "別", "無", "非", "未",
];
const MODIFIERS = [
  "一點點", "一點", "半點", "絲毫", "完全", "根本", "從來", "再也", "怎麼", "那麼", "這麼", "什麼好", "甚麼好", "什麼",
  "非常", "十分", "特別", "真的", "太過", "覺得", "感到", "值得", "讓我", "讓人", "讓大家", "令人", "令我",
  "很", "太", "怎", "是", "會", "有", "都", "也", "再", "算", "曾", "得", "能", "可", "想", "要", "用", "敢", "並", "還", "這", "那",
];
// 字面上含否定字、但不是否定的詞
const NOT_NEGATION = ["差別", "分別", "性別", "個別", "區別", "類別", "級別", "告別", "離別", "派別", "除非"];
const TOKENS = [...NEGATORS, ...MODIFIERS].sort((a, b) => b.length - a.length);
const MAX_DISTANCE = 8; // 否定詞最多往前看幾個字
const BOUNDARY = /[\p{P}\p{S}\s]/u;

// text 第 index 個字開始的詞，前面有奇數個否定詞才算被否定（雙重否定會抵銷）
function isNegated(text, index) {
  let end = index;
  let count = 0;
  while (end > 0 && !BOUNDARY.test(text[end - 1])) {
    const head = text.slice(0, end);
    if (NOT_NEGATION.some((w) => head.endsWith(w))) break;
    const token = TOKENS.find((w) => head.endsWith(w));
    if (!token || index - (end - token.length) > MAX_DISTANCE) break;
    end -= token.length;
    if (NEGATORS.includes(token)) {
      // 「有沒有推薦」「喜不喜歡」是疑問句，不算否定
      if (end > 0 && text[end - 1] === text[end + 1]) break;
      count++;
    }
  }
  return count % 2 === 1;
}

export function dictFrom(settings) {
  return {
    neg_keywords: settings.neg_keywords,
    pos_words: settings.pos_words,
    neg_words: settings.neg_words,
  };
}

// 計算 word 在 text 中出現幾次，並區分有沒有被否定（「不喜歡」算負面、「不會後悔」不算負面）
function countHits(text, word) {
  let plain = 0;
  let negated = 0;
  let i = text.indexOf(word);
  while (i !== -1) {
    if (isNegated(text, i)) negated++;
    else plain++;
    i = text.indexOf(word, i + word.length);
  }
  return { plain, negated };
}

export function analyze(text, dict) {
  const t = String(text || "");
  const negHits = dict.neg_keywords.filter((k) => t.includes(k));

  let pos = 0;
  let neg = 0;
  for (const w of dict.pos_words) {
    const h = countHits(t, w);
    pos += h.plain;
    neg += h.negated;
  }
  const negMatched = new Set(negHits);
  // 負面詞至少有一次沒被否定才算；neg_keywords 上面已經一律命中
  for (const w of dict.neg_words) if (countHits(t, w).plain > 0) negMatched.add(w);
  neg += negMatched.size;

  const score = pos - neg;
  const sentiment = score > 0 ? "positive" : score < 0 ? "negative" : "neutral";
  return { sentiment, score, negHits };
}

export function reanalyzeAll() {
  const dict = dictFrom(getSettings());
  let posts = 0;
  let comments = 0;
  const upPost = db.prepare("UPDATE posts SET sentiment = ?, sentiment_score = ?, neg_hits = ? WHERE code = ?");
  for (const p of db.prepare("SELECT code, content FROM posts").all()) {
    const a = analyze(p.content, dict);
    upPost.run(a.sentiment, a.score, JSON.stringify(a.negHits), p.code);
    posts++;
  }
  const upComment = db.prepare("UPDATE comments SET sentiment = ?, sentiment_score = ?, neg_hits = ? WHERE code = ?");
  for (const c of db.prepare("SELECT code, content FROM comments").all()) {
    const a = analyze(c.content, dict);
    upComment.run(a.sentiment, a.score, JSON.stringify(a.negHits), c.code);
    comments++;
  }
  return { posts, comments };
}

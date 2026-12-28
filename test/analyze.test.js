// ── analyze.js 的否定句情緒判斷（測試句子皆為自編）──
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// analyze.js 會連帶開啟資料庫，必須先指到暫存資料夾再載入
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tm-test-"));
process.env.TM_DATA_DIR = tmp;
const { analyze, dictFrom, reanalyzeAll } = await import("../server/analyze.js");
const { db, DATA_DIR } = await import("../server/db.js");

after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const dict = {
  neg_keywords: ["詐騙"],
  pos_words: ["喜歡", "推薦"],
  neg_words: ["爛", "失望", "後悔", "不爽"],
};

function check(expected, sentences) {
  for (const s of sentences) assert.equal(analyze(s, dict).sentiment, expected, s);
}

test("使用暫存資料庫", () => {
  assert.equal(DATA_DIR, path.resolve(tmp));
});

test("否定負面詞不算負面", () => {
  check("neutral", ["一點都不爛", "沒有失望", "不會後悔", "完全沒有讓我失望", "從來不曾後悔", "沒有不爽", "沒什麼好失望的"]);
});

test("否定正面詞算負面", () => {
  check("negative", ["不是很喜歡", "不太推薦", "不喜歡", "沒有很喜歡", "別推薦"]);
});

test("一般正負面句", () => {
  check("positive", ["很喜歡這家店", "大力推薦"]);
  check("negative", ["服務很爛", "有點失望", "買了很後悔", "看了很不爽"]);
  check("neutral", ["今天下午去了一趟"]);
});

test("否定不跨越標點、空白與表情符號", () => {
  check("positive", ["不，喜歡", "不。推薦", "不 喜歡", "不🙂喜歡"]);
  check("negative", ["沒有，失望", "不會！後悔"]);
});

test("含否定字的例外詞不算否定", () => {
  check("positive", [
    "不錯喜歡", "不但喜歡", "不僅推薦", "不過很推薦",
    "特別喜歡", "非常推薦", "兩款沒有差別都推薦",
  ]);
  check("negative", ["特別失望"]);
});

test("雙重否定", () => {
  check("positive", ["不是不喜歡", "並非不推薦", "不得不推薦", "沒有人不喜歡"]);
});

test("疑問句型不算否定", () => {
  check("positive", ["有沒有推薦", "要不要推薦", "喜不喜歡"]);
});

test("同一個負面詞有一次沒被否定就計分", () => {
  assert.equal(analyze("原本不失望，現在失望", dict).score, -1);
});

test("neg_keywords 一律命中", () => {
  const r = analyze("這不是詐騙", dict);
  assert.deepEqual(r.negHits, ["詐騙"]);
  assert.equal(r.sentiment, "negative");
});

test("dictFrom 與 reanalyzeAll 介面不變", () => {
  assert.deepEqual(dictFrom({ ...dict, other: 1 }), dict);
  db.prepare("INSERT INTO posts (code, content) VALUES (?, ?)").run("p1", "不太喜歡");
  db.prepare("INSERT INTO comments (code, post_code, content) VALUES (?, ?, ?)").run("c1", "p1", "不會後悔");
  assert.deepEqual(reanalyzeAll(), { posts: 1, comments: 1 });
  assert.equal(db.prepare("SELECT sentiment FROM posts").get().sentiment, "negative");
  assert.notEqual(db.prepare("SELECT sentiment FROM comments").get().sentiment, "negative");
});

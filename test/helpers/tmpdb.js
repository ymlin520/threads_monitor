// 測試用暫存資料庫：先設定 TM_DATA_DIR 再載入正式模組，結束後整個刪掉，不碰 data/
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function openTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tm-test-"));
  process.env.TM_DATA_DIR = dir;
  const dbMod = await import("../../server/db.js");
  assert.equal(dbMod.DATA_DIR, path.resolve(dir), "資料庫沒有指到暫存目錄，停止測試");
  const auth = await import("../../server/auth.js");
  const roles = await import("../../server/roles.js");
  const cleanup = () => {
    dbMod.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { ...dbMod, auth, roles, cleanup };
}

// 模擬 express 的 res
export function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

// 執行 middleware，回傳是否放行與回應內容
export function run(middleware, req) {
  const res = fakeRes();
  let passed = false;
  middleware(req, res, () => { passed = true; });
  return { passed, status: res.statusCode, body: res.body, req };
}

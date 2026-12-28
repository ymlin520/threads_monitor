// server/auth.js 的測試：密碼、登入鎖定、session、middleware
import { after, afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { openTempDb, run } from "./helpers/tmpdb.js";

const { db, createWorkspace, auth, roles, cleanup } = await openTempDb();
after(cleanup);

const PASSWORD = "fake-password-123"; // 假密碼，僅供測試
const WRONG = "fake-wrong-password";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2030-01-01T00:00:00.000Z");

// 只模擬 Date，不會真的等待
beforeEach(() => mock.timers.enable({ apis: ["Date"], now: START }));
afterEach(() => mock.timers.reset());

let seq = 0;
const newUser = (extra = {}) => {
  const username = `test-user-${++seq}`;
  const id = auth.createUser({ username, password: PASSWORD, ...extra });
  return { id, username, is_owner: !!extra.is_owner };
};
const reqWith = (token, extra = {}) => ({ headers: { cookie: `${auth.COOKIE}=${token}` }, query: {}, ...extra });
const sessionRow = (token) => db.prepare("SELECT * FROM sessions WHERE token = ?").get(token);
const failTimes = (username, n) => {
  for (let i = 0; i < n; i++) assert.equal(auth.checkLogin(username, WRONG).error, "帳號或密碼錯誤");
};
const LOCKED = "密碼錯誤次數過多，請 5 分鐘後再試";

// 必須排在建立任何使用者之前
test("needsSetup 與未登入回應的 setup 旗標", () => {
  assert.equal(auth.needsSetup(), true);
  assert.equal(run(auth.requireUser, { headers: {} }).body.setup, true);
  newUser();
  assert.equal(auth.needsSetup(), false);
  assert.equal(run(auth.requireUser, { headers: {} }).body.setup, false);
});

describe("密碼雜湊與驗證", () => {
  test("正確密碼通過、錯誤密碼不通過，雜湊不含明文", () => {
    const { salt, hash } = auth.hashPassword(PASSWORD);
    assert.match(salt, /^[0-9a-f]{32}$/);
    assert.match(hash, /^[0-9a-f]{128}$/);
    assert.ok(!hash.includes(PASSWORD));
    assert.equal(auth.verifyPassword(PASSWORD, salt, hash), true);
    assert.equal(auth.verifyPassword(WRONG, salt, hash), false);
  });

  test("每次使用不同的鹽；指定相同的鹽得到相同雜湊", () => {
    const a = auth.hashPassword(PASSWORD);
    const b = auth.hashPassword(PASSWORD);
    assert.notEqual(a.salt, b.salt);
    assert.notEqual(a.hash, b.hash);
    assert.deepEqual(auth.hashPassword(PASSWORD, a.salt), a);
  });

  test("雜湊長度不對時回傳 false", () => {
    const { salt } = auth.hashPassword(PASSWORD);
    assert.equal(auth.verifyPassword(PASSWORD, salt, "abcd"), false);
  });

  test("createUser 不存明文，顯示名稱預設為帳號", () => {
    const u = newUser();
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(u.id);
    assert.equal(row.display_name, u.username);
    assert.equal(row.is_owner, 0);
    assert.ok(!Object.values(row).includes(PASSWORD));
  });
});

describe("帳號密碼格式檢查", () => {
  test("合法格式回傳 null（含長度邊界與允許的符號）", () => {
    for (const name of ["abc", "a".repeat(40), "a_b.c@d-e"]) {
      assert.equal(auth.validateCredentials(name, "12345678"), null, name);
    }
  });

  test("帳號太短、太長、含不允許字元或缺少時回傳帳號錯誤", () => {
    for (const name of ["ab", "a".repeat(41), "a b c", "測試帳號", "abc<>", "", undefined, null]) {
      assert.match(auth.validateCredentials(name, PASSWORD), /帳號需為/, String(name));
    }
  });

  test("密碼少於 8 個字元或缺少時回傳密碼錯誤", () => {
    for (const pw of ["1234567", "", undefined, null]) {
      assert.match(auth.validateCredentials("test-name", pw), /密碼至少 8/, String(pw));
    }
  });
});

describe("登入與鎖定", () => {
  test("正確帳密回傳使用者", () => {
    const u = newUser();
    assert.equal(auth.checkLogin(u.username, PASSWORD).user.id, u.id);
  });

  test("帳號不存在與密碼錯誤回傳相同訊息", () => {
    const u = newUser();
    assert.deepEqual(auth.checkLogin("test-nobody", PASSWORD), auth.checkLogin(u.username, WRONG));
  });

  test("連錯 4 次仍可登入", () => {
    const u = newUser();
    failTimes(u.username, 4);
    assert.ok(auth.checkLogin(u.username, PASSWORD).user);
  });

  test("連錯 5 次後，正確密碼也被擋；不影響其他帳號", () => {
    const u = newUser();
    const other = newUser();
    failTimes(u.username, 5);
    assert.equal(auth.checkLogin(u.username, PASSWORD).error, LOCKED);
    assert.ok(auth.checkLogin(other.username, PASSWORD).user);
  });

  test("未滿 5 分鐘仍鎖定，滿 5 分鐘解除；鎖定期間的嘗試不會延長鎖定", () => {
    const u = newUser();
    failTimes(u.username, 5);
    mock.timers.setTime(START + 3 * MINUTE);
    assert.equal(auth.checkLogin(u.username, WRONG).error, LOCKED);
    mock.timers.setTime(START + 5 * MINUTE - 1);
    assert.equal(auth.checkLogin(u.username, PASSWORD).error, LOCKED);
    mock.timers.setTime(START + 5 * MINUTE);
    assert.ok(auth.checkLogin(u.username, PASSWORD).user);
  });

  test("登入成功後清除次數", () => {
    const u = newUser();
    failTimes(u.username, 4);
    assert.ok(auth.checkLogin(u.username, PASSWORD).user);
    failTimes(u.username, 4);
    assert.ok(auth.checkLogin(u.username, PASSWORD).user);
  });

  test("解除鎖定後應重新計算次數（錯 1 次不應立刻再鎖）", { todo: "已知問題：鎖定期滿未清除次數" }, () => {
    const u = newUser();
    failTimes(u.username, 5);
    mock.timers.setTime(START + 5 * MINUTE);
    auth.checkLogin(u.username, WRONG);
    assert.ok(auth.checkLogin(u.username, PASSWORD).user);
  });
});

describe("session", () => {
  test("記住我：效期 30 天，cookie 有 Max-Age", () => {
    const { token, maxAge } = auth.createSession(newUser().id);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(maxAge, 30 * 86400);
    assert.equal(Date.parse(sessionRow(token).expires_at) - START, 30 * DAY);
  });

  test("未勾記住我：效期 12 小時，cookie 不設 Max-Age", () => {
    const { token, maxAge } = auth.createSession(newUser().id, false);
    assert.equal(maxAge, null);
    assert.equal(Date.parse(sessionRow(token).expires_at) - START, 12 * HOUR);
  });

  for (const [label, remember, life] of [["30 天", true, 30 * DAY], ["12 小時", false, 12 * HOUR]]) {
    test(`${label}的 session 到期前有效，過期後失效並刪除`, () => {
      const u = newUser();
      const { token } = auth.createSession(u.id, remember);
      mock.timers.setTime(START + life - 1);
      assert.equal(auth.sessionUser(reqWith(token)).id, u.id);
      mock.timers.setTime(START + life + 1);
      assert.equal(auth.sessionUser(reqWith(token)), null);
      assert.equal(sessionRow(token), undefined);
    });
  }

  test("sessionUser 只回傳必要欄位，不含密碼雜湊", () => {
    const u = newUser();
    const { token } = auth.createSession(u.id);
    assert.deepEqual(auth.sessionUser(reqWith(token)), { id: u.id, username: u.username, display_name: u.username, is_owner: false });
  });

  test("從多個 cookie 中取出 session；沒有或亂給 token 回傳 null", () => {
    const { token } = auth.createSession(newUser().id);
    assert.equal(auth.sessionToken({ headers: { cookie: `a=1; ${auth.COOKIE}=${token}; b=2` } }), token);
    assert.equal(auth.sessionUser({ headers: {} }), null);
    assert.equal(auth.sessionUser(reqWith("fake-token")), null);
  });

  test("剩超過一半時不延長，不到一半時延長回 30 天", () => {
    const { token } = auth.createSession(newUser().id);
    const original = sessionRow(token).expires_at;
    mock.timers.setTime(START + 15 * DAY - 1);
    assert.equal(auth.renewSession(token), null);
    assert.equal(sessionRow(token).expires_at, original);
    mock.timers.setTime(START + 15 * DAY + 1);
    assert.deepEqual(auth.renewSession(token), { maxAge: 30 * 86400 });
    assert.equal(Date.parse(sessionRow(token).expires_at), START + 45 * DAY + 1);
  });

  test("未勾記住我的 session 不延長；不存在的 token 回傳 null", () => {
    const { token } = auth.createSession(newUser().id, false);
    const original = sessionRow(token).expires_at;
    mock.timers.setTime(START + 11 * HOUR);
    assert.equal(auth.renewSession(token), null);
    assert.equal(sessionRow(token).expires_at, original);
    assert.equal(auth.renewSession("fake-token"), null);
    assert.equal(auth.renewSession(undefined), null);
  });

  test("登出只讓該 session 失效", () => {
    const u = newUser();
    const a = auth.createSession(u.id).token;
    const b = auth.createSession(u.id).token;
    auth.destroySession(a);
    auth.destroySession(undefined);
    assert.equal(auth.sessionUser(reqWith(a)), null);
    assert.equal(auth.sessionUser(reqWith(b)).id, u.id);
  });

  test("改密碼後該使用者的舊 session 全部失效，其他人不受影響", () => {
    const u = newUser();
    const other = newUser();
    const tokens = [auth.createSession(u.id).token, auth.createSession(u.id, false).token];
    const keep = auth.createSession(other.id).token;
    auth.setPassword(u.id, "fake-new-password-456");
    for (const t of tokens) assert.equal(auth.sessionUser(reqWith(t)), null);
    assert.equal(auth.sessionUser(reqWith(keep)).id, other.id);
    assert.equal(auth.checkLogin(u.username, PASSWORD).error, "帳號或密碼錯誤");
    assert.ok(auth.checkLogin(u.username, "fake-new-password-456").user);
  });

  test("格式錯誤的 cookie 應視為未登入，不應拋出例外", { todo: "已知問題：decodeURIComponent 丟出 URIError" }, () => {
    assert.equal(run(auth.requireUser, { headers: { cookie: "other=%" } }).status, 401);
  });
});

describe("middleware", () => {
  // 兩個工作區：member 們只屬於 A
  const setup = () => {
    const wsA = createWorkspace("測試工作區 A");
    const wsB = createWorkspace("測試工作區 B");
    const users = {};
    for (const level of ["viewer", "editor", "admin"]) {
      users[level] = newUser();
      roles.assignRole(users[level].id, wsA, roles.builtinRoleId(level));
    }
    users.outsider = newUser();
    users.owner = newUser({ is_owner: 1 });
    return { wsA, wsB, users };
  };
  const enter = (user, ws, minRole) => run(auth.withWorkspace(minRole), { user, headers: { "x-workspace": String(ws) }, query: {} });

  test("requireUser：未登入、假 token、過期回 401；有效 session 放行並帶入 req.user", () => {
    const u = newUser();
    const { token } = auth.createSession(u.id, false);
    assert.equal(run(auth.requireUser, { headers: {} }).status, 401);
    assert.equal(run(auth.requireUser, reqWith("fake-token")).status, 401);
    const ok = run(auth.requireUser, reqWith(token));
    assert.equal(ok.passed, true);
    assert.equal(ok.req.user.id, u.id);
    mock.timers.setTime(START + 12 * HOUR + 1);
    const expired = run(auth.requireUser, reqWith(token));
    assert.equal(expired.passed, false);
    assert.equal(expired.status, 401);
  });

  test("requireOwner：只有系統擁有者放行", () => {
    for (const req of [{}, { user: { is_owner: false } }]) {
      const r = run(auth.requireOwner, req);
      assert.equal(r.passed, false);
      assert.equal(r.status, 403);
    }
    assert.equal(run(auth.requireOwner, { user: { is_owner: true } }).passed, true);
  });

  test("withWorkspace：缺少或無法辨識工作區回 400", () => {
    const { users } = setup();
    for (const ws of ["", "0", "abc"]) assert.equal(enter(users.owner, ws).status, 400, ws);
  });

  test("withWorkspace：工作區不存在回 404（擁有者也一樣）", () => {
    const { users } = setup();
    assert.equal(enter(users.owner, 999999).status, 404);
    assert.equal(enter(users.viewer, 999999).status, 404);
  });

  test("withWorkspace：非成員不能進入別人的工作區", () => {
    const { wsA, wsB, users } = setup();
    for (const [user, ws] of [[users.outsider, wsA], [users.admin, wsB], [users.viewer, wsB]]) {
      const r = enter(user, ws);
      assert.equal(r.passed, false);
      assert.equal(r.status, 403);
      assert.equal(r.body.error, "你不是這個工作區的成員");
      assert.equal(r.req.ws, undefined);
    }
  });

  test("withWorkspace：viewer、editor、admin、擁有者的層級差異", () => {
    const { wsA, users } = setup();
    const expected = {
      viewer: { viewer: true, editor: false, admin: false },
      editor: { viewer: true, editor: true, admin: false },
      admin: { viewer: true, editor: true, admin: true },
      owner: { viewer: true, editor: true, admin: true },
    };
    for (const [who, levels] of Object.entries(expected)) {
      for (const [min, allowed] of Object.entries(levels)) {
        const r = enter(users[who], wsA, min);
        assert.equal(r.passed, allowed, `${who} → ${min}`);
        assert.equal(r.status, allowed ? 200 : 403, `${who} → ${min}`);
      }
    }
  });

  test("withWorkspace：預設需要 viewer，可用 ?ws= 指定，放行後帶入 req.ws", () => {
    const { wsA, wsB, users } = setup();
    const r = run(auth.withWorkspace(), { user: users.viewer, headers: {}, query: { ws: String(wsA) } });
    assert.equal(r.passed, true);
    assert.equal(r.req.ws.id, wsA);
    assert.equal(r.req.ws.role, "viewer");
    const o = enter(users.owner, wsB, "admin");
    assert.equal(o.req.ws.role, "admin");
    assert.equal(o.req.ws.perms.owner, true);
  });

  test("userWorkspaces：成員只看到自己的工作區，擁有者看到全部", () => {
    const { wsA, wsB, users } = setup();
    assert.deepEqual(auth.userWorkspaces(users.viewer).map((w) => w.id), [wsA]);
    assert.deepEqual(auth.userWorkspaces(users.outsider), []);
    const all = auth.userWorkspaces(users.owner).map((w) => w.id);
    assert.ok(all.includes(wsA) && all.includes(wsB));
  });

  test("roleAtLeast", () => {
    assert.equal(auth.roleAtLeast("admin", "editor"), true);
    assert.equal(auth.roleAtLeast("editor", "editor"), true);
    assert.equal(auth.roleAtLeast("viewer", "editor"), false);
  });
});

// server/roles.js 的測試：預設角色、權限解析、選單／區塊限制、角色管理
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { openTempDb, run } from "./helpers/tmpdb.js";

const { db, createWorkspace, auth, roles, cleanup } = await openTempDb();
after(cleanup);

const ALL_MENUS = roles.MENUS.map((m) => m.key);
let seq = 0;
const newUser = (is_owner = 0) => {
  const id = auth.createUser({ username: `test-role-${++seq}`, password: "fake-password-123", is_owner });
  return { id, is_owner: !!is_owner };
};
const newRole = (extra = {}) => roles.saveRole(null, { name: `測試角色${++seq}`, level: "viewer", menus: ["overview"], ...extra });
const member = (roleId) => {
  const user = newUser();
  const ws = createWorkspace("測試工作區");
  assert.deepEqual(roles.assignRole(user.id, ws, roleId), { ok: true });
  return { user, ws };
};

describe("預設角色與權限解析", () => {
  test("三個預設角色存在且排在前面", () => {
    const list = roles.listRoles();
    assert.deepEqual(list.slice(0, 3).map((r) => r.builtin), ["admin", "editor", "viewer"]);
  });

  test("viewer、editor、admin 的層級與選單", () => {
    for (const level of ["viewer", "editor", "admin"]) {
      const { user, ws } = member(roles.builtinRoleId(level));
      const p = roles.permsFor(user, ws);
      assert.equal(p.level, level);
      assert.equal(p.owner, false);
      assert.deepEqual(p.hidden, []);
      assert.equal(p.menus.includes("members"), level === "admin", level);
    }
  });

  test("系統擁有者不需成員身分，即有全部權限", () => {
    const p = roles.permsFor(newUser(1), createWorkspace("測試工作區"));
    assert.equal(p.level, "admin");
    assert.equal(p.owner, true);
    assert.deepEqual(p.menus, ALL_MENUS);
    assert.deepEqual(p.hidden, []);
  });

  test("非成員回傳 null；別的工作區的管理身分不通用", () => {
    const { user } = member(roles.builtinRoleId("admin"));
    assert.equal(roles.permsFor(user, createWorkspace("別人的工作區")), null);
    assert.equal(roles.permsFor(newUser(), createWorkspace("測試工作區")), null);
  });

  test("沒有 role_id 的舊成員依舊欄位套用預設角色", () => {
    for (const level of ["viewer", "editor", "admin"]) {
      const user = newUser();
      const ws = createWorkspace("舊工作區");
      db.prepare("INSERT INTO memberships (user_id, workspace_id, role) VALUES (?, ?, ?)").run(user.id, ws, level);
      const p = roles.permsFor(user, ws);
      assert.equal(p.level, level);
      assert.equal(p.role_id, null);
      assert.equal(p.menus.includes("members"), level === "admin");
    }
  });

  test("非管理層級就算勾了「成員」頁也不開放", () => {
    for (const level of ["viewer", "editor"]) {
      const { user, ws } = member(newRole({ level, menus: ["overview", "members"] }).id);
      assert.deepEqual(roles.permsFor(user, ws).menus, ["overview"]);
    }
  });
});

describe("needMenu 與 needBlock", () => {
  const reqFor = (user, ws) => ({ ws: { perms: roles.permsFor(user, ws) } });

  test("needMenu：有任一選單即放行，否則 403", () => {
    const { user, ws } = member(newRole({ menus: ["posts"] }).id);
    assert.equal(run(roles.needMenu("posts", "topics"), reqFor(user, ws)).passed, true);
    const r = run(roles.needMenu("manage"), reqFor(user, ws));
    assert.equal(r.passed, false);
    assert.equal(r.status, 403);
  });

  test("needBlock：被隱藏的區塊回 403，其他放行", () => {
    const { user, ws } = member(newRole({ hidden_blocks: ["posts.csv"] }).id);
    const r = run(roles.needBlock("posts.csv"), reqFor(user, ws));
    assert.equal(r.passed, false);
    assert.equal(r.status, 403);
    assert.equal(run(roles.needBlock("global.export"), reqFor(user, ws)).passed, true);
  });

  test("系統擁有者不受選單與區塊限制", () => {
    const req = reqFor(newUser(1), createWorkspace("測試工作區"));
    assert.equal(run(roles.needMenu("不存在的選單"), req).passed, true);
    assert.equal(run(roles.needBlock("posts.csv"), req).passed, true);
  });
});

describe("角色管理", () => {
  test("saveRole：拒絕不合法的名稱、層級、選單與重名", () => {
    const base = { name: "測試驗證", level: "viewer", menus: ["overview"] };
    for (const bad of [{ name: "  " }, { name: "長".repeat(31) }, { level: "owner" }, { menus: [] }, { menus: ["nope"] }, { menus: "overview" }, { name: "管理員" }]) {
      const r = roles.saveRole(null, { ...base, ...bad });
      assert.ok(r.error, JSON.stringify(bad));
      assert.equal(r.id, undefined);
    }
    assert.equal(roles.saveRole(999999, base).error, "找不到角色");
  });

  test("saveRole：過濾未知與重複的選單、區塊", () => {
    const { id } = newRole({ menus: ["overview", "overview", "nope"], hidden_blocks: ["posts.csv", "posts.csv", "nope"] });
    const r = roles.listRoles().find((x) => x.id === id);
    assert.deepEqual(r.menus, ["overview"]);
    assert.deepEqual(r.hidden_blocks, ["posts.csv"]);
  });

  test("修改角色層級後，成員權限與舊欄位同步", () => {
    const { id } = newRole();
    const { user, ws } = member(id);
    assert.deepEqual(roles.saveRole(id, { name: `測試改版${id}`, level: "editor", menus: ["manage"] }), { id });
    assert.equal(roles.permsFor(user, ws).level, "editor");
    assert.equal(db.prepare("SELECT role FROM memberships WHERE user_id = ? AND workspace_id = ?").get(user.id, ws).role, "editor");
  });

  test("預設「管理員」角色不能降級", () => {
    const id = roles.builtinRoleId("admin");
    assert.ok(roles.saveRole(id, { name: "管理員", level: "editor", menus: ["overview"] }).error);
    assert.equal(roles.getRole(id).level, "admin");
  });

  test("assignRole：重新指派會覆蓋；角色不存在回錯誤", () => {
    const { user, ws } = member(roles.builtinRoleId("admin"));
    roles.assignRole(user.id, ws, roles.builtinRoleId("viewer"));
    assert.equal(roles.permsFor(user, ws).level, "viewer");
    assert.ok(roles.assignRole(user.id, ws, 999999).error);
    assert.equal(roles.permsFor(user, ws).level, "viewer");
  });

  test("deleteRole：預設角色與使用中的角色不能刪，其餘可刪", () => {
    assert.ok(roles.deleteRole(roles.builtinRoleId("viewer")).error);
    assert.ok(roles.deleteRole(999999).error);
    const used = newRole().id;
    member(used);
    assert.match(roles.deleteRole(used).error, /1 位成員/);
    const unused = newRole().id;
    assert.deepEqual(roles.deleteRole(unused), { ok: true });
    assert.equal(roles.getRole(unused), null);
  });
});

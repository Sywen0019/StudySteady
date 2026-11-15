import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

const DAY = 86400000;
const PASSWORD = "long-password-1";

async function environment() {
  const instance = createApp({ dbPath: ":memory:" });
  const server = await listenForHttp(instance.app);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  return {
    request,
    db: instance.db,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      instance.close();
    },
  };
}

async function register(e, username, options = {}) {
  const registered = await e.request("/auth/register", { method: "POST", cookie: options.cookie, body: { username, password: PASSWORD } });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  return { cookie: registered.cookie, account: registered.body.data.account.id, grant: registered.body.data.grantId };
}

test("撤销某台设备的授权后该设备被拒绝，其他设备与账号不受影响", async () => {
  const e = await environment();
  try {
    const phone = await register(e, "revoked_phone");
    const laptop = await e.request("/auth/login", { method: "POST", body: { username: "revoked_phone", password: PASSWORD } });
    assert.equal(laptop.status, 200);
    const laptopCookie = laptop.cookie;
    assert.notEqual(laptop.body.data.grantId, phone.grant);

    assert.equal((await e.request("/auth/me", { cookie: phone.cookie, headers: { "X-Account-Id": phone.account } })).status, 200);
    assert.equal((await e.request("/auth/me", { cookie: laptopCookie, headers: { "X-Account-Id": phone.account } })).status, 200);

    const devices = await e.request("/auth/devices", { cookie: laptopCookie, headers: { "X-Account-Id": phone.account } });
    assert.equal(devices.status, 200);
    assert.ok(devices.body.data.some((device) => device.id === phone.grant), "设备列表应包含手机授权");
    const revoke = () => e.request(`/auth/devices/${phone.grant}`, { method: "DELETE", cookie: laptopCookie, headers: { "X-Account-Id": phone.account } });
    assert.equal((await revoke()).status, 204);
    assert.equal((await revoke()).status, 204);

    const denied = await e.request("/auth/me", { cookie: phone.cookie, headers: { "X-Account-Id": phone.account } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "ACCOUNT_NOT_AUTHORIZED");
    assert.deepEqual((await e.request("/auth/session", { cookie: phone.cookie })).body.data, []);
    assert.equal((await e.request("/auth/activity", { method: "POST", cookie: phone.cookie, headers: { "X-Account-Id": phone.account } })).status, 403);
    assert.equal((await e.request("/projects", { cookie: phone.cookie, headers: { "X-Account-Id": phone.account } })).status, 403);

    assert.equal((await e.request("/auth/me", { cookie: laptopCookie, headers: { "X-Account-Id": phone.account } })).status, 200);

    const second = await register(e, "revoked_other", { cookie: laptopCookie });
    assert.equal((await e.request("/auth/me", { cookie: second.cookie, headers: { "X-Account-Id": phone.account } })).status, 200);
    assert.equal((await e.request("/auth/me", { cookie: second.cookie, headers: { "X-Account-Id": second.account } })).status, 200);

    const again = await e.request("/auth/login", { method: "POST", cookie: phone.cookie, body: { username: "revoked_phone", password: PASSWORD } });
    assert.equal(again.status, 200);
    assert.notEqual(again.body.data.grantId, phone.grant);
    assert.equal((await e.request("/auth/me", { cookie: again.cookie, headers: { "X-Account-Id": phone.account } })).status, 200);
  } finally {
    await e.close();
  }
});

test("超过 30 天未活动的授权被拒绝，也不能靠上报活动续期", async () => {
  const e = await environment();
  try {
    const account = await register(e, "expired_grant");
    const headers = { "X-Account-Id": account.account };
    assert.equal((await e.request("/auth/me", { cookie: account.cookie, headers })).status, 200);

    e.db.prepare("UPDATE grants SET last_seen=? WHERE id=?").run(new Date(Date.now() - 31 * DAY).toISOString(), account.grant);

    const denied = await e.request("/auth/me", { cookie: account.cookie, headers });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "ACCOUNT_NOT_AUTHORIZED");
    assert.deepEqual((await e.request("/auth/session", { cookie: account.cookie })).body.data, []);
    assert.equal((await e.request("/auth/activity", { method: "POST", cookie: account.cookie, headers })).status, 403);
    assert.equal((await e.request("/projects", { cookie: account.cookie, headers })).status, 403);

    const other = await register(e, "expired_other");
    assert.equal((await e.request("/auth/me", { cookie: other.cookie, headers: { "X-Account-Id": other.account } })).status, 200);

    const login = await e.request("/auth/login", { method: "POST", cookie: account.cookie, body: { username: "expired_grant", password: PASSWORD } });
    assert.equal(login.status, 200);
    assert.equal((await e.request("/auth/me", { cookie: login.cookie, headers })).status, 200);

    e.db.prepare("UPDATE grants SET created_at=? WHERE id=?").run(new Date(Date.now() - 91 * DAY).toISOString(), login.body.data.grantId);
    assert.equal((await e.request("/auth/me", { cookie: login.cookie, headers })).status, 403);
  } finally {
    await e.close();
  }
});

test("重新登录会轮换设备令牌，旧令牌返回 401；撤销后旧 Cookie 无法复活授权", async () => {
  const e = await environment();
  try {
    const first = await register(e, "rotate_token");
    const headers = { "X-Account-Id": first.account };
    const login = await e.request("/auth/login", { method: "POST", cookie: first.cookie, body: { username: "rotate_token", password: PASSWORD } });
    assert.equal(login.status, 200);
    assert.notEqual(login.cookie, first.cookie);

    const stale = await e.request("/auth/me", { cookie: first.cookie, headers });
    assert.equal(stale.status, 401);
    assert.equal(stale.body.code, "AUTH_REQUIRED");
    assert.equal((await e.request("/auth/me", { cookie: login.cookie, headers })).status, 200);

    const devices = await e.request("/auth/devices", { cookie: login.cookie, headers });
    assert.equal(devices.body.data.length, 1);
    assert.equal(devices.body.data[0].id, login.body.data.grantId);

    assert.equal((await e.request(`/auth/devices/${login.body.data.grantId}`, { method: "DELETE", cookie: login.cookie, headers })).status, 204);
    assert.equal((await e.request("/auth/me", { cookie: login.cookie, headers })).status, 403);
    assert.deepEqual((await e.request("/auth/session", { cookie: login.cookie })).body.data, []);
    assert.equal((await e.request("/auth/me", { headers })).status, 401);
  } finally {
    await e.close();
  }
});

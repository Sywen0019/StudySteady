import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

async function environment() {
  const instance = createApp({ dbPath: ":memory:" });
  const server = await listenForHttp(instance.app);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
    const response = await fetch(`${base}${path}`, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0], etag: response.headers.get("etag") };
  }
  async function dispose() { await new Promise((resolve) => server.close(resolve)); instance.close(); }
  return { request, dispose, db: instance.db };
}

const shanghaiDate = (time = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(time));
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

// 一个账号、两台设备：注册建立设备 A，手机号之外的设备 B 通过登录取得第二个授权。
async function twoDevices(e, username) {
  const first = await e.request("/auth/register", { method: "POST", body: { username, password: "long-password-round" } });
  assert.equal(first.status, 201);
  const second = await e.request("/auth/login", { method: "POST", body: { username, password: "long-password-round" } });
  assert.equal(second.status, 200);
  const account = first.data.data.account.id;
  const snapshot = await e.request("/sync/snapshot", { cookie: first.cookie, headers: { "X-Account-Id": account } });
  assert.equal(snapshot.status, 200);
  const epoch = snapshot.data.meta.dataEpoch;
  return { account, epoch, a: first.cookie, b: second.cookie, headers: { "X-Account-Id": account, "X-Data-Epoch": epoch } };
}

const round = (id, overrides = {}) => ({
  id, sessionId: id, taskId: null, status: "running", durationSeconds: 1500, remainingSeconds: 600,
  deadlineAt: iso(600000), timeZone: "Asia/Shanghai", createdAt: iso(-1800000), ...overrides,
});

async function startRound(e, cookie, headers, value, key) {
  return e.request("/focus-timers", { method: "POST", cookie, headers: { ...headers, "Idempotency-Key": key }, body: value });
}

test("two offline rounds become a conflict, the loser records actual focus time exactly once", async () => {
  const e = await environment();
  try {
    const { account, epoch, a, b, headers } = await twoDevices(e, "round_conflict");
    const startedA = await startRound(e, a, headers, round("round-a"), "start-round-a");
    assert.equal(startedA.status, 201);

    const blocked = await startRound(e, b, headers, round("round-b"), "start-round-b");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, "ACTIVE_TIMER_EXISTS");
    assert.equal(blocked.data.active.id, "round-a", "409 响应要带上活动轮快照");
    assert.equal(blocked.data.active.revision, 1);
    assert.equal(blocked.data.active.dataEpoch, epoch);
    assert.equal(blocked.data.hint.endpoint, "/focus-timers/round-conflicts");

    const candidateBody = { data: { ...round("round-b", { remainingSeconds: 900, deadlineAt: iso(900000) }), clientModifiedAt: iso(-60000), deviceId: "device-b" } };
    const submitted = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "candidate-b" }, body: candidateBody });
    assert.equal(submitted.status, 201, JSON.stringify(submitted.data));
    const conflict = submitted.data.data;
    assert.equal(conflict.state, "open");
    assert.equal(conflict.revision, 1);
    assert.equal(conflict.candidates.length, 2);
    assert.equal(conflict.candidates[0].id, "server");
    assert.equal(conflict.candidates[0].round.id, "round-a");
    assert.equal(conflict.candidates[1].round.id, "round-b");
    assert.equal(conflict.candidates[1].deviceId, "device-b");
    assert.equal(conflict.candidates[1].revision, 0, "尚未在服务器落地的轮次版本为 0");
    assert.equal(conflict.expiresAt, null);

    const replay = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "candidate-b" }, body: candidateBody });
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.data, submitted.data, "同一操作编号重放必须返回原结果");

    const duplicated = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "candidate-b-retry" }, body: candidateBody });
    assert.equal(duplicated.status, 200);
    assert.equal(duplicated.data.data.state, "existing");
    assert.equal(duplicated.data.data.conflictId, conflict.id);
    assert.equal(duplicated.data.data.candidates.length, 2, "重复提交不能产生第三个候选");

    const listed = await e.request("/focus-timers/round-conflicts", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(listed.status, 200);
    assert.equal(listed.data.data.length, 1);
    assert.equal(listed.data.data[0].id, conflict.id);

    const detail = await e.request(`/focus-timers/round-conflicts/${conflict.id}`, { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.data.revision, 1);
    assert.deepEqual(detail.data.data.candidates.map((item) => [item.id, item.revision]), [["server", 1], [conflict.candidates[1].id, 0]]);

    const localCandidate = conflict.candidates[1].id;
    const resolvePath = `/focus-timers/round-conflicts/${conflict.id}/resolve`;
    const staleConflict = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-stale-conflict" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 2, baseRounds: { server: 1, [localCandidate]: 0 } } });
    assert.equal(staleConflict.status, 409);
    assert.equal(staleConflict.data.code, "CONFLICT_STATE_CHANGED");
    const staleRounds = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-stale-rounds" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 7 } } });
    assert.equal(staleRounds.status, 409);
    assert.equal(staleRounds.data.code, "CONFLICT_STATE_CHANGED");
    const missingRounds = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-missing-rounds" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1 } } });
    assert.equal(missingRounds.status, 409);
    const unknownRound = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-unknown-round" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 0, ghost: 0 } } });
    assert.equal(unknownRound.status, 422);

    const untouched = await e.request("/sync/snapshot", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(untouched.data.data.timer.id, "round-a");
    assert.equal(untouched.data.data.timer.status, "running");
    assert.equal(untouched.data.data.sessions.length, 0, "校验失败不能有部分写入");
    const stillOpen = await e.request(`/focus-timers/round-conflicts/${conflict.id}`, { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(stillOpen.data.data.state, "open");

    const resolved = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-winner-b" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 0 } } });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
    assert.equal(resolved.data.data.winner.id, "round-b");
    assert.equal(resolved.data.data.winner.status, "running");
    assert.equal(resolved.data.data.loser.id, "round-a");
    assert.equal(resolved.data.data.loser.status, "ended");
    assert.equal(resolved.data.data.loser.deadlineAt, null);
    assert.ok(Math.abs(resolved.data.data.loser.remainingSeconds - 600) <= 2, "落败轮按结束时刻推算剩余时长");
    assert.equal(resolved.data.data.session.id, "round-a");
    assert.ok(Math.abs(resolved.data.data.session.minutes - 15) <= 0.1, "落败轮按实际专注时长记账");
    assert.equal(resolved.data.data.session.date, shanghaiDate());
    assert.equal(resolved.data.data.conflict.state, "resolved");
    assert.ok(resolved.data.data.conflict.expiresAt);

    const sessions = await e.request("/focus-sessions", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(sessions.data.data.length, 1, "落败轮只能产生一条专注记录");
    const current = await e.request("/focus-timers/current", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(current.data.data.id, "round-b");
    assert.equal(current.data.data.status, "running");

    const replayResolve = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-winner-b" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 0 } } });
    assert.equal(replayResolve.status, 200);
    assert.deepEqual(replayResolve.data, resolved.data, "重复 resolve 使用原操作编号时幂等");
    const secondResolve = await e.request(resolvePath, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-again" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 0 } } });
    assert.equal(secondResolve.status, 409, "换用新操作编号重复 resolve 必须明确拒绝");
    assert.equal(secondResolve.data.code, "CONFLICT_ALREADY_RESOLVED");
    assert.equal((await e.request("/focus-sessions", { cookie: a, headers: { "X-Account-Id": account } })).data.data.length, 1);

    const closed = await e.request(`/focus-timers/round-conflicts/${conflict.id}`, { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(closed.status, 200);
    assert.equal(closed.data.data.state, "resolved");
    assert.equal(closed.data.data.selectedCandidate, localCandidate);
    assert.equal(closed.data.data.candidates.length, 2);
    const resolvedList = await e.request("/focus-timers/round-conflicts", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(resolvedList.data.data.length, 1, "已解决的冲突在 30 天内仍可查看");

    const changes = await e.request("/sync/changes?cursor=0", { cookie: a, headers: { "X-Account-Id": account } });
    const timerEvents = changes.data.data.filter((event) => event.entity === "timers");
    assert.ok(timerEvents.some((event) => event.id === "round-a" && event.data.status === "ended"));
    assert.ok(timerEvents.some((event) => event.id === "round-b" && event.data.status === "running"));
    assert.ok(changes.data.data.some((event) => event.entity === "timer-conflicts" && event.data.state === "resolved"), "胜负都要进入事件流");
    assert.ok(changes.data.data.some((event) => event.entity === "sessions" && event.id === "round-a"));
  } finally {
    await e.dispose();
  }
});

test("choosing the server round settles the local paused round at its own duration", async () => {
  const e = await environment();
  try {
    const { account, a, b, headers } = await twoDevices(e, "round_server_win");
    const started = await startRound(e, a, headers, round("keep-a", { remainingSeconds: 900, deadlineAt: iso(900000) }), "keep-a");
    assert.equal(started.status, 201);
    assert.equal((await startRound(e, b, headers, round("drop-b"), "drop-b")).status, 409);
    const paused = round("drop-b", { status: "paused", remainingSeconds: 900, deadlineAt: null });
    const submitted = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "candidate-drop-b" }, body: { data: { ...paused, clientModifiedAt: iso(-120000), deviceId: "device-b" } } });
    assert.equal(submitted.status, 201);
    const conflict = submitted.data.data, localCandidate = conflict.candidates[1].id;
    const resolved = await e.request(`/focus-timers/round-conflicts/${conflict.id}/resolve`, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-server-win" }, body: { selectedCandidateId: "server", baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 0 } } });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
    assert.equal(resolved.data.data.winner.id, "keep-a");
    assert.equal(resolved.data.data.loser.id, "drop-b");
    assert.equal(resolved.data.data.loser.status, "ended");
    assert.equal(resolved.data.data.loser.remainingSeconds, 900);
    assert.equal(resolved.data.data.session.id, "drop-b");
    assert.equal(resolved.data.data.session.minutes, 10, "暂停中的落败轮按已投入的 600 秒记账");
    const sessions = await e.request("/focus-sessions", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(sessions.data.data.length, 1);
    assert.equal(sessions.data.data[0].minutes, 10);
    const kept = await e.request("/focus-timers/current", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(kept.data.data.id, "keep-a");
    assert.equal(kept.data.data.revision, 1, "保持的活动轮不因选择而被重置状态");
  } finally {
    await e.dispose();
  }
});

test("a finished winner is rejected and a terminal loser keeps its single record", async () => {
  const e = await environment();
  try {
    const { account, a, b, headers } = await twoDevices(e, "round_finished");
    const started = await startRound(e, a, headers, round("done-a", { remainingSeconds: 1500, deadlineAt: iso(1500000) }), "done-a");
    assert.equal(started.status, 201);
    assert.equal((await startRound(e, b, headers, round("live-b"), "live-b")).status, 409);
    const submitted = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "candidate-live-b" }, body: { data: { ...round("live-b"), clientModifiedAt: iso(-30000), deviceId: "device-b" } } });
    const conflict = submitted.data.data, localCandidate = conflict.candidates[1].id;
    const finished = await e.request("/focus-timers/done-a", { method: "PATCH", cookie: a, headers: { ...headers, "Idempotency-Key": "finish-a", "If-Match": started.etag }, body: { action: "complete", clientOccurredAt: iso(-1000) } });
    assert.equal(finished.status, 200, JSON.stringify(finished.data));
    const sessionsAfterFinish = await e.request("/focus-sessions", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(sessionsAfterFinish.data.data.length, 1);

    const staleRounds = await e.request(`/focus-timers/round-conflicts/${conflict.id}/resolve`, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-old-base" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 1, [localCandidate]: 0 } } });
    assert.equal(staleRounds.status, 409, "服务器轮次版本变化后旧选择必须被拒绝");

    const detail = await e.request(`/focus-timers/round-conflicts/${conflict.id}`, { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(detail.data.data.candidates[0].revision, 2);
    assert.equal(detail.data.data.candidates[0].round.status, "completed");
    const terminalWinner = await e.request(`/focus-timers/round-conflicts/${conflict.id}/resolve`, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-finished" }, body: { selectedCandidateId: "server", baseConflictRevision: 1, baseRounds: { server: 2, [localCandidate]: 0 } } });
    assert.equal(terminalWinner.status, 422);
    assert.equal(terminalWinner.data.code, "WINNER_TIMER_FINISHED");
    assert.equal((await e.request(`/focus-timers/round-conflicts/${conflict.id}`, { cookie: a, headers: { "X-Account-Id": account } })).data.data.state, "open");

    const resolved = await e.request(`/focus-timers/round-conflicts/${conflict.id}/resolve`, { method: "POST", cookie: b, headers: { ...headers, "Idempotency-Key": "resolve-live-b" }, body: { selectedCandidateId: localCandidate, baseConflictRevision: 1, baseRounds: { server: 2, [localCandidate]: 0 } } });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
    assert.equal(resolved.data.data.winner.id, "live-b");
    assert.equal(resolved.data.data.loser.id, "done-a");
    assert.equal(resolved.data.data.loser.status, "completed", "已完成的落败轮不被改写状态");
    assert.equal(resolved.data.data.session.id, "done-a");
    const sessions = await e.request("/focus-sessions", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(sessions.data.data.length, 1, "已完成轮次已有记录时不得重复写入");
    const current = await e.request("/focus-timers/current", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(current.data.data.id, "live-b");
  } finally {
    await e.dispose();
  }
});

test("candidate submission without an active round creates it once and is scoped to the account", async () => {
  const e = await environment();
  try {
    const { account, epoch, a, headers } = await twoDevices(e, "round_solo");
    const other = await e.request("/auth/register", { method: "POST", body: { username: "round_other", password: "long-password-round" } });
    const candidate = { data: { ...round("solo-round"), clientModifiedAt: iso(-10000), deviceId: "device-a" } };
    const created = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: a, headers: { ...headers, "Idempotency-Key": "solo-candidate" }, body: candidate });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.data.state, "created");
    assert.equal(created.data.data.timer.id, "solo-round");
    assert.equal(created.data.data.timer.status, "running");
    const again = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: a, headers: { ...headers, "Idempotency-Key": "solo-candidate-2" }, body: candidate });
    assert.equal(again.status, 200);
    assert.equal(again.data.data.state, "existing");
    assert.equal(again.data.data.timer.id, "solo-round");
    assert.equal((await e.request("/focus-timers/current", { cookie: a, headers: { "X-Account-Id": account } })).data.data.id, "solo-round");

    const otherAccount = other.data.data.account.id;
    const otherList = await e.request("/focus-timers/round-conflicts", { cookie: other.cookie, headers: { "X-Account-Id": otherAccount } });
    assert.deepEqual(otherList.data.data, []);
    const hidden = await e.request("/focus-timers/round-conflicts/missing", { cookie: a, headers: { "X-Account-Id": account } });
    assert.equal(hidden.status, 404);

    const reset = await e.request("/data/clear", { method: "POST", cookie: a, headers: { ...headers, "Idempotency-Key": "clear-round" }, body: { expectedDataRevision: (await e.request("/sync/snapshot", { cookie: a, headers: { "X-Account-Id": account } })).data.meta.dataRevision } });
    assert.equal(reset.status, 200);
    assert.notEqual((await e.request("/sync/snapshot", { cookie: a, headers: { "X-Account-Id": account } })).data.meta.dataEpoch, epoch);
    const staleEpoch = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie: a, headers: { ...headers, "Idempotency-Key": "stale-epoch-candidate" }, body: { data: { ...round("stale-round"), clientModifiedAt: iso(-1000), deviceId: "device-a" } } });
    assert.equal(staleEpoch.status, 409);
    assert.equal(staleEpoch.data.code, "DATA_EPOCH_MISMATCH");
    assert.equal((await e.request("/focus-timers/current", { cookie: a, headers: { "X-Account-Id": account } })).data.data, null, "旧代次请求不能留下任何计时");
    assert.equal((await e.request("/focus-sessions", { cookie: a, headers: { "X-Account-Id": account } })).data.data.length, 0);
  } finally {
    await e.dispose();
  }
});

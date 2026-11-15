<script setup>
import { computed, ref } from "vue";
import BaseModal from "../ui/BaseModal.vue";
import { useStudyStore } from "../../stores/study.js";

const emit = defineEmits(["close"]);
const props = defineProps({ initialAction: { type: String, default: "accounts" }, token: { type: String, default: "" } });
const store = useStudyStore();
const { ui, notify } = store;
const mode = ref(props.initialAction);
const username = ref("");
const password = ref("");
const email = ref("");
const code = ref("");
const confirmation = ref("");
const verificationAccount = ref("");
const joinCode = ref("");
const conflicts = ref([]);
const conflict = ref(null);
const selectedCandidate = ref("");
const roundConflicts = ref([]);
const roundConflict = ref(null);
const selectedRound = ref("");
const busy = ref(false);
const error = ref("");
const lastLogout = ref(null);
const accounts = computed(() => ui.accounts || []);
const selectedConflictCandidate = computed(() => (conflict.value?.candidates || []).find((item) => item.id === selectedCandidate.value) || null);
const active = computed(() => ui.activeAccount || null);
const connection = computed(() => ui.timerConnection || null);
const pendingLogouts = computed(() => ui.pendingLogouts || []);
const timerOutcomeLabel = (value) =>
  ({ none: "无需处理计时", continued: "由其他设备继续计时", ended: "计时已结束并记录实际时长", pending: "计时待确认（不会自动结束）" }[value] || "计时待确认（不会自动结束）");
const authorizationLabel = (value) => (value === "revoked" ? "设备授权已撤销" : "设备授权待联网撤销");
const localLabel = (cleared) => (cleared ? "本机数据已清理" : "本机数据清理待完成");

async function request(path, body, targetAccount = active.value?.id) {
  const response = await fetch(`/api/v1${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(targetAccount ? { "X-Account-Id": targetAccount } : {}) },
    body: JSON.stringify(body),
  });
  const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.detail || payload.message || "操作未完成，请稍后重试。");
  return payload.data || payload;
}
async function run(action) {
  busy.value = true;
  error.value = "";
  try { await action(); } catch (e) { error.value = e.message || "操作未完成，请检查网络。"; }
  finally { busy.value = false; }
}
async function authenticate() {
  await run(async () => {
    const data = await request(`/auth/${mode.value === "register" ? "register" : "login"}`, {
      username: username.value.trim(), password: password.value,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (!data.account?.id) throw new Error("登录结果不完整，请重试。");
    await store.cacheAccount({ ...data.account, grantId: data.grantId });
    await store.switchAccount(data.account.id);
    password.value = "";
    notify("账号已登录");
    mode.value = "accounts";
  });
}
async function switchTo(account) {
  await run(async () => {
    await store.switchAccount(account?.id || null, account || null);
    emit("close");
  });
}
function downloadPendingBackup() {
  const url = URL.createObjectURL(new Blob([store.exportData()], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `StudySteady-backup-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify("备份已导出，请妥善保存。");
}
async function downloadBlockedBackup() {
  await run(async () => {
    const data = await store.exportPendingBackup();
    const url = URL.createObjectURL(new Blob([data], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `StudySteady-local-backup-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("本机数据备份已导出，请妥善保存。");
  });
}
async function downloadTimerBackup() {
  await run(async () => {
    const data = await store.exportPendingTimerBackup();
    const url = URL.createObjectURL(new Blob([data], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `StudySteady-pending-timer-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("计时和待同步修改已导出，请妥善保存。");
  });
}
async function logout(discardPending = false) {
  await run(async () => {
    if (!active.value?.id || !active.value?.grantId) throw new Error("当前账号授权信息不可用，请联网后重试。");
    if (ui.pendingCount && !discardPending) throw new Error("还有未同步的修改，请先同步或选择放弃。");
    if (typeof store.logoutAccount !== "function") throw new Error("安全退出暂不可用；请先保留本机数据并稍后重试。");
    const outcome = await store.logoutAccount({ discardPending });
    lastLogout.value = outcome || null;
    // 授权、本机清理和计时是三种独立结果，不能因为其中一种待处理而谎报其它已完成。
    notify([authorizationLabel(outcome?.authorization), localLabel(outcome?.localCleared), timerOutcomeLabel(outcome?.timerOutcome)].join("；"));
    mode.value = "accounts";
  });
}
async function retryLogout(item) {
  await run(async () => {
    if (typeof store.retryLogoutOperation !== "function") throw new Error("当前版本暂不能重试退出操作。");
    const data = await store.retryLogoutOperation(item.grantId);
    lastLogout.value = { authorization: data?.revoked === false ? "pending" : "revoked", localCleared: true, timerOutcome: data?.timerOutcome || "pending" };
    notify([authorizationLabel(lastLogout.value.authorization), localLabel(true), timerOutcomeLabel(lastLogout.value.timerOutcome)].join("；"));
  });
}
async function retryAllLogouts() {
  await run(async () => {
    if (typeof store.refreshPendingLogouts !== "function") throw new Error("当前版本暂不能检查退出操作。");
    for (const item of pendingLogouts.value) {
      try {
        if (typeof store.retryLogoutOperation === "function") await store.retryLogoutOperation(item.grantId);
      } catch { /* 保留在列表中，稍后可再次重试 */ }
    }
    await store.refreshPendingLogouts();
    notify("已重新检查未完成的退出操作");
  });
}
async function startDemo() {
  await run(async () => {
    const data = await request("/demo/experiences", {});
    const entries = (data.accounts || []).map((entry) => ({ ...entry, experienceId: data.experienceId }));
    for (const entry of entries) await store.cacheAccount(entry);
    await store.refreshAccounts();
    const account = entries[0] || data.account;
    if (!account?.id) throw new Error("演示账号尚未准备好，请重试。");
    await store.switchAccount(account.id, account);
    notify("已进入演示");
    mode.value = "accounts";
  });
}
async function joinDemo() {
  await run(async () => {
    const data = await request("/demo/experiences/join", { code: code.value.trim() });
    const entries = (data.accounts || []).map((entry) => ({ ...entry, experienceId: data.experienceId }));
    for (const entry of entries) await store.cacheAccount(entry);
    await store.refreshAccounts();
    const account = entries[0] || data.account;
    if (account?.id) await store.switchAccount(account.id, account);
    notify("已加入演示");
    mode.value = "accounts";
  });
}
async function loadConflicts() {
  await run(async () => {
    const response = await fetch("/api/v1/sync/conflicts", { credentials: "same-origin", headers: { "X-Account-Id": active.value.id } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.detail || "无法读取冲突，请检查网络。");
    conflicts.value = (body.data || []).filter((item) => item.state === "open" || (item.state === "resolved" && item.resolvedAt && Date.parse(item.resolvedAt) + 30 * 86400000 > Date.now()));
    conflict.value = null;
    mode.value = "conflicts";
  });
}
async function openConflict(item) {
  await run(async () => {
    const response = await fetch(`/api/v1/sync/conflicts/${encodeURIComponent(item.id)}`, { credentials: "same-origin", headers: { "X-Account-Id": active.value.id } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.detail || "无法读取冲突详情。");
    conflict.value = body.data;
    selectedCandidate.value = "";
  });
}
async function resolveConflict() {
  await run(async () => {
    if (!selectedCandidate.value) throw new Error("请选择一个版本。");
    if (typeof store.resolveConflict !== "function") throw new Error("当前版本暂不能处理冲突；本机修改仍然保留。");
    await store.resolveConflict(conflict.value.id, selectedCandidate.value, conflict.value.current?.revision, conflict.value.revision);
    notify("冲突已处理");
    await loadConflicts();
  });
}
async function recoverConflict() {
  await run(async () => {
    if (!selectedCandidate.value) throw new Error("请选择要恢复的版本。");
    if (typeof store.recoverConflict !== "function") throw new Error("当前版本暂不能恢复冲突版本，请稍后重试。");
    await store.recoverConflict(conflict.value.id, selectedCandidate.value, conflict.value.current?.revision, conflict.value.revision);
    notify("所选版本已恢复为一条新修改");
    await loadConflicts();
  });
}
function conflictEntityLabel(item) {
  return item?.entity === "tasks" ? "任务" : item?.entity === "projects" ? "项目" : "学习数据";
}
function conflictTitle(item) {
  const candidates = item?.candidates || [];
  const server = candidates.find((candidate) => candidate.id === "server") || candidates[0];
  return server?.data?.title || server?.data?.name || item?.entityId || "未命名对象";
}
function roundStateLabel(round) {
  return { running: "进行中", paused: "已暂停", completed: "已完成", ended: "已提前结束", cancelled: "已取消" }[round?.status] || "状态未知";
}
function roundClock(round) {
  const duration = Number(round?.durationSeconds) || 0;
  let remaining = Number.isInteger(round?.remainingSeconds) ? round.remainingSeconds : duration;
  if (round?.status === "running" && round.deadlineAt) {
    const deadline = Date.parse(round.deadlineAt);
    if (Number.isFinite(deadline)) remaining = Math.min(duration, Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
  }
  const spent = Math.max(0, duration - remaining);
  return `已专注 ${Math.floor(spent / 60)} 分 ${String(spent % 60).padStart(2, "0")} 秒 · 剩余 ${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
}
async function loadRoundConflicts() {
  await run(async () => {
    roundConflict.value = null;
    selectedRound.value = "";
    roundConflicts.value = await store.listRoundConflicts();
    mode.value = "round-conflicts";
  });
}
async function openRoundConflict(item) {
  await run(async () => {
    roundConflict.value = await store.getRoundConflict(item.id);
    selectedRound.value = "";
  });
}
async function resolveRound() {
  await run(async () => {
    if (!selectedRound.value) throw new Error("请选择要保留的一轮计时。");
    if (typeof store.resolveRoundConflict !== "function") throw new Error("当前版本暂不能处理计时轮次冲突；本机计时仍然保留。");
    const target = roundConflict.value;
    const baseRounds = Object.fromEntries((target.candidates || []).map((candidate) => [candidate.id, candidate.revision]));
    try {
      await store.resolveRoundConflict(target.id, selectedRound.value, target.revision, baseRounds);
    } catch (error) {
      if (error.status === 409) {
        // 冲突或某一轮期间变化：刷新候选并要求重新选择，绝不按旧版本落地。
        const refreshed = await store.getRoundConflict(target.id).catch(() => null);
        if (refreshed) { roundConflict.value = refreshed; selectedRound.value = ""; }
        else { roundConflicts.value = await store.listRoundConflicts(); roundConflict.value = null; }
        throw new Error("计时冲突或计时段已变化，已刷新候选，请重新选择。");
      }
      throw error;
    }
    notify("已保留所选计时轮次；落败轮已按实际专注时长记录");
    roundConflict.value = null;
    mode.value = "accounts";
  });
}
async function resetPassword() {
  await run(async () => {
    await request("/auth/password/reset-requests", { username: username.value.trim() });
    notify("如账号已绑定邮箱，找回邮件将发送至该邮箱。");
    mode.value = "login";
  });
}
async function bindEmail() {
  await run(async () => {
    await request("/auth/email/bind-requests", { email: email.value.trim(), password: password.value });
    password.value = "";
    notify("验证邮件已发送，请查收。");
  });
}
async function finishEmailAction() {
  await run(async () => {
    if (mode.value === "verify") {
      const accountId = verificationAccount.value || active.value?.id;
      if (!accountId) throw new Error("请先登录要绑定邮箱的账号，再重新打开验证链接。");
      await request("/auth/email/confirm", { token: props.token }, accountId);
      notify("邮箱已验证");
    } else {
      if (password.value !== confirmation.value) throw new Error("两次输入的密码不一致。");
      await request("/auth/password/reset", { token: props.token, password: password.value }, null);
      password.value = "";
      confirmation.value = "";
      notify("密码已重设，请重新登录。");
    }
    emit("close");
  });
}
async function createJoinCode() {
  await run(async () => {
    const instanceId = active.value?.experienceId;
    if (!instanceId) throw new Error("当前演示实例信息不可用。");
    const data = await request(`/demo/experiences/${encodeURIComponent(instanceId)}/join-codes`, {});
    if (!data.code) throw new Error("体验码尚未生成，请重试。");
    joinCode.value = data.code;
    mode.value = "show-code";
  });
}
</script>

<template>
  <BaseModal title="账号与学习空间" description="在这台设备上切换学习空间。" @close="!busy && emit('close')">
    <p v-if="error" role="alert" class="account-error">{{ error }}</p>
    <template v-if="mode === 'accounts'">
      <p class="muted account-note">当前：{{ active?.username || '游客' }} · {{ ui.syncStatus || '仅本机' }}<span v-if="ui.pendingCount"> · {{ ui.pendingCount }} 项待同步</span></p>
      <p v-if="ui.syncError && ['需要处理本机修改', '有冲突待处理', '有删除待确认'].includes(ui.syncStatus)" class="account-error" role="status">{{ ui.syncError }}</p>
      <div v-if="active && connection" class="account-notice" role="status">
        <p v-if="connection.state === 'pending'"><strong>计时待确认：</strong>本轮专注所在设备已失联。计时不会被自动结束，也不会按最后心跳时间记账；重新连接后会自动核对。</p>
        <p v-else-if="connection.state === 'live' && connection.activeDevices > 1"><strong>另一台设备在线：</strong>正在接续本轮专注；在本机结束或关闭前，计时会继续。</p>
        <p v-else-if="connection.state === 'live'"><strong>计时已连接。</strong>最近一次心跳 {{ connection.lastSeenAt ? new Date(connection.lastSeenAt).toLocaleString('zh-CN') : '刚刚' }}。</p>
        <p v-else class="muted">当前没有进行中的计时。</p>
      </div>
      <div v-if="pendingLogouts.length" class="account-notice" role="status">
        <p><strong>有 {{ pendingLogouts.length }} 个退出尚未完成。</strong>设备授权或计时处理需要重试；计时待确认不会被自动结束。</p>
        <p v-for="item in pendingLogouts" :key="item.grantId" class="muted">{{ item.accountId === active?.id ? '当前账号' : '已退出账号' }} · {{ authorizationLabel(item.revoked ? 'revoked' : 'pending') }} · {{ timerOutcomeLabel(item.timerOutcome) }}</p>
        <div class="account-actions">
          <button v-for="item in pendingLogouts" :key="'retry-' + item.grantId" class="btn btn-secondary" :disabled="busy" @click="retryLogout(item)">重试撤销</button>
          <button v-if="pendingLogouts.length > 1" class="btn btn-secondary" :disabled="busy" @click="retryAllLogouts">全部重试</button>
        </div>
      </div>
      <div v-if="lastLogout" class="account-notice" role="status">
        <p><strong>上次退出结果：</strong></p>
        <p class="muted">授权：{{ authorizationLabel(lastLogout.authorization) }}</p>
        <p class="muted">本机：{{ localLabel(lastLogout.localCleared) }}</p>
        <p class="muted">计时：{{ timerOutcomeLabel(lastLogout.timerOutcome) }}</p>
      </div>
      <div v-if="ui.stalePendingCount || ui.expiredResultPendingCount" class="account-notice" role="status">
        <p v-if="ui.stalePendingCount">账号数据已被重置，{{ ui.stalePendingCount }} 项本机修改因此无法继续同步。这些修改仍保留在本机，不会自动上传。</p>
        <p v-if="ui.expiredResultPendingCount">{{ ui.expiredResultPendingCount }} 项本机修改的同步结果需要核对；服务器可能已经处理过，应用不会自动重复提交。</p>
        <p>请先导出本机数据并核对，再决定如何处理。</p>
        <button class="btn btn-secondary" :disabled="busy" @click="downloadBlockedBackup">导出本机数据备份</button>
      </div>
      <div v-if="ui.timerRoundPendingCount || ui.roundConflictCount" class="account-notice" role="status">
        <p>两台设备离线时各开启了一轮专注。<template v-if="ui.timerRoundPendingCount">本机这一轮及 {{ ui.timerRoundPendingCount }} 项修改仍保留在此设备，暂时停止上传。</template></p>
        <p>请选择要保留的一轮。落败轮会按实际专注时长记为一条专注记录，已投入的时间不会丢失，也不会重复统计。</p>
        <div class="account-actions">
          <button class="btn btn-primary" :disabled="busy" @click="loadRoundConflicts">处理计时冲突</button>
          <button class="btn btn-secondary" :disabled="busy" @click="downloadTimerBackup">导出计时和待同步修改</button>
        </div>
      </div>
      <div class="account-list" aria-label="学习空间">
        <button class="btn btn-secondary" :disabled="busy" @click="switchTo(null)">游客空间</button>
        <button v-for="account in accounts" :key="account.id" class="btn btn-secondary" :disabled="busy" @click="switchTo(account)">{{ account.username || account.name || '演示账号' }}</button>
      </div>
      <div class="account-actions">
        <button class="btn btn-primary" @click="mode = 'login'">登录</button>
        <button class="btn btn-secondary" @click="mode = 'register'">注册</button>
        <button class="btn btn-secondary" :disabled="busy" @click="startDemo">开始演示</button>
        <button class="btn btn-secondary" @click="mode = 'join'">加入演示</button>
        <button v-if="active?.kind === 'demo'" class="btn btn-secondary" :disabled="busy" @click="createJoinCode">生成体验码</button>
        <button v-if="active" class="btn btn-secondary" :disabled="busy" @click="loadConflicts">查看同步冲突</button>
        <button v-if="active" class="btn btn-secondary" :disabled="busy" @click="loadRoundConflicts">计时轮次冲突</button>
        <button v-if="active && active.kind !== 'demo'" class="btn btn-secondary" @click="mode = 'email'">绑定邮箱</button>
        <button v-if="active" class="btn btn-ghost danger-text" :disabled="busy" @click="mode = 'logout'">退出当前账号</button>
      </div>
      <p class="muted account-note">离线时可切换已保存在本机的账号；共用此设备的人可能看到本机学习内容。</p>
    </template>
    <form v-else-if="mode === 'login' || mode === 'register'" class="account-form" @submit.prevent="authenticate">
      <p v-if="mode === 'register'" class="muted">用户名使用 3–32 位字母、数字或下划线；密码使用 12–128 位字符。</p>
      <label class="field">用户名<input v-model="username" class="input" required :minlength="mode === 'register' ? 3 : undefined" maxlength="32" :pattern="mode === 'register' ? '[A-Za-z0-9_]+' : undefined" autocomplete="username" /></label>
      <label class="field">密码<input v-model="password" class="input" type="password" required :minlength="mode === 'register' ? 12 : undefined" maxlength="128" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" /></label>
      <div class="account-actions"><button class="btn btn-primary" :disabled="busy">{{ mode === 'login' ? '登录' : '注册并登录' }}</button><button type="button" class="btn btn-secondary" @click="mode = 'accounts'">返回</button><button v-if="mode === 'login'" type="button" class="btn btn-ghost" @click="mode = 'forgot'">忘记密码</button></div>
    </form>
    <form v-else-if="mode === 'forgot'" class="account-form" @submit.prevent="resetPassword">
      <p class="muted">需要事先绑定并验证邮箱；未绑定邮箱的账号无法通过邮箱找回。</p>
      <label class="field">用户名<input v-model="username" class="input" required autocomplete="username" /></label>
      <div class="account-actions"><button class="btn btn-primary" :disabled="busy">发送找回邮件</button><button type="button" class="btn btn-secondary" @click="mode = 'login'">返回</button></div>
    </form>
    <form v-else-if="mode === 'email'" class="account-form" @submit.prevent="bindEmail">
      <label class="field">邮箱<input v-model="email" class="input" type="email" required autocomplete="email" /></label>
      <label class="field">当前账号密码<input v-model="password" class="input" type="password" required autocomplete="current-password" /></label>
      <div class="account-actions"><button class="btn btn-primary" :disabled="busy">发送验证邮件</button><button type="button" class="btn btn-secondary" @click="mode = 'accounts'">返回</button></div>
    </form>
    <form v-else-if="mode === 'join'" class="account-form" @submit.prevent="joinDemo">
      <label class="field">体验码<input v-model="code" class="input" required /></label>
      <div class="account-actions"><button class="btn btn-primary" :disabled="busy">加入</button><button type="button" class="btn btn-secondary" @click="mode = 'accounts'">返回</button></div>
    </form>
    <div v-else-if="mode === 'show-code'" class="account-form">
      <p>在另一台设备选择“加入演示”，输入体验码：</p><strong class="join-code">{{ joinCode }}</strong>
      <p class="muted">体验码 10 分钟内有效，成功加入后失效。请只分享给要加入同一演示空间的人。</p>
      <button class="btn btn-secondary" @click="mode = 'accounts'">返回</button>
    </div>
    <div v-else-if="mode === 'conflicts'" class="account-form">
      <template v-if="!conflict">
        <p v-if="!conflicts.length" class="muted">当前没有待处理的冲突或可恢复的版本。</p>
        <p v-else class="muted">已处理的冲突版本保留 30 天，可在此查看和恢复。</p>
        <button v-for="item in conflicts" :key="item.id" class="btn btn-secondary" :disabled="busy" @click="openConflict(item)">{{ conflictEntityLabel(item) }} · {{ conflictTitle(item) }} · {{ item.state === 'open' ? '待处理' : '已处理' }}</button>
        <button class="btn btn-secondary" @click="mode = 'accounts'">返回</button>
      </template>
      <template v-else>
        <p>{{ conflict.state === 'resolved' ? '选择要恢复的版本。恢复会作为一条新修改提交；如果当前数据已变化，需要重新确认。' : '请选择需要保留的版本；数据在此期间发生变化时需要重新选择。' }}</p>
        <p v-if="(conflict.candidates || []).some((item) => item.deleted)" class="muted">本机在离线时删除了这个对象，另一台设备修改了它。保留服务端版本会取消删除并保留关联；确认删除会删除该对象并解除关联，任务与专注记录不会被删除。</p>
        <label v-for="candidate in [...(conflict.candidates || [])].sort((a, b) => String(b.clientModifiedAt || '').localeCompare(String(a.clientModifiedAt || '')))" :key="candidate.id" class="conflict-choice">
          <input v-model="selectedCandidate" type="radio" name="conflict-version" :value="candidate.id" />
          <span><strong>{{ candidate.deleted ? '删除：' + (candidate.data?.title || candidate.data?.name || '未命名对象') : (candidate.data?.title || candidate.data?.name || '学习数据') }}</strong><br /><small>{{ candidate.deviceId || '云端' }} · {{ candidate.clientModifiedAt ? new Date(candidate.clientModifiedAt).toLocaleString('zh-CN') : '时间未知' }}</small><br /><span v-if="candidate.data?.description">{{ candidate.data.description }}</span><span v-if="candidate.data?.dueDate"> · 截止 {{ candidate.data.dueDate }}</span></span>
        </label>
        <div class="account-actions"><button v-if="conflict.state === 'resolved'" class="btn btn-primary" :disabled="busy || !selectedCandidate" @click="recoverConflict">恢复所选版本</button><button v-else class="btn btn-primary" :disabled="busy || !selectedCandidate" @click="resolveConflict">{{ selectedConflictCandidate?.deleted ? '确认删除' : '保留所选版本' }}</button><button class="btn btn-secondary" @click="conflict = null">返回列表</button></div>
      </template>
    </div>
    <div v-else-if="mode === 'round-conflicts'" class="account-form">
      <template v-if="!roundConflict">
        <p v-if="!roundConflicts.length" class="muted">当前没有待处理的计时轮次冲突。</p>
        <template v-else>
          <p class="muted">两台设备离线时各开了一轮专注。请逐条选择要保留的一轮；落败轮会按实际专注时长记为一条专注记录。</p>
          <button v-for="item in roundConflicts" :key="item.id" class="btn btn-secondary" :disabled="busy" @click="openRoundConflict(item)">{{ item.state === 'open' ? '待选择' : '已处理' }} · {{ (item.candidates || []).length }} 轮 · {{ item.createdAt ? new Date(item.createdAt).toLocaleString('zh-CN') : '时间未知' }}</button>
        </template>
        <button class="btn btn-secondary" @click="mode = 'accounts'">返回</button>
      </template>
      <template v-else>
        <p>{{ roundConflict.state === 'open' ? '请选择要保留的一轮计时。' : '这一条计时冲突已经处理完毕。' }}</p>
        <p class="muted">落败轮会按实际专注时长结算并记为一条专注记录：已投入的时间不会丢失，也不会重复统计。</p>
        <label v-for="candidate in roundConflict.candidates" :key="candidate.id" class="conflict-choice">
          <input v-model="selectedRound" type="radio" name="round-candidate" :value="candidate.id" :disabled="roundConflict.state !== 'open'" />
          <span>
            <strong>{{ candidate.id === 'server' ? '云端已有轮次' : `离线设备轮次（${candidate.deviceId === 'web' ? '网页端' : candidate.deviceId || '未知设备'}）` }}</strong>
            <br /><small>{{ candidate.clientModifiedAt ? `本机修改时间 ${new Date(candidate.clientModifiedAt).toLocaleString('zh-CN')}` : '修改时间未知' }} · {{ roundStateLabel(candidate.round) }}</small>
            <br /><small>{{ roundClock(candidate.round) }}</small>
          </span>
        </label>
        <div class="account-actions"><button v-if="roundConflict.state === 'open'" class="btn btn-primary" :disabled="busy || !selectedRound" @click="resolveRound">保留所选轮次</button><button class="btn btn-secondary" @click="roundConflict = null">返回列表</button></div>
      </template>
    </div>
    <form v-else-if="mode === 'verify'" class="account-form" @submit.prevent="finishEmailAction">
      <p>请选择发起绑定的账号，然后完成邮箱验证。</p>
      <label class="field">账号<select v-model="verificationAccount" class="input"><option value="">{{ active?.username || '选择账号' }}</option><option v-for="account in accounts" :key="account.id" :value="account.id">{{ account.username }}</option></select></label>
      <button class="btn btn-primary" :disabled="busy">验证邮箱</button>
    </form>
    <form v-else-if="mode === 'reset'" class="account-form" @submit.prevent="finishEmailAction">
      <label class="field">新密码<input v-model="password" class="input" type="password" minlength="12" maxlength="128" required autocomplete="new-password" /></label>
      <label class="field">确认新密码<input v-model="confirmation" class="input" type="password" minlength="12" maxlength="128" required autocomplete="new-password" /></label>
      <button class="btn btn-primary" :disabled="busy">重设密码</button>
    </form>
    <div v-else-if="mode === 'logout'" class="account-form">
      <p>退出会清除当前账号的本机数据，并撤销此设备的账号授权。其他账号和云端数据会保留。离线时授权撤销将在联网后继续处理。</p>
      <template v-if="ui.pendingCount">
        <p role="alert" class="account-error">还有 {{ ui.pendingCount }} 项修改未同步。可以取消退出并等待同步，也可以先导出备份后放弃这些修改。</p>
        <div class="account-actions"><button class="btn btn-secondary" :disabled="busy" @click="downloadPendingBackup">导出当前账号备份</button><button class="btn danger-button" :disabled="busy" @click="logout(true)">放弃未同步修改并退出</button><button class="btn btn-secondary" :disabled="busy" @click="mode = 'accounts'">取消</button></div>
      </template>
      <div v-else class="account-actions"><button class="btn danger-button" :disabled="busy" @click="logout(false)">退出并清理</button><button class="btn btn-secondary" :disabled="busy" @click="mode = 'accounts'">取消</button></div>
    </div>
  </BaseModal>
</template>

<style scoped>
.account-list,.account-actions { display:flex; flex-wrap:wrap; gap:10px; margin:16px 0; }
.account-form { display:grid; gap:14px; }
.account-error { color:var(--danger, #aa4545); line-height:1.6; }
.account-note { line-height:1.7; font-size:13px; }
.account-notice { padding:12px; border:1px solid var(--border); border-radius:12px; line-height:1.6; }
.account-notice p { margin:0 0 8px; }
.join-code { font-size:24px; letter-spacing:.12em; overflow-wrap:anywhere; }
.conflict-choice { display:flex; gap:10px; align-items:flex-start; padding:12px; border:1px solid var(--border); border-radius:12px; line-height:1.6; overflow-wrap:anywhere; }
</style>

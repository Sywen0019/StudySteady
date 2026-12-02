<script setup>
import { computed, reactive, ref, watch } from "vue";
import {
  UserRound,
  Palette,
  Database,
  Download,
  Upload,
  RotateCcw,
  Trash2,
  Check,
  ShieldCheck,
  ChevronDown,
  HardDrive,
  Leaf,
} from "lucide-vue-next";
import PageHeader from "../components/ui/PageHeader.vue";
import ThemePicker from "../components/settings/ThemePicker.vue";
import BaseModal from "../components/ui/BaseModal.vue";
import { useStudyStore, validateData, mergeBriefData } from "../stores/study.js";
import { readControl, writeControl } from "../stores/localDatabase.js";
import { dateKey } from "../utils/date.js";

const store = useStudyStore();
const { state, ui, notify, confirmAction } = store;
const profile = ref({ name: "", dailyGoal: 120, focusMinutes: 25 });
const fileInput = ref(null);
const showBackupHelp = ref(false);
const importing = ref(false);
const importPreview = ref(null);
const importChoices = reactive({});
const importSettings = ref(false);
const importError = ref("");
const commitRequest = ref(null);
const clearDialog = ref(null);
const clearVisible = ref(false);
const clearBusy = ref(false);
const clearError = ref("");
const clearSteps = ref(null);
const recovery = reactive({ count: 0, items: [], busy: false, message: "", error: "" });
const pendingIsStaleOnly = () =>
  ui.pendingCount > 0 && ui.stalePendingCount >= ui.pendingCount;
const kindLabels = { projects: "项目", tasks: "任务", sessions: "专注记录", timers: "专注计时", settings: "偏好设置" };
const actionLabels = { create: "新建", update: "修改", delete: "删除" };
const recoveryKindText = computed(() => {
  const counts = {};
  for (const item of recovery.items) counts[item.kind] = (counts[item.kind] || 0) + 1;
  return Object.entries(counts).map(([kind, count]) => `${kindLabels[kind] || kind} ${count} 项`).join(" · ");
});
const recoveryActionText = (item) => `${kindLabels[item.kind] || item.kind} · ${actionLabels[item.action] || item.action}`;
async function refreshRecovery() {
  if (!ui.activeAccount || typeof store.getStalePendingSummary !== "function") {
    recovery.count = 0;
    recovery.items = [];
    return;
  }
  try {
    const summary = await store.getStalePendingSummary();
    recovery.count = summary.count || 0;
    recovery.items = summary.items || [];
  } catch {
    recovery.count = 0;
    recovery.items = [];
  }
}
watch(
  () => [ui.activeAccount?.id, ui.stalePendingCount, ui.pendingCount],
  () => { void refreshRecovery(); },
  { immediate: true },
);
watch(
  () => [
    state.settings.name,
    state.settings.dailyGoal,
    state.settings.focusMinutes,
    // 恢复数据后即使这三个设置值未变，也重新同步草稿，清除尚未保存的输入。
    ui.dataRevision,
  ],
  ([name, dailyGoal, focusMinutes]) => {
    profile.value = { name, dailyGoal, focusMinutes };
  },
  { immediate: true },
);
const dataSize = computed(() =>
  (new Blob([store.exportData()]).size / 1024).toFixed(1),
);
async function savePreferences() {
  const name = profile.value.name.trim();
  const dailyGoal = Number(profile.value.dailyGoal);
  const focusMinutes = Number(profile.value.focusMinutes);
  if (!name || name.length > 30)
    return notify("昵称请填写 1–30 个字符", "error");
  if (!Number.isInteger(dailyGoal) || dailyGoal < 15 || dailyGoal > 720)
    return notify("每日目标请设为 15–720 分钟的整数", "error");
  if (!Number.isInteger(focusMinutes) || focusMinutes < 1 || focusMinutes > 120)
    return notify("单次专注请设为 1–120 分钟的整数", "error");
  try {
    await store.updateSettings({ name, dailyGoal, focusMinutes });
    notify("偏好已保存，让学习更适合你");
  } catch (error) { notify(error.message || "保存失败", "error"); }
}
async function setTheme(theme) {
  try { await store.updateSettings({ theme }); }
  catch (error) { notify(error.message || "主题保存失败", "error"); }
}
function downloadJson(text, filename) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function downloadBackup() {
  downloadJson(store.exportData(), `StudySteady-backup-${dateKey()}.json`);
  notify("备份已导出，记得妥善保存");
}
async function previewAccountImport(backup, { recoveryFlow = false } = {}) {
  const accountId = ui.activeAccount?.id;
  if (!accountId) throw new Error("请先登录账号，再预览导入。");
  // 重置后的旧队列永远不会再上传，只允许这条恢复流程在队列非空时预览导入。
  if (ui.pendingCount && !(recoveryFlow && pendingIsStaleOnly())) throw new Error("请先同步待提交的修改，再预览导入。");
  const headers = { "X-Account-Id": accountId };
  const snapshot = await fetch("/api/v1/sync/snapshot", { headers, credentials: "same-origin" });
  if (!snapshot.ok) throw new Error("无法获取云端数据，请检查网络与登录状态。");
  const current = await snapshot.json();
  const response = await fetch("/api/v1/data/import-previews", {
    method: "POST", credentials: "same-origin",
    headers: { ...headers, "Content-Type": "application/json", "X-Data-Epoch": String(current.meta.dataEpoch), "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ backup }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.detail || "无法生成导入预览。");
  if (ui.activeAccount?.id !== accountId) throw new Error("账号已切换，请重新预览。");
  Object.keys(importChoices).forEach((key) => delete importChoices[key]);
  importPreview.value = { ...result.data, epoch: result.meta.dataEpoch, accountId, backup, recovery: recoveryFlow };
  importSettings.value = false;
  importError.value = "";
  commitRequest.value = null;
}
async function previewGuestImport(input) {
  if (typeof store.getGuestImportSnapshot !== "function") throw new Error("游客空间的追加导入暂不可用，请稍后重试。");
  const backup = validateData(input);
  const snapshot = await store.getGuestImportSnapshot();
  if (ui.activeAccount) throw new Error("学习空间已切换，请重新预览。");
  const items = [];
  for (const entity of ["projects", "tasks", "sessions"]) {
    for (const item of backup[entity]) {
      let existing = snapshot.data[entity].find((entry) => entry.id === item.id);
      let classification = "new";
      if (existing) classification = Object.keys(item).every((key) => JSON.stringify(item[key] ?? null) === JSON.stringify(existing[key] ?? null)) ? "identical" : "conflict";
      else if (entity !== "sessions") {
        const field = entity === "projects" ? "name" : "title";
        existing = snapshot.data[entity].find((entry) => entry[field].trim().toLocaleLowerCase() === item[field].trim().toLocaleLowerCase());
        if (existing) classification = "possible_duplicate";
      }
      items.push({ key: `${entity}:${item.id}`, entity, id: item.id, existingId: existing?.id || null, classification });
    }
  }
  Object.keys(importChoices).forEach((key) => delete importChoices[key]);
  importPreview.value = { guest: true, snapshot, backup, items, counts: { projects: backup.projects.length, tasks: backup.tasks.length, sessions: backup.sessions.length } };
  importSettings.value = false;
  importError.value = "";
  commitRequest.value = null;
}
function mergeGuestImport(preview) {
  const result = JSON.parse(JSON.stringify(preview.snapshot.data));
  const mapping = { projects: {}, tasks: {}, sessions: {} };
  for (const entity of ["projects", "tasks", "sessions"]) {
    for (const item of preview.backup[entity]) {
      const info = preview.items.find((entry) => entry.entity === entity && entry.id === item.id);
      const choice = importChoices[info.key] || (info.classification === "new" ? "new" : info.classification === "identical" ? "existing" : "");
      if (choice === "skip") continue;
      if (choice === "existing") { mapping[entity][item.id] = info.existingId; continue; }
      if (!["new", "replace"].includes(choice)) throw new Error("请处理所有重复或冲突项。");
      const id = choice === "replace" ? info.existingId : result[entity].some((entry) => entry.id === item.id) ? crypto.randomUUID() : item.id;
      if (!id) throw new Error("所选目标不存在，请重新预览。");
      const value = { ...item, id };
      if (entity === "tasks" && value.projectId) {
        if (!mapping.projects[value.projectId]) throw new Error("任务所属项目未导入，请调整项目或任务的选择。");
        value.projectId = mapping.projects[value.projectId];
      }
      if (entity === "sessions" && value.taskId) {
        if (!mapping.tasks[value.taskId]) throw new Error("专注记录所属任务未导入，请调整任务或记录的选择。");
        value.taskId = mapping.tasks[value.taskId];
      }
      const index = result[entity].findIndex((entry) => entry.id === id);
      if (index < 0) result[entity].push(value); else result[entity][index] = value;
      mapping[entity][item.id] = id;
    }
  }
  const mergedBrief = mergeBriefData(result.settings.brief, preview.backup.settings.brief, mapping.projects);
  if (importSettings.value) result.settings = { ...preview.backup.settings };
  if (mergedBrief) result.settings.brief = mergedBrief;
  return validateData(result);
}
async function importGuest() {
  importing.value = true;
  try {
    if (typeof store.exportGuestData !== "function") throw new Error("游客数据读取暂不可用，请稍后重试。");
    const backup = await store.exportGuestData();
    await previewAccountImport(typeof backup === "string" ? JSON.parse(backup) : backup);
  } catch (error) { notify(error.message || "无法读取游客数据", "error"); }
  finally { importing.value = false; }
}
async function importBackup(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  importing.value = true;
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error("备份文件不能超过 5 MB");
    const content = await file.text();
    const backup = JSON.parse(content);
    if (ui.activeAccount) {
      await previewAccountImport(backup);
      return;
    }
    await previewGuestImport(backup);
  } catch (error) {
    notify(
      error instanceof SyntaxError
        ? "文件不是有效的 JSON 备份"
        : error.message || "无法读取备份文件",
      "error",
    );
  } finally {
    importing.value = false;
    // 清空文件选择，让下次选择同一个文件时仍能触发 change。
    event.target.value = "";
  }
}
async function commitImport() {
  if (importing.value) return;
  importing.value = true;
  importError.value = "";
  try {
    if (importPreview.value?.guest) {
      if (ui.activeAccount) throw new Error("学习空间已切换，请重新预览。");
      const merged = mergeGuestImport(importPreview.value);
      await store.commitGuestImport(importPreview.value.snapshot.revision, merged);
      importPreview.value = null;
      notify("游客数据已追加导入");
      return;
    }
    if (!importPreview.value || ui.activeAccount?.id !== importPreview.value.accountId) throw new Error("账号已切换，请重新预览。");
    const recoveryFlow = !!importPreview.value.recovery;
    if (ui.pendingCount && !(recoveryFlow && pendingIsStaleOnly())) throw new Error("请先同步待提交的修改，再确认导入。");
    for (const item of importPreview.value.items) {
      if (["conflict", "possible_duplicate"].includes(item.classification) && !importChoices[item.key]) throw new Error("请处理所有重复或冲突项。");
    }
    if (!commitRequest.value) commitRequest.value = { key: crypto.randomUUID(), body: JSON.stringify({ choices: { ...importChoices }, importSettings: importSettings.value }) };
    const response = await fetch(`/api/v1/data/import-previews/${encodeURIComponent(importPreview.value.id)}/commit`, {
      method: "POST", credentials: "same-origin",
      headers: { "X-Account-Id": importPreview.value.accountId, "X-Data-Epoch": String(importPreview.value.epoch), "Idempotency-Key": commitRequest.value.key, "Content-Type": "application/json" },
      body: commitRequest.value.body,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 409 || response.status === 410 || response.status === 422) commitRequest.value = null;
      throw new Error(result.detail || "导入未完成，请重试。");
    }
    if (ui.activeAccount?.id !== importPreview.value.accountId) {
      importPreview.value = null;
      throw new Error("云端导入已完成；账号已切换，请切回原账号同步数据。");
    }
    // 云端已确认导入后才清理重置后遗留的旧队列；失败时本机副本原样保留。
    let cleanupError = "";
    if (recoveryFlow) {
      try { await store.discardStalePending({ reload: false }); }
      catch (error) { cleanupError = error.message || "本机旧队列未清理"; }
    }
    try { await store.reloadCurrentAccount(); }
    catch { throw new Error("云端导入成功，但本机尚未更新；请联网同步后再继续。"); }
    importPreview.value = null;
    notify(cleanupError ? `学习数据已追加导入；${cleanupError}，可在“重置后待处理数据”里再清理` : "学习数据已追加导入");
  } catch (error) {
    if (importPreview.value) importError.value = error.message || "导入未完成";
    else notify(error.message || "导入未完成", "error");
  } finally { importing.value = false; await refreshRecovery(); }
}
function importItemName(item) {
  const value = importPreview.value?.backup?.[item.entity]?.find((entry) => entry.id === item.id);
  return value?.title || value?.name || value?.date || item.id;
}
function restoreDemo() {
  confirmAction({
    title: "重新开始一份演示？",
    description:
      "当前项目、任务和专注记录将被演示数据替换。请先导出需要保留的数据。",
    confirmLabel: "恢复演示数据",
    action: async () => {
      if (ui.activeAccount) {
        if (ui.activeAccount.kind !== "demo") throw new Error("只有演示账号可以恢复演示。");
        if (ui.pendingCount) throw new Error("请先同步待提交的修改，再恢复演示。");
        const headers = { "X-Account-Id": ui.activeAccount.id };
        const snapshot = await fetch("/api/v1/sync/snapshot", { headers, credentials: "same-origin" });
        if (!snapshot.ok) throw new Error("无法获取演示数据，请检查网络。");
        const current = await snapshot.json();
        const response = await fetch("/api/v1/demo/restore", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json", "X-Data-Epoch": String(current.meta.dataEpoch), "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ expectedDataRevision: current.meta.dataRevision }) });
        if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.detail || "演示恢复失败。"); }
        try { await store.reloadCurrentAccount(); }
        catch { throw new Error("云端演示已恢复，但本机尚未更新；请联网同步。"); }
      } else await store.resetDemo();
      notify("演示数据已恢复");
    },
  });
}
// 重置后的旧代次队列只能导出、作为新数据重新导入或由用户明确放弃；导出/导入失败都不删除队列。
async function exportRecoveryBackup() {
  if (recovery.busy) return;
  recovery.busy = true;
  recovery.message = "";
  recovery.error = "";
  try {
    const text = await store.exportPendingBackup();
    if (!text) throw new Error("无法读取本机待处理内容");
    downloadJson(text, `StudySteady-pending-backup-${dateKey()}.json`);
    recovery.message = "已导出备份文件；本机待处理副本仍然保留，确认导入成功后再清理。";
  } catch (error) {
    recovery.error = `导出失败，本机副本仍保留：${error.message || "无法读取本机待处理内容"}`;
  } finally {
    recovery.busy = false;
  }
}
async function importRecovery() {
  if (recovery.busy) return;
  recovery.busy = true;
  recovery.message = "";
  recovery.error = "";
  try {
    const text = await store.exportPendingBackup();
    await previewAccountImport(JSON.parse(text), { recoveryFlow: true });
    recovery.message = "已生成导入预览；确认后才会写入当前账号，取消或失败都不会删除本机副本。";
  } catch (error) {
    recovery.error = `导入预览失败，本机副本仍保留：${error.message || "无法预览导入"}`;
  } finally {
    recovery.busy = false;
    await refreshRecovery();
  }
}
function discardRecovery() {
  confirmAction({
    title: "放弃本机旧副本？",
    description:
      "这些修改属于账号重置前的旧数据代次，无法再同步到云端。放弃后它们会从本机删除，本机改用当前账号的最新数据。建议先导出备份。",
    confirmLabel: "放弃并清理",
    action: async () => {
      recovery.busy = true;
      recovery.message = "";
      recovery.error = "";
      try {
        const result = await store.discardStalePending();
        recovery.message = `已放弃 ${result.removed} 项本机旧副本${result.refreshed ? "，并已刷新为当前账号的数据" : ""}。`;
      } catch (error) {
        recovery.error = `放弃失败，本机副本仍保留：${error.message || "无法清理本机副本"}`;
        throw error;
      } finally {
        recovery.busy = false;
        await refreshRecovery();
      }
    },
  });
}
const clearControlKey = (id) => `pendingAccountClear:${id}`;
async function clearAccount(dialog) {
  const account = dialog.account;
  if (ui.activeAccount?.id !== account.id) throw new Error("账号已切换，请切回原账号处理。");
  let pending = await readControl(clearControlKey(account.id));
  if (!pending) {
    if (ui.pendingCount) throw new Error("请先同步或备份待同步的修改，再清空账号数据。");
    const snapshot = await fetch("/api/v1/sync/snapshot", { headers: { "X-Account-Id": account.id }, credentials: "same-origin" });
    if (!snapshot.ok) throw new Error("无法获取云端数据版本，请检查网络和账号状态。");
    const current = await snapshot.json();
    if (ui.activeAccount?.id !== account.id) throw new Error("账号已切换，请重新确认。");
    pending = { accountId: account.id, epoch: String(current.meta.dataEpoch), key: crypto.randomUUID(), body: JSON.stringify({ expectedDataRevision: current.meta.dataRevision }), clearLocal: dialog.clearLocal, cloudCleared: false };
    // Persist the exact request before sending it, so an unknown response is never retried as a new clear.
    await writeControl(clearControlKey(account.id), pending);
  }
  dialog.requestStored = true;
  if (pending.cloudCleared) { dialog.cloudCleared = true; return; }
  const response = await fetch("/api/v1/data/clear", {
    method: "POST", credentials: "same-origin",
    headers: { "X-Account-Id": account.id, "Content-Type": "application/json", "X-Data-Epoch": pending.epoch, "Idempotency-Key": pending.key },
    body: pending.body,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && ["DATA_EPOCH_MISMATCH", "DATA_VERSION_MISMATCH"].includes(body.code)) {
      await writeControl(clearControlKey(account.id), undefined);
      dialog.requestStored = false;
    }
    throw new Error(body.detail || "清空未完成，账号数据未确认更改。");
  }
  await writeControl(clearControlKey(account.id), { ...pending, cloudCleared: true });
  dialog.cloudCleared = true;
}
async function confirmClearAccount() {
  if (clearBusy.value || !clearDialog.value) return;
  clearBusy.value = true;
  clearError.value = "";
  const dialog = clearDialog.value;
  // 云端清空和本机清理是两件事：分别记录结果，不能合并成一句“已完成”。
  const steps = { cloud: "pending", local: "pending" };
  clearSteps.value = steps;
  try {
    if (!dialog.cloudCleared) await clearAccount(dialog);
    steps.cloud = "done";
    if (dialog.clearLocal) {
      if (ui.pendingCount) throw new Error(`本机还有 ${ui.pendingCount} 项待处理副本，未清理；请先导出备份，或在“重置后待处理数据”里处理`);
      if (typeof store.clearAccountLocalCache !== "function") throw new Error("本机缓存清理暂不可用，请稍后重试");
      await store.clearAccountLocalCache(dialog.account.id);
      steps.local = "done";
    } else if (ui.activeAccount?.id === dialog.account.id) {
      await store.reloadCurrentAccount();
      steps.local = "skipped";
    } else throw new Error("请切回原账号完成本机更新");
    await writeControl(clearControlKey(dialog.account.id), undefined);
    clearDialog.value = null;
    clearVisible.value = false;
    clearSteps.value = null;
    notify(dialog.clearLocal ? "云端已清空，本机缓存也已清理（登录授权保留）" : "云端已清空，本机已更新为空数据");
    await refreshRecovery();
  } catch (error) {
    if (steps.cloud === "done" && steps.local === "pending") steps.local = "failed";
    const localText = steps.local === "done" ? "缓存已清理（保留登录授权）" : steps.local === "skipped" ? "已更新为本机快照" : "未清理";
    clearError.value = steps.cloud === "done"
      ? `云端：已清空；本机：${localText}（${error.message || "本机处理未完成"}）。重试只会处理本机数据。`
      : (error.message || "清空未完成，请重试。");
  } finally { clearBusy.value = false; }
}
async function clearAll() {
  if (ui.activeAccount) {
    clearError.value = "";
    const account = { ...ui.activeAccount };
    try {
      const pending = await readControl(clearControlKey(account.id));
      if (ui.activeAccount?.id !== account.id) throw new Error("账号已切换，请重新操作。");
      if (!clearDialog.value || clearDialog.value.account.id !== account.id) clearDialog.value = { account, clearLocal: !!pending?.clearLocal, cloudCleared: !!pending?.cloudCleared, requestStored: !!pending };
      if (pending && !pending.cloudCleared) clearError.value = "上次清空结果待确认，重试将使用原请求。";
      clearSteps.value = null;
      clearVisible.value = true;
    } catch (error) { notify(error.message || "无法读取清空状态", "error"); }
    return;
  }
  confirmAction({
    title: "清空所有学习数据？",
    description: "游客空间的项目、任务和专注记录将被移除，偏好设置保留。请先导出需要保留的数据。",
    confirmLabel: "清空数据",
    action: async () => {
      await store.clearData();
      notify("数据已清空，新的篇章由你开始");
    },
  });
}
</script>

<template>
  <div class="settings-page">
    <BaseModal v-if="clearDialog && clearVisible" title="清空账号学习数据？" description="此操作会清空云端及其他设备的项目、任务和专注记录，偏好设置保留。请先同步并导出需要保留的数据。" @close="!clearBusy && (clearVisible = false)">
      <p>当前账号：{{ clearDialog.account.username }}</p>
      <label><input v-model="clearDialog.clearLocal" type="checkbox" :disabled="clearBusy || clearDialog.requestStored" /> 并清除本机缓存（保留登录授权）</label>
      <ul v-if="clearSteps && (clearSteps.cloud === 'done' || clearSteps.local === 'done')" class="clear-steps" role="status">
        <li>云端：{{ clearSteps.cloud === "done" ? "已清空" : clearSteps.cloud === "failed" ? "未清空" : "处理中" }}</li>
        <li v-if="clearDialog.clearLocal">本机缓存：{{ clearSteps.local === "done" ? "已清理（保留登录授权）" : clearSteps.local === "skipped" ? "未勾选，无需清理" : "未清理，可重试本机处理" }}</li>
      </ul>
      <p v-if="clearError" role="alert" class="import-error">{{ clearError }}</p>
      <template #footer><button class="btn btn-secondary" :disabled="clearBusy" @click="clearVisible = false">{{ clearDialog.cloudCleared ? '稍后处理' : '取消' }}</button><button class="btn danger-button" :disabled="clearBusy" @click="confirmClearAccount">{{ clearDialog.cloudCleared ? '重试本机处理' : '确认清空' }}</button></template>
    </BaseModal>
    <BaseModal v-if="importPreview" title="预览导入数据" description="导入会追加合并，不会整体替换当前学习空间。" wide @close="!importing && (importPreview = null)">
      <p>项目 {{ importPreview.counts.projects }} · 任务 {{ importPreview.counts.tasks }} · 专注记录 {{ importPreview.counts.sessions }}</p>
      <p v-if="importError" role="alert" class="import-error">{{ importError }}</p>
      <div class="import-list">
        <div v-for="item in importPreview.items" :key="item.key" class="import-item">
          <span><strong>{{ importItemName(item) }}</strong> <small>（{{ item.entity === 'tasks' ? '任务' : item.entity === 'projects' ? '项目' : '专注记录' }} · {{ { new: '新增', identical: '相同，默认跳过', conflict: '编号冲突', possible_duplicate: '疑似重复' }[item.classification] }}）</small></span>
          <select v-if="item.classification === 'conflict' || item.classification === 'possible_duplicate'" v-model="importChoices[item.key]" class="input" :aria-label="`处理 ${importItemName(item)}`" :disabled="!!commitRequest">
            <option value="">请选择处理方式</option><option value="existing">保留已有内容</option><option value="replace">采用导入内容</option><option value="new">另存为新项</option><option value="skip">跳过</option>
          </select>
        </div>
      </div>
      <label><input v-model="importSettings" type="checkbox" :disabled="!!commitRequest" /> 同时导入备份中的偏好设置</label>
      <template #footer><button class="btn btn-secondary" :disabled="importing" @click="importPreview = null">取消</button><button class="btn btn-primary" :disabled="importing" @click="commitImport">{{ commitRequest ? '重试确认导入' : '确认追加导入' }}</button></template>
    </BaseModal>
    <PageHeader
      eyebrow="MAKE YOURSELF AT HOME"
      title="偏好设置"
      description="调整到喜欢的样子，给自己一个舒服的学习空间。"
    />
    <div class="settings-layout">
      <div class="settings-main">
        <section class="panel settings-section">
          <div class="settings-section-heading">
            <span class="settings-section-icon"><UserRound :size="18" /></span>
            <div>
              <h2 class="section-title">你的学习节奏</h2>
              <p class="muted">不用和别人一样，适合自己就好。</p>
            </div>
          </div>
          <form @submit.prevent="savePreferences">
            <div class="settings-fields">
              <label class="field-label"
                >怎么称呼你<input
                  v-model="profile.name"
                  class="input"
                  maxlength="30"
                  autocomplete="nickname"
                  placeholder="输入你的昵称"
                  required
                /><span>这个名字会出现在每日问候里。</span></label
              >
              <div class="number-fields">
                <label class="field-label"
                  >每日专注目标
                  <div class="unit-input">
                    <input
                      v-model.number="profile.dailyGoal"
                      class="input"
                      type="number"
                      min="15"
                      max="720"
                      step="1"
                      required
                    /><span>分钟 / 天</span>
                  </div></label
                ><label class="field-label"
                  >单次专注时长
                  <div class="unit-input">
                    <input
                      v-model.number="profile.focusMinutes"
                      class="input"
                      type="number"
                      min="1"
                      max="120"
                      step="1"
                      required
                    /><span>分钟 / 次</span>
                  </div></label
                >
              </div>
            </div>
            <div class="settings-form-footer">
              <span>给每一天留一点可以完成的小目标。</span
              ><button class="btn btn-primary" type="submit">
                <Check :size="15" />保存偏好
              </button>
            </div>
          </form>
        </section>
        <section class="panel settings-section">
          <div class="settings-section-heading">
            <span class="settings-section-icon warm"
              ><Palette :size="18"
            /></span>
            <div>
              <h2 class="section-title">界面外观</h2>
              <p class="muted">白天清晰，夜晚柔和，主题会自动保存。</p>
            </div>
          </div>
          <ThemePicker :model-value="state.settings.theme" @update:model-value="setTheme" />
        </section>
        <section v-if="recovery.count" class="panel settings-section recovery-section" data-testid="stale-recovery">
          <div class="settings-section-heading">
            <span class="settings-section-icon warn"><ShieldCheck :size="18" /></span>
            <div>
              <h2 class="section-title">重置后待处理数据</h2>
              <p class="muted">账号数据已被重置，这些修改属于旧数据代次，不会自动上传，也不会覆盖当前账号的数据。</p>
            </div>
          </div>
          <p class="recovery-summary" role="status">本机共 {{ recovery.count }} 项待处理副本<template v-if="recoveryKindText">（{{ recoveryKindText }}）</template>。</p>
          <ul class="recovery-list">
            <li v-for="item in recovery.items" :key="item.operationId">
              <strong>{{ item.label }}</strong><small>{{ recoveryActionText(item) }}</small>
            </li>
          </ul>
          <div class="recovery-actions">
            <button class="btn btn-secondary" :disabled="recovery.busy" @click="exportRecoveryBackup">
              <Download :size="15" />导出待处理备份
            </button>
            <button class="btn btn-primary" :disabled="recovery.busy" @click="importRecovery">
              <Upload :size="15" />作为新数据导入当前账号
            </button>
            <button class="btn danger-button" :disabled="recovery.busy" @click="discardRecovery">
              <Trash2 :size="14" />放弃并清理本机副本
            </button>
          </div>
          <p v-if="recovery.message" class="recovery-status" role="status">{{ recovery.message }}</p>
          <p v-if="recovery.error" class="import-error" role="alert">{{ recovery.error }}</p>
          <p class="muted">导出失败或导入失败都不会删除本机副本；只有“放弃并清理本机副本”会移除它。</p>
        </section>
        <section class="panel settings-section">
          <div class="settings-section-heading">
            <span class="settings-section-icon"><Database :size="18" /></span>
            <div>
              <h2 class="section-title">数据与备份</h2>
              <p class="muted">每一步努力，都值得好好保存。</p>
            </div>
          </div>
          <div class="data-actions">
            <div class="data-action-row">
              <div>
                <h3>导出学习数据</h3>
                <p>把项目、任务、专注记录和偏好保存为 JSON 文件。</p>
              </div>
              <button class="btn btn-secondary" @click="downloadBackup">
                <Download :size="15" />导出备份
              </button>
            </div>
            <div v-if="ui.activeAccount && ui.activeAccount.kind !== 'demo'" class="data-action-row">
              <div>
                <h3>导入本机游客数据</h3>
                <p>先预览并处理重复项目和任务，确认后追加到当前账号；游客数据仍保留在本机。</p>
              </div>
              <button class="btn btn-secondary" :disabled="importing" @click="importGuest"><Upload :size="15" />预览游客数据</button>
            </div>
            <div class="data-action-row">
              <div>
                <h3>从备份恢复</h3>
                <p>选择备份文件，预览后追加到当前学习空间。</p>
              </div>
              <input
                ref="fileInput"
                class="hidden-file-input"
                type="file"
                accept=".json,application/json"
                aria-label="选择数据备份文件"
                @change="importBackup"
              /><button
                class="btn btn-secondary"
                :disabled="importing"
                @click="fileInput?.click()"
              >
                <Upload :size="15" />{{ importing ? "读取中…" : "导入备份" }}
              </button>
            </div>
          </div>
          <button
            class="backup-help-toggle"
            :aria-expanded="showBackupHelp"
            @click="showBackupHelp = !showBackupHelp"
          >
            如何在另一台设备上继续学习？<ChevronDown
              :size="14"
              :class="{ rotated: showBackupHelp }"
            />
          </button>
          <p v-show="showBackupHelp" class="backup-help">
            登录账号可在设备间同步；也可以导出备份，再在另一台设备导入。清理浏览器数据前，请先确认修改已同步或导出备份。
          </p>
        </section>
        <section class="panel settings-section reset-section">
          <div class="settings-section-heading">
            <span class="settings-section-icon neutral"
              ><RotateCcw :size="18"
            /></span>
            <div>
              <h2 class="section-title">重新出发</h2>
              <p class="muted">整理好工作台，再开始下一段旅程。</p>
            </div>
          </div>
          <div v-if="ui.activeAccount?.kind === 'demo'" class="data-action-row">
            <div>
              <h3>恢复演示数据</h3>
              <p>重新体验完整的示例项目和学习记录。</p>
            </div>
            <button class="btn btn-secondary" @click="restoreDemo">
              <RotateCcw :size="14" />恢复演示
            </button>
          </div>
          <div v-if="ui.activeAccount?.kind !== 'demo'" class="data-action-row danger-row">
            <div>
              <h3>清空学习数据</h3>
              <p>移除所有项目、任务和专注记录，从空白开始。</p>
            </div>
            <button class="btn danger-button" @click="clearAll">
              <Trash2 :size="14" />清空数据
            </button>
          </div>
        </section>
      </div>
      <aside class="settings-aside">
        <section class="panel storage-card">
          <div class="storage-icon">
            <ShieldCheck :size="25" :stroke-width="1.5" />
          </div>
          <h3>你的数据，由你掌握</h3>
          <p>
            {{ ui.activeAccount ? '学习记录先保存在本机，联网后同步到当前账号。' : '游客学习记录保存在当前设备，登录后可选择迁移。' }}
          </p>
          <div class="storage-summary">
            <span><HardDrive :size="13" />本地存储</span
            ><strong>{{ dataSize }} KB</strong>
          </div>
          <dl>
            <div>
              <dt>学习项目</dt>
              <dd>{{ state.projects.length }} 个</dd>
            </div>
            <div>
              <dt>学习任务</dt>
              <dd>{{ state.tasks.length }} 项</dd>
            </div>
            <div>
              <dt>专注记录</dt>
              <dd>{{ state.sessions.length }} 次</dd>
            </div>
          </dl>
          <div class="storage-tip">
            <span /><span>建议定期导出一份备份</span>
          </div>
        </section>
        <div class="settings-signature">
          <Leaf :size="20" :stroke-width="1.5" /><strong>StudySteady</strong
          ><span>按照自己的节奏，稳稳向前。</span
          ><small>Version 1.0 · Made for your next step</small>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.import-list { max-height:45vh; overflow:auto; display:grid; gap:10px; margin:16px 0; }
.import-item { display:flex; gap:12px; align-items:center; justify-content:space-between; border-bottom:1px solid var(--border); padding:8px 0; }
.import-item select { max-width:190px; }
.import-error { color:var(--danger, #aa4545); }
.settings-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 278px;
  gap: 25px;
  align-items: start;
}
.settings-main {
  display: flex;
  flex-direction: column;
  gap: 21px;
  min-width: 0;
}
.settings-section {
  padding: 26px;
}
.settings-section-heading {
  display: flex;
  gap: 12px;
  align-items: center;
  margin-bottom: 25px;
}
.settings-section-heading > div {
  min-width: 0;
}
.settings-section-heading p {
  font-size: 12px;
  margin: 7px 0 0;
}
.settings-section-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 39px;
  height: 39px;
  border-radius: 11px;
  background: var(--green-soft);
  color: var(--green);
  flex-shrink: 0;
}
.settings-section-icon.warm {
  background: color-mix(in srgb, var(--orange) 12%, transparent);
  color: var(--orange);
}
.settings-section-icon.neutral {
  background: var(--bg);
  color: var(--muted);
}
.settings-section-icon.warn {
  background: color-mix(in srgb, var(--orange) 16%, transparent);
  color: var(--orange);
}
.recovery-section {
  border: 1px solid color-mix(in srgb, var(--orange) 35%, var(--border));
}
.recovery-summary {
  font-size: 13px;
  color: var(--text);
  margin: 0 0 12px;
}
.recovery-list {
  list-style: none;
  padding: 0;
  margin: 0 0 16px;
  display: grid;
  gap: 8px;
  max-height: 30vh;
  overflow: auto;
}
.recovery-list li {
  display: flex;
  gap: 12px;
  justify-content: space-between;
  align-items: baseline;
  border-bottom: 1px solid var(--border);
  padding: 7px 0;
  font-size: 13px;
}
.recovery-list small {
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}
.recovery-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.recovery-status {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--green);
}
.clear-steps {
  list-style: none;
  padding: 0;
  margin: 12px 0 0;
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--text);
}
.settings-fields {
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.field-label {
  font-size: 12px;
  color: var(--text);
  font-weight: 500;
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
}
.field-label > span {
  font-size: 11px;
  color: var(--muted);
  font-weight: 400;
}
.field-label > .input {
  width: 100%;
  box-sizing: border-box;
}
.number-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
}
.unit-input {
  position: relative;
}
.unit-input input {
  width: 100%;
  box-sizing: border-box;
  padding-right: 92px;
}
.unit-input > span {
  position: absolute;
  right: 14px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
  pointer-events: none;
}
.settings-form-footer {
  border-top: 1px solid var(--border);
  margin-top: 25px;
  padding-top: 19px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.settings-form-footer > span {
  font-size: 11px;
  color: var(--muted);
}
.data-actions {
  display: flex;
  flex-direction: column;
}
.data-action-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 18px 0;
}
.data-action-row:first-child {
  padding-top: 0;
}
.data-action-row + .data-action-row {
  border-top: 1px solid var(--border);
}
.data-action-row h3 {
  font-size: 12px;
  margin: 0 0 7px;
  font-weight: 600;
}
.data-action-row p {
  font-size: 11px;
  line-height: 1.7;
  color: var(--muted);
  margin: 0;
  overflow-wrap: anywhere;
}
.data-action-row button {
  font-size: 11px;
  padding: 9px 12px;
  white-space: nowrap;
  flex-shrink: 0;
}
.hidden-file-input {
  display: none;
}
.backup-help-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 0;
  background: none;
  color: var(--green);
  font-size: 11px;
  cursor: pointer;
  padding: 10px 0 0;
}
.backup-help-toggle svg {
  transition: transform 0.2s;
}
.backup-help-toggle .rotated {
  transform: rotate(180deg);
}
.backup-help {
  font-size: 11px;
  line-height: 1.9;
  color: var(--muted);
  padding: 12px 14px;
  background: var(--surface-soft);
  border-radius: 12px;
  margin: 12px 0 0;
}
.reset-section .settings-section-heading {
  margin-bottom: 23px;
}
.reset-section > .data-action-row:last-child {
  padding-bottom: 0;
}
.danger-button {
  color: #b65a49;
  border: 1px solid #e9c9bf;
  background: transparent;
}
.danger-button:hover {
  background: #b65a4910;
}
.danger-row h3 {
  color: #b65a49;
}
.storage-card {
  padding: 26px 23px;
}
.storage-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 47px;
  height: 47px;
  background: var(--green-soft);
  color: var(--green);
  border-radius: 13px;
  margin-bottom: 21px;
}
.storage-card h3 {
  font-size: 14px;
  margin: 0 0 11px;
}
.storage-card > p {
  font-size: 11px;
  line-height: 1.95;
  color: var(--muted);
  margin: 0;
}
.storage-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 19px 0 16px;
  border-bottom: 1px solid var(--border);
  margin-top: 10px;
  font-size: 11px;
}
.storage-summary > span {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
}
.storage-summary strong {
  font-size: 12px;
  font-weight: 500;
}
.storage-card dl {
  margin: 17px 0 21px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.storage-card dl > div {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
}
.storage-card dt {
  color: var(--muted);
}
.storage-card dd {
  margin: 0;
}
.storage-tip {
  padding: 11px 10px;
  border-radius: 12px;
  background: var(--surface-soft);
  display: flex;
  gap: 7px;
  align-items: center;
  font-size: 10px;
  color: var(--muted);
}
.storage-tip > span:first-child {
  height: 5px;
  width: 5px;
  flex-shrink: 0;
  border-radius: 50%;
  background: var(--green);
}
.settings-signature {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-top: 38px;
  color: var(--muted);
  gap: 11px;
  text-align: center;
}
.settings-signature svg {
  color: var(--green);
}
.settings-signature strong {
  font-family: Georgia, serif;
  color: var(--text);
  font-size: 21px;
  letter-spacing: -0.5px;
}
.settings-signature > span {
  font-size: 11px;
}
.settings-signature small {
  font-size: 9px;
  margin-top: 4px;
}
.settings-page {
  padding-bottom: 20px;
}
@media (max-width: 1000px) {
  .settings-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-aside {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px;
  }
  .settings-signature {
    justify-content: center;
    margin-top: 0;
  }
}
@media (max-width: 600px) {
  .settings-section {
    padding: 21px 18px;
  }
  .settings-form-footer > span {
    display: none;
  }
  .settings-form-footer {
    justify-content: flex-end;
  }
  .number-fields {
    gap: 12px;
  }
  .unit-input input {
    padding-right: 70px;
  }
  .unit-input > span {
    font-size: 10px;
    right: 10px;
  }
  .data-action-row {
    gap: 12px;
  }
  .data-action-row p {
    font-size: 10px;
  }
  .data-action-row button {
    font-size: 10px;
    padding: 8px;
  }
  .settings-aside {
    grid-template-columns: 1fr;
  }
  .settings-signature {
    padding: 20px 0 5px;
  }
  .settings-section-heading p {
    font-size: 11px;
  }
}
@media (max-width: 480px) {
  .number-fields {
    grid-template-columns: minmax(0, 1fr);
    gap: 18px;
  }
  .data-action-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 14px;
  }
  .data-action-row button {
    min-height: 42px;
    padding: 10px 14px;
    font-size: 11px;
  }
  .storage-card {
    padding: 22px 18px;
  }
}
</style>

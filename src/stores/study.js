import { reactive, watch } from "vue";
import { createDemoData } from "../data/demo.js";
import { dateKey } from "../utils/date.js";
import { readSpace, changeSpace, listSpaces, readControl, writeControl, commitLocalLogout, removePendingLogout, updatePendingLocalClear } from "./localDatabase.js";

export const STORAGE_KEY = "studysteady:v1";
export const STATUS_OPTIONS = [
  { value: "todo", label: "待开始" },
  { value: "in-progress", label: "进行中" },
  { value: "done", label: "已完成" },
];
export const PRIORITY_OPTIONS = [
  { value: "high", label: "高优先级" },
  { value: "medium", label: "中优先级" },
  { value: "low", label: "低优先级" },
];

const today = dateKey();
const uid = () =>
  globalThis.crypto?.randomUUID?.() ||
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const statuses = STATUS_OPTIONS.map((option) => option.value);
const priorities = PRIORITY_OPTIONS.map((option) => option.value);
const isDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  dateKey(value) === value;
const isTimestamp = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const text = (value, fallback = "") =>
  typeof value === "string" ? value.trim() : fallback;


function validateBriefSource(source) {
  if (!source || typeof source.document_id !== "string" || !source.document_id || typeof source.version !== "string" || !source.version || typeof source.url !== "string" || !/^https?:\/\//i.test(source.url)) throw new Error("资料来源格式不正确。");
  return { document_id: source.document_id, version: source.version, url: source.url };
}

function emptyBrief() {
  return { preferences: { topics: [], sources: [], excludeWords: [], projectTopics: {} }, days: {}, reasons: {}, feedback: {}, documents: [] };
}
function validateBriefState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("简报数据格式不正确。");
  const prefs = value.preferences || {};
  const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string") ? v : [];
  if (value.documents && !Array.isArray(value.documents)) throw new Error("简报资料格式不正确。");
  const safeUrl = (url) => {
    if (url == null || url === "") return true;
    if (typeof url !== "string") return false;
    try { return ["http:", "https:"].includes(new URL(url).protocol); } catch { return false; }
  };
  for (const doc of value.documents || []) {
    if (!doc || typeof doc !== "object" || !safeUrl(doc.url)) throw new Error("简报资料链接格式不正确。");
    const claims = doc.summary?.claims;
    if (claims !== undefined && !Array.isArray(claims)) throw new Error("简报引用格式不正确。");
    for (const claim of claims || []) {
      if (!claim || (claim.citations !== undefined && !Array.isArray(claim.citations))) throw new Error("简报引用格式不正确。");
      for (const citation of claim.citations || []) {
        if (!citation || typeof citation !== "object" || !safeUrl(citation.url)) throw new Error("简报引用链接格式不正确。");
      }
    }
  }
  return {
    preferences: { topics: stringList(prefs.topics), sources: stringList(prefs.sources), excludeWords: stringList(prefs.excludeWords), projectTopics: prefs.projectTopics && typeof prefs.projectTopics === "object" && !Array.isArray(prefs.projectTopics) ? prefs.projectTopics : {} },
    days: value.days && typeof value.days === "object" && !Array.isArray(value.days) ? value.days : {},
    reasons: value.reasons && typeof value.reasons === "object" && !Array.isArray(value.reasons) ? value.reasons : {},
    feedback: value.feedback && typeof value.feedback === "object" && !Array.isArray(value.feedback) ? value.feedback : {},
    documents: value.documents || [],
  };
}

// 导入只追加简报数据；已有条目优先，避免导入历史备份覆盖新的阅读反馈。
export function mergeBriefData(current, incoming, projectMapping = {}) {
  if (!incoming) return current;
  const a = validateBriefState(current || emptyBrief());
  const b = validateBriefState(incoming);
  const union = (left, right) => [...new Set([...left, ...right])];
  const projectTopics = { ...a.preferences.projectTopics };
  for (const [id, topics] of Object.entries(b.preferences.projectTopics)) {
    const mapped = projectMapping[id];
    if (mapped && Array.isArray(topics)) projectTopics[mapped] = union(projectTopics[mapped] || [], topics);
  }
  const days = { ...a.days };
  for (const [day, ids] of Object.entries(b.days)) {
    if (Array.isArray(ids)) days[day] = union(Array.isArray(days[day]) ? days[day] : [], ids).slice(0, 3);
  }
  const reasons = { ...a.reasons };
  for (const [day, entries] of Object.entries(b.reasons)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    const imported = {};
    for (const [id, reason] of Object.entries(entries)) {
      if (!reason || typeof reason !== "object") continue;
      imported[id] = { ...reason, projects: (Array.isArray(reason.projects) ? reason.projects : []).filter((project) => projectMapping[project.id]).map((project) => ({ ...project, id: projectMapping[project.id] })) };
    }
    reasons[day] = { ...imported, ...(reasons[day] || {}) };
  }
  const docs = new Map(b.documents.map((doc) => [doc.id, doc]));
  a.documents.forEach((doc) => docs.set(doc.id, doc));
  return {
    preferences: {
      topics: union(a.preferences.topics, b.preferences.topics),
      sources: union(a.preferences.sources, b.preferences.sources),
      excludeWords: union(a.preferences.excludeWords, b.preferences.excludeWords),
      projectTopics,
    },
    days,
    reasons,
    feedback: { ...b.feedback, ...a.feedback },
    documents: [...docs.values()],
  };
}

/** 导入前校验字段和关联关系，并只保留已知字段；校验失败时不改动现有数据。 */
export function validateData(input) {
  if (
    !input ||
    input.version !== 1 ||
    !Array.isArray(input.projects) ||
    !Array.isArray(input.tasks) ||
    !Array.isArray(input.sessions) ||
    !input.settings
  ) {
    throw new Error("备份格式不正确，请选择 StudySteady 导出的 JSON 文件。");
  }
  const checkIds = (items, label) => {
    const ids = items.map((item) => item?.id);
    if (
      ids.some((id) => typeof id !== "string" || !id) ||
      new Set(ids).size !== ids.length
    )
      throw new Error(`${label}编号缺失或重复。`);
  };
  checkIds(input.projects, "项目");
  checkIds(input.tasks, "任务");
  checkIds(input.sessions, "专注记录");
  const projects = input.projects.map((project) => {
    if (
      !text(project.name) ||
      !/^#[0-9a-fA-F]{6}$/.test(project.color) ||
      (project.dueDate && !isDate(project.dueDate)) ||
      !isTimestamp(project.createdAt)
    )
      throw new Error("项目数据包含无效的名称、颜色或日期。");
    return {
      id: project.id,
      name: text(project.name),
      description: text(project.description),
      color: project.color,
      icon: text(project.icon, "book-open"),
      category: text(project.category, "个人学习"),
      dueDate: project.dueDate || "",
      createdAt: project.createdAt,
    };
  });
  const projectIds = new Set(projects.map((project) => project.id));
  const tasks = input.tasks.map((task) => {
    if (
      !text(task.title) ||
      !statuses.includes(task.status) ||
      !priorities.includes(task.priority) ||
      (task.dueDate && !isDate(task.dueDate)) ||
      (task.projectId && !projectIds.has(task.projectId)) ||
      !Number.isFinite(task.estimatedMinutes) ||
      task.estimatedMinutes < 0 ||
      task.estimatedMinutes > 1440 ||
      !isTimestamp(task.createdAt) ||
      (task.status === "done" && !isTimestamp(task.completedAt))
    )
      throw new Error("任务数据包含无效的状态、日期、时长或项目关联。");
    return {
      id: task.id,
      title: text(task.title),
      description: text(task.description),
      projectId: task.projectId || "",
      dueDate: task.dueDate || "",
      priority: task.priority,
      status: task.status,
      estimatedMinutes: task.estimatedMinutes,
      createdAt: task.createdAt,
      completedAt: task.status === "done" ? task.completedAt : null,
      ...(task.source ? { source: validateBriefSource(task.source) } : {}),
    };
  });
  const taskIds = new Set(tasks.map((task) => task.id));
  const sessions = input.sessions.map((session) => {
    if (
      !isDate(session.date) ||
      !Number.isFinite(session.minutes) ||
      session.minutes <= 0 ||
      session.minutes > 1440 ||
      (session.taskId && !taskIds.has(session.taskId))
    )
      throw new Error("专注记录包含无效的日期、时长或任务关联。");
    return {
      id: session.id,
      date: session.date,
      minutes: session.minutes,
      taskId: session.taskId || "",
    };
  });
  const { settings } = input;
  if (
    !text(settings.name) ||
    !["light", "dark", "system"].includes(settings.theme) ||
    !Number.isFinite(settings.dailyGoal) ||
    settings.dailyGoal < 15 ||
    settings.dailyGoal > 720 ||
    !Number.isFinite(settings.focusMinutes) ||
    settings.focusMinutes < 1 ||
    settings.focusMinutes > 120
  )
    throw new Error("偏好设置中的目标或专注时长不正确。");
  return {
    version: 1,
    projects,
    tasks,
    sessions,
    settings: {
      name: text(settings.name),
      dailyGoal: settings.dailyGoal,
      focusMinutes: settings.focusMinutes,
      theme: settings.theme,
      ...(settings.brief ? { brief: validateBriefState(settings.brief) } : {}),
    },
  };
}

const emptyData = () => ({ version: 1, projects: [], tasks: [], sessions: [], settings: { name: "同学", dailyGoal: 120, focusMinutes: 25, theme: "light" } });
let initialData = globalThis.indexedDB ? emptyData() : createDemoData(today);
let loadFailed = false;
try {
  const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
  if (raw) initialData = validateData(JSON.parse(raw));
} catch {
  loadFailed = true;
}

// 模块级单例让所有页面共享同一份状态；业务数据会持久化，弹窗等临时 UI 状态不会。
const state = reactive(initialData);
const ui = reactive({
  taskModal: false,
  editingTask: null,
  taskDefaults: {},
  projectModal: false,
  editingProject: null,
  toast: loadFailed
    ? {
        id: uid(),
        message:
          "本地数据无法读取，已载入演示数据。损坏的原数据暂未覆盖，可从设置导入备份。",
        type: "error",
      }
    : null,
  confirmation: null,
  storageError: loadFailed,
  dataRevision: 0,
  accountRevision: 0,
  timerRevision: 0,
  accounts: [],
  activeAccount: null,
  accountPrompt: "",
  syncStatus: "仅本机",
  pendingCount: 0,
  stalePendingCount: 0,
  expiredResultPendingCount: 0,
  timerRoundPendingCount: 0,
  roundConflictCount: 0,
  timerConnection: null,
  timerConnectionNotice: "",
  pendingLogouts: [],
  syncError: "",
  storageReady: !globalThis.indexedDB,
  briefStatus: "idle",
  briefError: "",
  briefPreparing: false,
});

let toastTimer;
let bufferedNotices = null;
function notify(message, type = "success") {
  if (bufferedNotices) { bufferedNotices.push([message, type]); return; }
  if (ui.storageError && type === "success") {
    message += "；本地保存失败，请先导出备份。";
    type = "error";
  }
  clearTimeout(toastTimer);
  ui.toast = { id: uid(), message, type };
  toastTimer = setTimeout(() => {
    ui.toast = null;
  }, 4200);
  toastTimer.unref?.();
}

function persist() {
  if (globalThis.indexedDB) return;
  try {
    if (!globalThis.localStorage) return;
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    ui.storageError = false;
  } catch {
    ui.storageError = true;
    notify("设备存储空间不足，当前更改尚未保存。请先导出备份。", "error");
  }
}

// 深度监听也能捕获数组项和设置字段的修改；整体替换时暂缓保存，避免写入过渡状态。
let replacing = false;
watch(
  state,
  () => {
    if (!replacing) persist();
  },
  { deep: true, flush: "sync" },
);
// 读取失败时保留存储中的原始内容，避免启动后立即用演示数据覆盖它。
if (!loadFailed && !globalThis.indexedDB) persist();

const projectById = (id) => state.projects.find((project) => project.id === id);
const tasksForProject = (id) =>
  state.tasks.filter((task) => task.projectId === id);
function projectProgress(id) {
  const tasks = tasksForProject(id);
  return tasks.length
    ? Math.round(
        (tasks.filter((task) => task.status === "done").length / tasks.length) *
          100,
      )
    : 0;
}
function openTask(task = null, defaults = {}) {
  // 编辑器接收副本，取消编辑不会提前修改任务；defaults 用于预填日期、项目等字段。
  ui.editingTask = task ? { ...task } : null;
  ui.taskDefaults = { ...defaults };
  ui.taskModal = true;
}
function openProject(project = null) {
  ui.editingProject = project ? { ...project } : null;
  ui.projectModal = true;
}
export function briefTaskId(documentId) {
  if (typeof documentId !== "string" || !/^[A-Za-z0-9_-]{1,180}$/.test(documentId)) throw new Error("资料编号格式不正确。");
  return `brief-${documentId}`;
}
export function isBriefCreateConflict(op, error) {
  if (op.kind !== "tasks" || op.action !== "create" || error.code !== "ID_EXISTS" || !op.after?.source?.document_id) return false;
  try { return op.id === briefTaskId(op.after.source.document_id); } catch { return false; }
}
function saveTask(payload) {
  if (!text(payload.title)) throw new Error("请填写任务名称。");
  if (
    !statuses.includes(payload.status) ||
    !priorities.includes(payload.priority)
  )
    throw new Error("请选择有效的状态和优先级。");
  if (payload.dueDate && !isDate(payload.dueDate))
    throw new Error("请选择有效的截止日期。");
  if (payload.projectId && !projectById(payload.projectId))
    throw new Error("所选项目已不存在，请重新选择。");
  const estimatedMinutes = Number(payload.estimatedMinutes ?? 30);
  if (
    !Number.isFinite(estimatedMinutes) ||
    estimatedMinutes < 0 ||
    estimatedMinutes > 1440
  )
    throw new Error("预计时长应在 0 到 1440 分钟之间。");
  const source = payload.source ? validateBriefSource(payload.source) : null;
  const existing = state.tasks.find((task) => task.id === payload.id || (source && task.source?.document_id === source.document_id));
  const now = new Date().toISOString();
  const task = {
    id: existing?.id || (source ? briefTaskId(source.document_id) : uid()),
    title: text(payload.title),
    description: text(payload.description),
    projectId: payload.projectId || "",
    dueDate: payload.dueDate || "",
    priority: payload.priority,
    status: payload.status,
    estimatedMinutes,
    createdAt: existing?.createdAt || now,
    ...((source || existing?.source) ? { source: source || existing.source } : {}),
    completedAt:
      payload.status === "done" ? existing?.completedAt || now : null,
  };
  if (existing) Object.assign(existing, task);
  else state.tasks.unshift(task);
  ui.taskModal = false;
  notify(existing ? "任务已更新" : "新任务已加入你的计划");
  return task;
}
function setTaskStatus(id, status) {
  const task = state.tasks.find((item) => item.id === id);
  if (!task || !statuses.includes(status) || task.status === status) return;
  task.status = status;
  task.completedAt = status === "done" ? new Date().toISOString() : null;
  notify(
    status === "done" ? "又完成了一件事，继续稳步向前！" : "任务状态已更新",
  );
}
function toggleTask(id) {
  const task = state.tasks.find((item) => item.id === id);
  if (task) setTaskStatus(id, task.status === "done" ? "todo" : "done");
}
function deleteTask(id) {
  const index = state.tasks.findIndex((task) => task.id === id);
  if (index < 0) return;
  state.tasks.splice(index, 1);
  // 保留已投入的专注时长，只解除对已删除任务的关联，避免历史统计丢失。
  state.sessions.forEach((session) => {
    if (session.taskId === id) session.taskId = "";
  });
  ui.taskModal = false;
  notify("任务已删除");
}
function saveProject(payload) {
  if (!text(payload.name)) throw new Error("请填写项目名称。");
  if (!/^#[0-9a-fA-F]{6}$/.test(payload.color))
    throw new Error("请选择有效的项目颜色。");
  if (payload.dueDate && !isDate(payload.dueDate))
    throw new Error("请选择有效的项目截止日期。");
  const existing = projectById(payload.id);
  const project = {
    id: existing?.id || uid(),
    name: text(payload.name),
    description: text(payload.description),
    color: payload.color,
    icon: text(payload.icon, "book-open"),
    category: text(payload.category, "个人学习"),
    dueDate: payload.dueDate || "",
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
  if (existing) Object.assign(existing, project);
  else state.projects.unshift(project);
  ui.projectModal = false;
  notify(existing ? "项目已更新" : "新项目已创建");
  return project;
}
function deleteProject(id) {
  const index = state.projects.findIndex((project) => project.id === id);
  if (index < 0) return;
  state.tasks.forEach((task) => {
    if (task.projectId === id) task.projectId = "";
  });
  state.projects.splice(index, 1);
  ui.projectModal = false;
  notify("项目已删除，相关任务已保留在全部任务中");
}
function addSession(minutes, taskId = "", options = {}) {
  const duration = Number(minutes);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 1440)
    throw new Error("专注时长应在 1 到 1440 分钟之间。");
  const id = options.id || uid();
  // 同一轮计时恢复后可能再次提交，按记录编号去重，防止累计两次专注时长。
  if (state.sessions.some((session) => session.id === id)) return false;
  const date = options.date || dateKey();
  if (!isDate(date)) throw new Error("专注记录日期不正确。");
  state.sessions.push({
    id,
    date,
    minutes: duration,
    taskId: state.tasks.some((task) => task.id === taskId) ? taskId : "",
  });
  notify(`已记录 ${duration} 分钟专注，积累让努力看得见。`);
  return true;
}
function confirmAction(options) {
  ui.confirmation = options;
}
function exportData() {
  return JSON.stringify(state, null, 2);
}
function replaceData(data) {
  replacing = true;
  // 保留 reactive 对象身份，让已解构 state 的页面继续收到更新。
  Object.assign(state, data);
  replacing = false;
  persist();
  // 通知计时器重置，避免把旧数据中的计时结果写进新导入的数据。
  if (!globalThis.indexedDB) ui.dataRevision += 1;
}
function importData(contents) {
  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error("文件无法读取，请选择有效的 JSON 备份。");
  }
  const data = validateData(parsed);
  replaceData(data);
  notify(`已导入 ${data.projects.length} 个项目与 ${data.tasks.length} 个任务`);
  return data;
}
function resetDemo() {
  replaceData(createDemoData(dateKey()));
  notify("已恢复演示数据，可以重新开始探索");
}
function clearData() {
  replaceData({
    version: 1,
    projects: [],
    tasks: [],
    sessions: [],
    settings: { ...state.settings },
  });
  notify("学习数据已清空，偏好设置已保留");
}

const store = {
  state,
  ui,
  today,
  projectById,
  tasksForProject,
  projectProgress,
  saveTask,
  deleteTask,
  toggleTask,
  setTaskStatus,
  saveProject,
  deleteProject,
  addSession,
  openTask,
  openProject,
  notify,
  confirmAction,
  exportData,
  importData,
  resetDemo,
  clearData,
};

const plain = (value) => JSON.parse(JSON.stringify(value));
let currentSpace = "guest";
let currentRecord = null;
let mutationChain = Promise.resolve();
let timerWrites = Promise.resolve();
let syncing = false;
let synchronizationInstalled = false;
let spaceChannel;
const invalidatedSpaces = new Set();
const recordFor = (id, data, account = null) => ({ id, account, data, timer: null, queue: [], cursor: null, dataEpoch: null, generation: 0, incarnation: uid() });

function replaceVisible(data) {
  replacing = true;
  Object.assign(state, plain(data));
  replacing = false;
}
function updateIndicators(record) {
  ui.activeAccount = record?.account || null;
  ui.pendingCount = record?.queue?.length || 0;
  ui.stalePendingCount = record?.queue?.some((item) => item.staleEpoch) ? ui.pendingCount : 0;
  ui.expiredResultPendingCount = record?.queue?.some((item) => item.resultExpired) ? ui.pendingCount : 0;
  ui.timerRoundPendingCount = record?.queue?.some((item) => item.timerRoundConflict) ? ui.pendingCount : 0;
  ui.syncError = ui.stalePendingCount ? "账号数据已重置，旧修改保留在本机，请先导出备份后处理" : ui.expiredResultPendingCount ? "服务器已执行操作但结果已过期，本机修改已保留，请导出备份并核对" : ui.timerRoundPendingCount || ui.roundConflictCount ? "不同设备离线开启了不同轮专注，请在账号与学习空间中选择保留哪一轮" : "";
  ui.syncStatus = currentSpace === "guest" ? "仅本机" : ui.stalePendingCount || ui.expiredResultPendingCount || ui.timerRoundPendingCount ? "需要处理本机修改" : ui.roundConflictCount ? "有计时冲突待选择" : ui.pendingCount ? "等待同步" : "已同步";
}
export async function initializeStorage() {
  if (!globalThis.indexedDB) return;
  try {
    let guest = await readSpace("guest");
    if (!guest) {
      const raw = localStorage.getItem(STORAGE_KEY);
      const legacy = raw ? validateData(JSON.parse(raw)) : emptyData();
      const rawTimer = localStorage.getItem("studysteady-focus-v1");
      let timer = null;
      if (rawTimer) {
        timer = JSON.parse(rawTimer);
        if (!timer || !Number.isInteger(timer.duration) || timer.duration < 60 || timer.duration > 7200 || !Number.isInteger(timer.remaining) || timer.remaining < 0 || timer.remaining > timer.duration || typeof timer.running !== "boolean" || (timer.running && (!Number.isFinite(timer.deadline) || timer.deadline <= 0))) throw new Error("旧计时数据无效");
      }
      guest = await changeSpace("guest", (existing) => existing || { ...recordFor("guest", legacy), timer });
      // The old copy is removed only after IndexedDB commits successfully.
      if (raw) localStorage.removeItem(STORAGE_KEY);
      if (rawTimer) localStorage.removeItem("studysteady-focus-v1");
    }
    for (const id of await readControl("pendingLocalClears") || []) {
      await clearCachedAccount(id);
      await updatePendingLocalClear(id, false);
    }
    const selected = await readControl("activeSpace");
    currentRecord = selected && await readSpace(selected) || guest;
    currentSpace = currentRecord.id;
    if (!currentRecord.incarnation) currentRecord = await changeSpace(currentSpace, (record) => record && ({ ...record, incarnation: record.incarnation || uid() }));
    replaceVisible(currentRecord.data);
    await refreshAccounts();
    updateIndicators(currentRecord);
    ui.storageReady = true;
    ui.storageError = false;
    installSynchronization();
    void retryPendingLogouts();
    void refreshPendingLogouts();
    if (currentSpace !== "guest") { void refreshTimerConnection(); void syncNow(); }
  } catch (error) {
    ui.storageError = true;
    ui.storageReady = false;
    notify("本地数据无法读取或迁移，原始数据未删除。", "error");
    throw error;
  }
}
export async function refreshAccounts() {
  if (!globalThis.indexedDB) return [];
  const spaces = await listSpaces();
  ui.accounts = spaces.filter((space) => space.id !== "guest" && space.account).map((space) => space.account);
  return ui.accounts;
}
export async function switchAccount(accountId, account = null) {
  await mutationChain;
  await timerWrites;
  const id = accountId || "guest";
  let next = await readSpace(id);
  if (!next) {
    throw new Error("账号尚未在此设备登录");
  } else if (account) {
    next = await changeSpace(id, (existing) => existing ? { ...existing, account: plain(account) } : null);
    if (!next) throw new Error("账号已在本机退出，请重新登录");
  }
  if (!next.incarnation) next = await changeSpace(id, (record) => record && ({ ...record, incarnation: record.incarnation || uid() }));
  if (!next) throw new Error("账号已在本机退出，请重新登录");
  await writeControl("activeSpace", id);
  if (invalidatedSpaces.has(id)) {
    await writeControl("activeSpace", "guest");
    throw new Error("账号已在本机退出，请重新登录");
  }
  ui.switchingSpace = true;
  try {
    currentSpace = id;
    currentRecord = next;
    updateIndicators(next);
    replaceVisible(next.data);
  } finally {
    ui.switchingSpace = false;
  }
  ui.accountRevision += 1;
  ui.roundConflictCount = 0;
  updateIndicators(currentRecord);
  await refreshAccounts();
  void refreshTimerConnection();
  if (id !== "guest") void syncNow();
}
export async function removeAccount(accountId) {
  await mutationChain;
  await timerWrites;
  const record = await readSpace(accountId);
  if (record?.queue?.length) throw new Error("该账号有未同步内容，请先同步或备份");
  if (currentSpace === accountId) await switchAccount("guest");
  await changeSpace(accountId, () => null);
  await refreshAccounts();
}

function changesBetween(before, after) {
  const changes = [];
  const removedProjects = new Set(before.projects.filter((x) => !after.projects.some((y) => y.id === x.id)).map((x) => x.id));
  const removedTasks = new Set(before.tasks.filter((x) => !after.tasks.some((y) => y.id === x.id)).map((x) => x.id));
  for (const kind of ["projects", "tasks", "sessions"]) {
    const old = new Map(before[kind].map((item) => [item.id, item]));
    const next = new Map(after[kind].map((item) => [item.id, item]));
    for (const [id, item] of old) if (!next.has(id)) changes.push({ kind, id, action: "delete", before: item });
    for (const [id, item] of next) {
      const previous = old.get(id);
      if (previous && JSON.stringify(previous) === JSON.stringify(item)) continue;
      // Project/task deletion already propagates the associated unlink on the server.
      if (previous && kind === "tasks" && removedProjects.has(previous.projectId) && JSON.stringify({ ...previous, projectId: "" }) === JSON.stringify(item)) continue;
      if (previous && kind === "sessions" && removedTasks.has(previous.taskId) && JSON.stringify({ ...previous, taskId: "" }) === JSON.stringify(item)) continue;
      changes.push({ kind, id, action: previous ? "update" : "create", before: previous || null, after: item });
    }
  }
  if (JSON.stringify(before.settings) !== JSON.stringify(after.settings)) changes.push({ kind: "settings", id: "settings", action: "update", before: before.settings, after: after.settings });
  return changes;
}

function transactionalMutation(fn, args, resetTimer = false) {
  if (!globalThis.indexedDB) return fn(...args);
  const task = mutationChain.then(async () => {
    if (!ui.storageReady) throw new Error("本地数据尚未准备好");
    const id = currentSpace;
    const before = plain(state);
    const oldModal = { taskModal: ui.taskModal, projectModal: ui.projectModal };
    let result, after, notices, newModal;
    try {
      replacing = true;
      bufferedNotices = [];
      result = fn(...args);
      after = plain(state);
      notices = bufferedNotices;
      newModal = { taskModal: ui.taskModal, projectModal: ui.projectModal };
    } finally {
      bufferedNotices = null;
      replaceVisible(before);
      Object.assign(ui, oldModal);
      replacing = false;
    }
    const changes = changesBetween(before, after);
    if (!changes.length) return result;
    const operations = id === "guest" ? [] : changes.map((change) => ({ ...change, operationId: uid(), clientModifiedAt: new Date().toISOString() }));
    let saved;
    try {
      saved = await changeSpace(id, (existing) => {
        if (!existing || existing.generation !== currentRecord.generation) throw new Error("另一页面修改了数据，请刷新后重试");
        return { ...existing, data: after, queue: [...(existing.queue || []), ...operations], generation: existing.generation + 1 };
      });
    } catch (error) {
      ui.storageError = true;
      notify("本地保存失败，修改未保存，请重试。", "error");
      throw error;
    }
    if (currentSpace === id) {
      currentRecord = saved;
      replaceVisible(after);
      Object.assign(ui, newModal);
      updateIndicators(saved);
      ui.storageError = false;
      if (resetTimer) ui.dataRevision += 1;
      notices.forEach(([message, type]) => notify(message, type));
    }
    if (id !== "guest") void syncNow();
    return result;
  });
  mutationChain = task.catch(() => {});
  return task;
}

// All actions use the same local commit boundary, including status and settings changes.
for (const key of ["saveTask", "setTaskStatus", "toggleTask", "deleteTask", "saveProject", "deleteProject", "addSession", "importData", "resetDemo", "clearData"]) {
  const original = store[key];
  store[key] = (...args) => transactionalMutation(original, args, ["importData", "resetDemo", "clearData"].includes(key));
}
store.updateSettings = (values) => transactionalMutation(() => { Object.assign(state.settings, values); notify("偏好已保存，让学习更适合你"); }, []);

const briefValue = () => state.settings.brief || emptyBrief();
Object.defineProperties(store, {
  briefPreferences: { get: () => briefValue().preferences },
  briefDocuments: { get: () => briefValue().documents },
  briefFeedback: { get: () => briefValue().feedback },
  briefReasons: { get: () => briefValue().reasons?.[dateKey()] || {} },
  briefToday: { get: () => (briefValue().days[dateKey()] || []).map((id) => briefValue().documents.find((doc) => doc.id === id)).filter(Boolean) },
  briefStatus: { get: () => ui.briefStatus },
  briefError: { get: () => ui.briefError },
});
store.updateBriefPreferences = (patch) => transactionalMutation(() => {
  const brief = validateBriefState(briefValue());
  brief.preferences = validateBriefState({ preferences: { ...brief.preferences, ...patch } }).preferences;
  state.settings.brief = brief;
}, []);
store.setBriefFeedback = (id, patch) => transactionalMutation(() => {
  const brief = validateBriefState(briefValue());
  brief.feedback = { ...brief.feedback, [id]: { ...brief.feedback[id], ...Object.fromEntries(Object.entries(patch).filter(([key, value]) => ["read", "favorite", "ignored"].includes(key) && typeof value === "boolean")) } };
  state.settings.brief = brief;
}, []);
let briefRequestSequence = 0;
let briefRefreshAfterSync = null;
store.refreshBriefs = async () => {
  const sequence = ++briefRequestSequence;
  const space = currentSpace;
  ui.briefStatus = "loading";
  ui.briefError = "";
  // 新登录空间必须先取得服务端 epoch 与 settings 版本，才能安全排队写入。
  if (globalThis.indexedDB && space !== "guest" && !currentRecord?.dataEpoch) {
    briefRefreshAfterSync = space;
    ui.briefStatus = "idle";
    void syncNow();
    return;
  }
  try {
    const response = await fetch("/api/v1/briefs/catalog");
    if (!response.ok) throw new Error(`资料目录读取失败（${response.status}）`);
    const catalog = await response.json();
    if (!Array.isArray(catalog.documents)) throw new Error("资料目录格式不正确");
    if (space !== currentSpace || sequence !== briefRequestSequence) return;
    ui.briefPreparing = catalog.preparing === true;
    await transactionalMutation(() => {
      if (space !== currentSpace || sequence !== briefRequestSequence) return;
      const brief = validateBriefState(briefValue());
      const documents = new Map(brief.documents.map((doc) => [doc.id, doc]));
      catalog.documents.forEach((doc) => documents.set(doc.id, doc));
      brief.documents = [...documents.values()];
      const date = dateKey();
      const chosen = [...(brief.days[date] || [])];
      const seen = new Set(Object.values(brief.days).flat());
      const prefs = brief.preferences;
      const matches = catalog.documents.map((doc) => {
        const haystack = `${doc.title || ""} ${(doc.topics || []).join(" ")}`.toLowerCase();
        const topics = prefs.topics.filter((t) => t && haystack.includes(t.toLowerCase()));
        const projects = Object.entries(prefs.projectTopics).filter(([id, values]) => projectById(id) && Array.isArray(values) && values.some((t) => t && haystack.includes(t.toLowerCase()))).map(([id]) => ({ id, name: projectById(id).name }));
        return { doc, topics, projects, score: (projects.length ? 2 : 0) + (topics.length ? 1 : 0) };
      }).filter(({ doc, score }) => !seen.has(doc.id) && !brief.feedback[doc.id]?.ignored && (!prefs.sources.length || prefs.sources.includes(doc.source_id)) && !prefs.excludeWords.some((word) => word && `${doc.title || ""} ${(doc.topics || []).join(" ")}`.toLowerCase().includes(word.toLowerCase())) && score > 0)
        .sort((a, b) => b.score - a.score || (b.doc.published_at || "").localeCompare(a.doc.published_at || "") || a.doc.id.localeCompare(b.doc.id));
      const reasons = { ...(brief.reasons[date] || {}) };
      for (const match of matches) {
        if (chosen.length >= 3) break;
        if (seen.has(match.doc.id)) continue;
        chosen.push(match.doc.id);
        seen.add(match.doc.id);
        reasons[match.doc.id] = { topics: match.topics, projects: match.projects };
      }
      brief.days = { ...brief.days, [date]: chosen };
      if (Object.keys(reasons).length) brief.reasons = { ...brief.reasons, [date]: reasons };
      const safeBrief = validateBriefState(brief);
      if (JSON.stringify(state.settings.brief) !== JSON.stringify(safeBrief)) state.settings.brief = safeBrief;
    }, []);
    if (space === currentSpace && sequence === briefRequestSequence) ui.briefStatus = "ready";
  } catch (error) {
    if (space !== currentSpace || sequence !== briefRequestSequence) return;
    ui.briefStatus = "error";
    ui.briefError = error.message || "资料读取失败";
  }
};
store.loadBriefs = store.refreshBriefs;
store.openBriefTaskDraft = (id) => {
  const doc = briefValue().documents.find((item) => item.id === id);
  if (!doc) throw new Error("资料不存在");
  const existing = state.tasks.find((task) => task.source?.document_id === id);
  if (existing) { openTask(existing); return; }
  const project = Object.entries(briefValue().preferences.projectTopics).find(([, topics]) => Array.isArray(topics) && topics.some((topic) => topic && `${doc.title} ${(doc.topics || []).join(" ")}`.toLowerCase().includes(topic.toLowerCase())));
  openTask(null, { title: doc.title, description: doc.url, projectId: project && projectById(project[0]) ? project[0] : "", estimatedMinutes: Math.max(5, doc.reading_minutes || 5), source: { document_id: doc.id, version: doc.version, url: doc.url } });
};
store.askBrief = async (documentId, question, allowWeb = false, searchQuery = "") => {
  const account = ui.activeAccount;
  if (account?.kind !== "personal") throw new Error("请登录正式账号使用问答");
  const { body } = await callApi("/briefs/ask", account.id, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ document_id: documentId, question, allow_web: allowWeb, search_query: searchQuery }),
  });
  return body;
};

store.initializeStorage = initializeStorage;
store.switchAccount = switchAccount;
store.refreshAccounts = refreshAccounts;
store.removeAccount = removeAccount;
store.activeSpaceId = () => currentSpace;
store.timerStorage = {
  getItem(key) { return key === "studysteady-focus-v1" && currentRecord?.timer ? JSON.stringify(currentRecord.timer) : null; },
  setItem(key, value) {
    if (key !== "studysteady-focus-v1") return;
    const id = currentSpace;
    const timer = JSON.parse(value);
    if (currentRecord?.id === id) currentRecord = { ...currentRecord, timer };
    timerWrites = timerWrites.then(async () => {
      const updated = await changeSpace(id, (record) => {
        if (!record) throw new Error("账号空间已清除");
        return { ...record, timer };
      });
      if (currentSpace === id && updated.generation >= (currentRecord?.generation ?? 0)) currentRecord = updated;
    }).catch(() => { ui.storageError = true; notify("计时进度保存失败，请检查设备存储。", "error"); });
  },
};
store.cacheAccount = async (account) => {
  if (!account?.id) throw new Error("账号信息无效");
  const savedAccount = plain(account);
  await changeSpace(account.id, (existing) => existing ? { ...existing, account: savedAccount } : recordFor(account.id, emptyData(), savedAccount));
  invalidatedSpaces.delete(account.id);
  await refreshAccounts();
};
store.exportGuestData = async () => {
  await mutationChain;
  const guest = await readSpace("guest");
  if (!guest) throw new Error("游客数据不可用");
  return validateData(plain(guest.data));
};
store.exportPendingBackup = async () => {
  const id = currentSpace;
  await mutationChain;
  const record = await readSpace(id);
  if (!record) throw new Error("本机数据不可用");
  return JSON.stringify(validateData(plain(record.data)), null, 2);
};
store.exportPendingTimerBackup = async () => {
  await mutationChain;
  await timerWrites;
  const record = await readSpace(currentSpace);
  if (!record) throw new Error("本机数据不可用");
  return JSON.stringify({ format: "studysteady-pending-timer-v1", data: plain(record.data), timer: record.timer || null, dataEpoch: record.dataEpoch || null, queue: plain(record.queue || []) }, null, 2);
};
// 账号数据被重置后，旧代次的队列项会带 staleEpoch 隔离在本机；这些操作永远不会再上传。
// 摘要只读，用于设置页展示待处理内容；导出与放弃都基于同一份本机队列，绝不静默删除唯一副本。
const pendingOperationLabel = (op) => {
  const value = op.after || op.before || {};
  if (op.kind === "settings") return "学习偏好设置";
  if (op.kind === "timers") return `专注计时 ${value.sessionId || op.id}`;
  if (op.kind === "sessions") return `专注记录 ${value.date || ""} · ${Math.round(Number(value.minutes) || 0)} 分钟`;
  return value.name || value.title || op.id;
};
store.getStalePendingSummary = async () => {
  const id = currentSpace;
  if (!globalThis.indexedDB || id === "guest") return { count: 0, countByKind: {}, epoch: null, items: [] };
  await mutationChain;
  const record = await readSpace(id);
  if (!record) return { count: 0, countByKind: {}, epoch: null, items: [] };
  const operations = (record.queue || []).filter((item) => item.staleEpoch);
  const countByKind = {};
  for (const op of operations) countByKind[op.kind] = (countByKind[op.kind] || 0) + 1;
  return {
    count: operations.length,
    countByKind,
    epoch: record.dataEpoch || null,
    items: operations.map((op) => ({
      operationId: op.operationId,
      kind: op.kind,
      action: op.action,
      label: pendingOperationLabel(op),
      clientModifiedAt: op.clientModifiedAt || null,
    })),
  };
};
// 用户明确放弃本机旧副本时才会删除队列项；默认随后用当前账号快照覆盖旧代次本机数据。
store.discardStalePending = async ({ reload = true } = {}) => {
  const id = currentSpace;
  if (id === "guest") throw new Error("请先登录账号");
  await mutationChain;
  await timerWrites;
  const record = await readSpace(id);
  if (!record) throw new Error("本机数据不可用");
  const stale = (record.queue || []).filter((item) => item.staleEpoch);
  if (!stale.length) throw new Error("没有需要放弃的本机副本");
  const saved = await changeSpace(id, (space) => {
    if (!space || space.incarnation !== record.incarnation || space.generation !== record.generation) throw new Error("本地数据已变化，请重新同步");
    return { ...space, queue: (space.queue || []).filter((item) => !item.staleEpoch), generation: space.generation + 1 };
  });
  setCurrentRecord(id, saved);
  let refreshed = false;
  // 旧内容属于旧代次：队列清空后用当前快照覆盖，避免已清理的旧对象仍显示在本机。
  if (reload && !(saved.queue || []).length && currentSpace === id) {
    try { await reloadCurrentAccount(); refreshed = true; } catch { /* 离线时保留本机可见数据，下次同步再刷新 */ }
  }
  return { removed: stale.length, refreshed };
};
store.getGuestImportSnapshot = async () => {
  await mutationChain;
  if (currentSpace !== "guest") throw new Error("请先切换到游客空间");
  const guest = await readSpace("guest");
  if (!guest) throw new Error("游客数据不可用");
  return { data: validateData(plain(guest.data)), revision: { incarnation: guest.incarnation || null, generation: guest.generation } };
};
store.commitGuestImport = async (expectedRevision, mergedData) => {
  const data = validateData(plain(mergedData));
  const task = mutationChain.then(async () => {
    if (currentSpace !== "guest") throw new Error("空间已切换，请重新预览");
    const saved = await changeSpace("guest", (record) => {
      if (!record || (record.incarnation || null) !== expectedRevision?.incarnation || record.generation !== expectedRevision?.generation) throw new Error("游客数据已变化，请重新预览");
      return { ...record, data, generation: record.generation + 1 };
    });
    setCurrentRecord("guest", saved, true);
  });
  mutationChain = task.catch(() => {});
  return task;
};

function installSynchronization() {
  if (synchronizationInstalled || !globalThis.window || !globalThis.document) return;
  synchronizationInstalled = true;
  if (globalThis.BroadcastChannel) {
    spaceChannel = new BroadcastChannel("studysteady-spaces");
    spaceChannel.onmessage = (event) => {
      if (event.data?.type !== "logout") return;
      const id = event.data.accountId;
      invalidatedSpaces.add(id);
      if (currentSpace === id) void switchAccount(null).catch(() => { ui.storageError = true; });
      else void refreshAccounts();
    };
  }
  const visible = () => document.visibilityState === "visible" && navigator.onLine !== false;
  const refresh = () => { if (visible()) void syncNow(); };
  const heartbeat = () => {
    const id = currentSpace;
    if (visible() && id !== "guest") void callApi("/auth/activity", id, { method: "POST" }).catch(() => {});
  };
  window.addEventListener("online", () => { refresh(); heartbeat(); void retryPendingLogouts(); });
  document.addEventListener("visibilitychange", () => { refresh(); heartbeat(); if (visible()) void retryPendingLogouts(); });
  setInterval(refresh, 5000);
  setInterval(heartbeat, 15000);
  setInterval(() => { if (visible()) void retryPendingLogouts(); }, 15000);
  heartbeat();
}

let retryingLogouts = false;
async function retryPendingLogouts() {
  if (retryingLogouts || !globalThis.indexedDB) return;
  retryingLogouts = true;
  try {
    const pending = await readControl("pendingLogouts") || [];
    for (const item of pending) {
      try {
        // 服务器保存了原始关闭时刻时，专用重试会按实际关闭时间结算且不结束新轮次。
        const { body } = await deviceCall(`/auth/logout-operations/${encodeURIComponent(item.grantId)}/retry`, { method: "POST" });
        if (body?.data?.timerOutcome !== "pending") await removePendingLogout(item.grantId);
      } catch (error) {
        if (error.status !== 404) continue;
        // 服务器从未收到退出请求：重放完整退出，幂等撤销授权并处理计时。
        try {
          const { body } = await callApi("/auth/logout", item.accountId, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item.body) });
          if (body?.data?.timerOutcome !== "pending") await removePendingLogout(item.grantId);
        } catch { /* Keep the exact request for a later retry. */ }
      }
    }
    await refreshPendingLogouts();
  } finally { retryingLogouts = false; }
}

store.logoutAccount = async ({ discardPending = false } = {}) => {
  const id = currentSpace;
  if (id === "guest") throw new Error("当前没有登录账号");
  await mutationChain;
  await timerWrites;
  const record = await readSpace(id);
  if (!record?.account?.grantId) throw new Error("当前账号授权信息不可用");
  if (record.queue?.length && !discardPending) throw new Error("还有未同步的修改，请先同步、备份或选择放弃");
  const timer = record.timer;
  const body = { grantId: record.account.grantId, clientOccurredAt: new Date().toISOString(), ...(record.dataEpoch ? { dataEpoch: record.dataEpoch } : {}), timerId: timer?.sessionId || "none", baseRevision: Number.isInteger(timer?.revision) ? timer.revision : 0 };
  const guest = await readSpace("guest");
  if (!guest) throw new Error("游客空间不可用，无法退出");
  await commitLocalLogout(id, { accountId: id, grantId: body.grantId, body }, record.generation, discardPending);
  spaceChannel?.postMessage({ type: "logout", accountId: id });
  if (currentSpace === id) {
    ui.switchingSpace = true;
    try { currentSpace = "guest"; currentRecord = guest; updateIndicators(guest); replaceVisible(guest.data); }
    finally { ui.switchingSpace = false; }
    ui.accountRevision += 1;
    ui.timerConnection = null;
    ui.timerConnectionNotice = "";
  }
  await refreshAccounts();
  const result = { localCleared: true, authorization: "pending", timerOutcome: "pending", grantId: body.grantId, accountId: id };
  try {
    const response = await callApi("/auth/logout", id, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    result.authorization = response.body.data.revoked ? "revoked" : "pending";
    result.timerOutcome = response.body.data.timerOutcome || "pending";
    // 计时待确认时保留待处理记录，界面可查询并重试；授权/计时都完成后才移除。
    if (result.timerOutcome !== "pending") await removePendingLogout(body.grantId);
  } catch { /* Local information is already removed; retry authorization later. */ }
  void refreshPendingLogouts();
  return result;
};

async function clearCachedAccount(accountId) {
  const saved = await changeSpace(accountId, (record) => {
    if (!record) return null;
    if (record.queue?.length) throw new Error("还有未同步的修改，无法清理本机缓存");
    return { ...recordFor(accountId, emptyData(), record.account), generation: record.generation + 1 };
  });
  if (saved) setCurrentRecord(accountId, saved, true);
  if (currentSpace === accountId) ui.timerRevision += 1;
}
store.clearAccountLocalCache = async (accountId) => {
  await mutationChain;
  await timerWrites;
  await updatePendingLocalClear(accountId, true);
  await clearCachedAccount(accountId);
  await updatePendingLocalClear(accountId, false);
};

function normalizeSnapshot(data) {
  const result = {
    version: 1,
    projects: (data.projects || []).map((p) => ({ ...p, dueDate: p.dueDate || "" })),
    tasks: (data.tasks || []).map((t) => ({ ...t, dueDate: t.dueDate || "", projectId: t.projectId || "" })),
    sessions: (data.sessions || []).map((s) => ({ ...s, taskId: s.taskId || "" })),
    settings: data.settings,
  };
  validateData(result);
  return result;
}
// 版本缓存必须从服务器数据播种：本地数据经过 validateData 后会去掉 revision，
// 只靠操作响应记录版本时，快照同步后的第一次修改就无法生成 If-Match。
function versionsFromData(data, timer = null) {
  const versions = {};
  for (const kind of ["projects", "tasks", "sessions"]) {
    for (const item of data?.[kind] || []) if (Number.isInteger(item?.revision)) versions[`${kind}:${item.id}`] = item.revision;
  }
  if (Number.isInteger(data?.settings?.revision)) versions["settings:settings"] = data.settings.revision;
  if (timer && typeof timer.id === "string" && Number.isInteger(timer.revision)) versions[`timers:${timer.id}`] = timer.revision;
  return versions;
}
function timerFromServer(timer) {
  if (!timer || !["running", "paused"].includes(timer.status)) return null;
  return { duration: timer.durationSeconds, remaining: timer.remainingSeconds, running: timer.status === "running", deadline: timer.deadlineAt ? Date.parse(timer.deadlineAt) : null, taskId: timer.taskId || "", sessionId: timer.id, configuredMinutes: timer.durationSeconds / 60, revision: timer.revision, timeZone: timer.timeZone };
}
export async function callApi(path, accountId, options = {}) {
  const response = await fetch(`/api/v1${path}`, { credentials: "same-origin", ...options, headers: { "X-Account-Id": accountId, ...options.headers } });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.detail || body.title || "同步失败");
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return { response, body: response.status === 204 ? null : await response.json() };
}
const connectionStates = ["live", "pending", "none"];
function normalizeConnection(value) {
  if (!value || typeof value !== "object" || !connectionStates.includes(value.state)) return null;
  return {
    state: value.state,
    activeDevices: Number.isInteger(value.activeDevices) ? value.activeDevices : 0,
    lastSeenAt: typeof value.lastSeenAt === "string" ? value.lastSeenAt : null,
    windowSeconds: Number.isInteger(value.windowSeconds) ? value.windowSeconds : 60,
  };
}
function describeConnection(connection) {
  if (!connection) return "";
  if (connection.state === "pending") return "计时待确认：设备已失联，计时不会自动结束";
  if (connection.state === "live" && connection.activeDevices > 1) return "另一台设备在线，正在接续本轮专注";
  if (connection.state === "live") return "计时已连接";
  return "当前没有进行中的计时";
}
function setTimerConnection(value) {
  const connection = normalizeConnection(value);
  if (connection) {
    ui.timerConnection = connection;
    ui.timerConnectionNotice = describeConnection(connection);
  }
  return connection;
}
// 退出结果只依赖设备 Cookie，空间清理后仍可查询，因此不附带 X-Account-Id。
async function deviceCall(path, options = {}) {
  const response = await fetch(`/api/v1${path}`, { credentials: "same-origin", ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.detail || body.title || "操作未完成");
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return { response, body: response.status === 204 ? null : await response.json() };
}
async function refreshTimerConnection() {
  const id = currentSpace;
  if (!globalThis.indexedDB || id === "guest") { ui.timerConnection = null; ui.timerConnectionNotice = ""; return null; }
  try {
    const { body } = await callApi("/focus-timers/current", id);
    return setTimerConnection(body?.meta?.connection);
  } catch { return ui.timerConnection; }
}
async function heartbeatTimer(timerId) {
  const id = currentSpace;
  if (!globalThis.indexedDB || id === "guest" || !timerId) return null;
  try {
    const { body } = await callApi(`/focus-timers/${encodeURIComponent(timerId)}/heartbeats`, id, { method: "POST" });
    if (body?.data?.connection) setTimerConnection(body.data.connection);
    return body?.data || null;
  } catch (error) {
    if ([401, 403, 404, 410].includes(error.status)) return null;
    throw error;
  }
}
async function reconcileTimer({ sessionId, observed, deviceId = "web" } = {}) {
  const id = currentSpace;
  if (!globalThis.indexedDB || id === "guest" || !sessionId) return null;
  const record = await readSpace(id);
  if (!record || !record.dataEpoch || record.incarnation !== currentRecord?.incarnation) return null;
  const { body } = await callApi(`/focus-timers/${encodeURIComponent(sessionId)}/reconciliations`, id, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": uid() },
    body: JSON.stringify({ sessionId, observed, deviceId }),
  });
  const data = body?.data || {};
  if (data.connection) setTimerConnection(data.connection);
  // 服务器已给出终态：本机采用服务器结果，丢弃这一轮围绕旧状态的排队操作，避免回写覆盖。
  if (["server_finished", "applied"].includes(data.outcome)) {
    const saved = await changeSpace(id, (space) => {
      if (!space || space.incarnation !== record.incarnation) return space;
      const queue = (space.queue || []).filter((item) => !(item.kind === "timers" && item.id === sessionId));
      return { ...space, timer: null, queue, generation: space.generation + 1 };
    });
    if (saved) { setCurrentRecord(id, saved); if (currentSpace === id) ui.timerRevision += 1; }
    try { await pullChanges(id, record.incarnation); } catch { /* 下次同步会补齐专注记录 */ }
  } else if (
    data.outcome === "needs_decision" &&
    data.timer?.status === "running" &&
    (data.timer.id === sessionId || data.timer.sessionId === sessionId)
  ) {
    // 同一轮仍在服务器运行：采纳服务器权威快照（remainingSeconds/deadlineAt/revision），
    // 单轮正常场景因此不必停在需要用户确认；跨轮或暂停冲突仍保留 needs_decision 语义。
    const serverTimer = timerFromServer(data.timer);
    let adopted = false;
    if (serverTimer) {
      const saved = await changeSpace(id, (space) => {
        if (!space || space.incarnation !== record.incarnation) return space;
        // 本机已切换到别的轮次时不覆盖，避免把新轮次的计时改回旧轮次。
        if (space.timer?.sessionId && space.timer.sessionId !== data.timer.id) return space;
        adopted = true;
        return {
          ...space,
          timer: serverTimer,
          versions: { ...(space.versions || {}), [`timers:${data.timer.id}`]: data.timer.revision },
          generation: space.generation + 1,
        };
      });
      if (adopted && saved) { setCurrentRecord(id, saved); if (currentSpace === id) ui.timerRevision += 1; }
    }
  }
  return data;
}
// 关闭/退出时立即发出（keepalive 保证页面卸载时请求仍会离开浏览器），不等 IndexedDB。
function sendTimerDeparture({ timerId, reason = "app-close", keepalive = false } = {}) {
  const id = currentSpace, record = currentRecord;
  if (!globalThis.indexedDB || id === "guest" || !record?.account?.id || !record.dataEpoch || !timerId) return null;
  const revision = record.timer?.revision;
  const body = { reason, clientOccurredAt: new Date().toISOString(), dataEpoch: record.dataEpoch, ...(Number.isInteger(revision) ? { baseRevision: revision } : {}) };
  const headers = { "Content-Type": "application/json", "X-Account-Id": id, "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": `departure-${uid()}` };
  return fetch(`/api/v1/focus-timers/${encodeURIComponent(timerId)}/device-departures`, {
    method: "POST", credentials: "same-origin", keepalive, headers, body: JSON.stringify(body),
  }).then(async (response) => {
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    if (payload?.data?.connection) setTimerConnection(payload.data.connection);
    return payload?.data || null;
  }).catch(() => null);
}
async function refreshPendingLogouts() {
  if (!globalThis.indexedDB) return [];
  const pending = (await readControl("pendingLogouts")) || [];
  const items = [];
  for (const item of pending) {
    let timerOutcome = "pending", revoked = false, timerId;
    try {
      const { body } = await deviceCall(`/auth/logout-operations/${encodeURIComponent(item.grantId)}`);
      timerOutcome = body?.data?.timerOutcome || "pending";
      revoked = !!body?.data?.revoked;
      timerId = body?.data?.timerId;
    } catch { /* 离线或授权不属于本设备时保留待处理标记 */ }
    items.push({ accountId: item.accountId, grantId: item.grantId, timerOutcome, revoked, ...(timerId ? { timerId } : {}) });
  }
  ui.pendingLogouts = items;
  return items;
}
function setCurrentRecord(id, record, updateData = false) {
  if (currentSpace !== id) return;
  currentRecord = record;
  if (updateData) replaceVisible(record.data);
  updateIndicators(record);
}
export async function reloadCurrentAccount() {
  const id = currentSpace;
  if (id === "guest") return;
  await mutationChain;
  const existing = await readSpace(id);
  if (existing.queue?.length) throw new Error("有未同步内容，不能覆盖本地数据");
  const { body } = await callApi("/sync/snapshot", id);
  const data = normalizeSnapshot(body.data);
  const updated = await changeSpace(id, (record) => {
    if (!record || record.incarnation !== existing.incarnation || record.queue?.length || record.generation !== existing.generation) throw new Error("本地数据已变化，请重新同步");
    return { ...record, data, timer: timerFromServer(body.data.timer), dataEpoch: body.meta.dataEpoch, cursor: body.meta.cursor, dataRevision: body.meta.dataRevision, versions: versionsFromData(body.data, body.data.timer), generation: record.generation + 1 };
  });
  setCurrentRecord(id, updated, true);
  if (currentSpace === id) ui.timerRevision += 1;
}
function wireRecord(value) {
  const copy = { ...value };
  delete copy.revision;
  delete copy.clientModifiedAt;
  for (const key of ["projectId", "taskId", "dueDate"]) if (key in copy && !copy[key]) copy[key] = null;
  return copy;
}
function requestForOperation(op, record) {
  const { kind, action, id, before, after } = op;
  if (kind === "timers") {
    const headers = { "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": op.operationId, "Content-Type": "application/json" };
    if (action !== "create") {
      const revision = record.versions?.[`timers:${id}`] ?? before?.revision;
      if (!Number.isInteger(revision)) throw new Error("缺少计时版本，请先同步");
      headers["If-Match"] = `"timers-${id}-${record.dataEpoch}-${revision}"`;
    }
    return { path: action === "create" ? "/focus-timers" : `/focus-timers/${encodeURIComponent(id)}`, method: action === "create" ? "POST" : "PATCH", headers, body: JSON.stringify(op.payload) };
  }
  if (!["projects", "tasks", "settings"].includes(kind)) throw new Error("此操作暂时无法同步，已保留在本机");
  const headers = { "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": op.operationId };
  const path = kind === "settings" ? "/settings" : `/${kind}${action === "create" ? "" : `/${encodeURIComponent(id)}`}`;
  const method = action === "create" ? "POST" : action === "delete" ? "DELETE" : "PATCH";
  let body;
  if (action === "create") body = wireRecord(after);
  else {
    const revision = record.versions?.[`${kind}:${id}`] ?? before?.revision;
    if (!Number.isInteger(revision)) throw new Error("缺少服务器数据版本，请先处理同步冲突");
    headers["If-Match"] = `"${kind}-${id}-${record.dataEpoch}-${revision}"`;
    if (action === "update") {
      const original = wireRecord(before);
      const updated = wireRecord(after);
      const changes = Object.fromEntries(Object.entries(updated).filter(([key, value]) => key !== "id" && key !== "createdAt" && JSON.stringify(value) !== JSON.stringify(original[key])));
      body = { changes, clientModifiedAt: op.clientModifiedAt, deviceId: "web" };
    }
  }
  if (body) headers["Content-Type"] = "application/json";
  return { path, method, headers, body: body ? JSON.stringify(body) : undefined };
}
// 离线开轮被 409 拒绝后，把本机轮次作为候选提交；接口按操作编号去重，重复提交不会产生多个候选。
function roundCandidateBody(op) {
  const snapshot = op.after || {};
  const sessionId = snapshot.sessionId || op.id;
  const modifiedAt = op.clientModifiedAt || new Date().toISOString();
  return {
    id: sessionId,
    sessionId,
    taskId: snapshot.taskId || null,
    status: snapshot.running ? "running" : "paused",
    durationSeconds: snapshot.duration,
    remainingSeconds: snapshot.remaining,
    deadlineAt: snapshot.running && snapshot.deadline ? new Date(snapshot.deadline).toISOString() : null,
    timeZone: snapshot.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    createdAt: snapshot.createdAt || modifiedAt,
    clientModifiedAt: modifiedAt,
    deviceId: "web",
  };
}
async function submitRoundConflict(id, op, incarnation) {
  let record = await readSpace(id);
  if (!record || record.incarnation !== incarnation) throw new Error("同步队列已变化");
  let submission = op.roundSubmit;
  if (!submission) {
    submission = { operationId: uid(), body: { data: roundCandidateBody(op) } };
    record = await changeSpace(id, (existing) => {
      if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== op.operationId) throw new Error("同步队列已变化");
      return { ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, roundSubmit: submission }), generation: existing.generation + 1 };
    });
    setCurrentRecord(id, record);
  }
  const { body } = await callApi("/focus-timers/round-conflicts", id, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": submission.operationId }, body: JSON.stringify(submission.body) });
  const data = body.data || {};
  const conflictId = data.state === "open" ? data.id : data.state === "existing" && data.conflictId ? data.conflictId : null;
  const updated = await changeSpace(id, (existing) => {
    if (!existing || existing.incarnation !== incarnation) return existing;
    if (conflictId) return { ...existing, queue: existing.queue.map((item) => item.operationId === op.operationId ? { ...item, timerRoundConflict: true, roundConflictId: conflictId } : item), generation: existing.generation + 1 };
    // 服务器上这一轮已经存在（例如上一次提交成功但响应丢失），创建操作完成，不再重复提交。
    return { ...existing, queue: existing.queue.filter((item) => item.operationId !== op.operationId), versions: Number.isInteger(data.revision) && data.timer ? { ...(existing.versions || {}), [`timers:${data.timer.id}`]: data.revision } : existing.versions || {}, generation: existing.generation + 1 };
  });
  setCurrentRecord(id, updated);
  return { conflictId, record: updated };
}
async function discardRoundOperation(id, op, incarnation) {
  // 冲突已由服务器裁定：这一轮在本机围绕旧版本排队的动作不再提交，最终状态由后续同步拉取。
  const record = await changeSpace(id, (existing) => {
    if (!existing || existing.incarnation !== incarnation) return existing;
    return { ...existing, queue: existing.queue.filter((item) => !(item.kind === "timers" && item.id === op.id)), generation: existing.generation + 1 };
  });
  setCurrentRecord(id, record);
  return record;
}
async function refreshRoundConflicts(id) {
  try {
    const { body } = await callApi("/focus-timers/round-conflicts", id);
    if (currentSpace !== id) return;
    ui.roundConflictCount = (body.data || []).filter((item) => item.state === "open").length;
    if (currentRecord?.id === id) updateIndicators(currentRecord);
  } catch { /* 冲突提示只影响展示，不改变同步结果。 */ }
}
// 删除状态检查：只有当服务器明确“已删除”时才结束本机删除意图，404 只说明记录不存在，
// 不足以证明目标状态，因此保留队列并停止自动重试（needsReview）。
async function readDeletionState(accountId, kind, recordId, dataEpoch) {
  const { body } = await callApi(`/${kind}/${encodeURIComponent(recordId)}/deletion`, accountId, { headers: { "X-Data-Epoch": dataEpoch } });
  return body?.data || null;
}
async function settleDeleteOperation(accountId, record, incarnation, op, error) {
  let state = null;
  try {
    state = await readDeletionState(accountId, op.kind, op.id, record.dataEpoch);
  } catch (checkError) {
    if (checkError.code === "DATA_EPOCH_MISMATCH") {
      const updated = await changeSpace(accountId, (existing) => {
        if (!existing || existing.incarnation !== incarnation) return existing;
        return { ...existing, queue: existing.queue.map((item) => ({ ...item, staleEpoch: true })), generation: existing.generation + 1 };
      });
      setCurrentRecord(accountId, updated);
      error.message = "账号数据已重置，旧修改保留在本机，请先导出备份后处理";
      return { record: updated };
    }
    if (checkError.status === 404) {
      const updated = await changeSpace(accountId, (existing) => {
        if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== op.operationId) throw new Error("同步队列已变化");
        return { ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, needsReview: true }), generation: existing.generation + 1 };
      });
      setCurrentRecord(accountId, updated);
      error.message = "无法确认删除目标的状态，本机删除已保留；请先导出备份再处理";
      error.code = "DELETE_TARGET_UNKNOWN";
      return { record: updated };
    }
    throw checkError;
  }
  if (state?.deleted) {
    // 双方都已删除：服务端已给出“已删除”证据，结束本机删除操作即可，不需要冲突候选。
    const updated = await changeSpace(accountId, (existing) => {
      if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== op.operationId) throw new Error("同步队列已变化");
      const versions = { ...(existing.versions || {}) };
      delete versions[`${op.kind}:${op.id}`];
      return { ...existing, versions, queue: existing.queue.slice(1), generation: existing.generation + 1 };
    });
    setCurrentRecord(accountId, updated);
    return { record: updated, done: true };
  }
  // 对象还在：把本机删除意图作为显式候选提交，用户再决定保留哪一边。
  const conflictOperationId = op.conflictOperationId || uid();
  const conflictBody = op.conflictBody || { entity: op.kind, entityId: op.id, deleted: true, candidate: wireRecord(op.before || {}), clientModifiedAt: op.clientModifiedAt, deviceId: "web" };
  record = await changeSpace(accountId, (existing) => {
    if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== op.operationId) throw new Error("同步队列已变化");
    return { ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, conflictOperationId, conflictBody }), generation: existing.generation + 1 };
  });
  const submitted = await callApi("/sync/conflicts", accountId, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": conflictOperationId }, body: JSON.stringify(conflictBody) });
  record = await changeSpace(accountId, (existing) => {
    if (!existing || existing.incarnation !== incarnation) return existing;
    return { ...existing, queue: existing.queue.map((item) => item.operationId === op.operationId ? { ...item, conflictId: submitted.body.data.id } : item), generation: existing.generation + 1 };
  });
  setCurrentRecord(accountId, record);
  error.status = 409;
  error.message = "另一台设备修改了这个对象，请在账号与学习空间中选择保留哪一边";
  return { record };
}
export async function syncNow() {
  const id = currentSpace;
  if (!globalThis.indexedDB || id === "guest" || syncing) return;
  syncing = true;
  ui.syncStatus = "同步中";
  try {
    let record = await readSpace(id);
    if (!record) throw new Error("账号已在本机退出");
    if (!record.incarnation) record = await changeSpace(id, (space) => space && ({ ...space, incarnation: space.incarnation || uid() }));
    if (!record) throw new Error("账号已在本机退出");
    const incarnation = record.incarnation;
    if (!record.dataEpoch) {
      if (record.queue?.length) throw new Error("请先完成账号的首次云端加载，修改已保留在本机");
      const { body } = await callApi("/sync/snapshot", id);
      const data = normalizeSnapshot(body.data);
      record = await changeSpace(id, (existing) => {
        if (!existing || existing.incarnation !== incarnation || existing.queue?.length || existing.generation !== record.generation) throw new Error("本地数据已变化，请重新同步");
        return { ...existing, data, timer: timerFromServer(body.data.timer), cursor: body.meta.cursor, dataEpoch: body.meta.dataEpoch, dataRevision: body.meta.dataRevision, versions: versionsFromData(body.data, body.data.timer), generation: existing.generation + 1 };
      });
      setCurrentRecord(id, record, true);
      if (currentSpace === id) ui.timerRevision += 1;
    }
    while (record.queue?.length) {
      const op = record.queue[0];
      if (op.staleEpoch) throw Object.assign(new Error("账号数据已重置，旧修改保留在本机，请先导出备份后处理"), { status: 409 });
      if (op.resultExpired) throw Object.assign(new Error("服务器已执行操作但结果已过期，本机修改已保留，请导出备份并核对"), { status: 410, code: "OPERATION_RESULT_EXPIRED" });
      if (op.timerRoundConflict) {
        if (!op.roundConflictId) throw Object.assign(new Error("不同设备开启了不同轮专注，请在账号与学习空间中选择保留哪一轮"), { status: 409, code: "ACTIVE_TIMER_EXISTS" });
        let detail = null;
        try { ({ body: detail } = await callApi(`/focus-timers/round-conflicts/${encodeURIComponent(op.roundConflictId)}`, id)); }
        catch (error) {
          if (![404, 410].includes(error.status)) throw error;
          record = await discardRoundOperation(id, op, incarnation);
          continue;
        }
        // 其他设备已经处理完这个冲突：本机按裁定结果收尾，不再要求用户重复选择。
        if (detail.data.state === "open") throw Object.assign(new Error("不同设备开启了不同轮专注，请在账号与学习空间中选择保留哪一轮"), { status: 409, code: "ACTIVE_TIMER_EXISTS" });
        record = await discardRoundOperation(id, op, incarnation);
        continue;
      }
      if (op.kind === "timers" && op.action === "create" && op.roundSubmit) {
        // 上次提交候选的结果未知：先用原操作编号确认，避免重复创建候选或漏掉已有冲突。
        const submitted = await submitRoundConflict(id, op, incarnation);
        record = submitted.record;
        if (!submitted.conflictId) continue;
        throw Object.assign(new Error("不同设备开启了不同轮专注，请在账号与学习空间中选择保留哪一轮"), { status: 409, code: "ACTIVE_TIMER_EXISTS" });
      }
      if (op.needsReview) throw Object.assign(new Error("无法确认删除目标的状态，本机删除已保留；请先导出备份再处理"), { status: 409, code: "DELETE_TARGET_UNKNOWN" });
      if (op.conflictId) throw Object.assign(new Error("有冲突需要处理，本机修改已保留"), { status: 409 });
      if (!op.request) {
        const request = requestForOperation(op, record);
        record = await changeSpace(id, (existing) => {
          if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== op.operationId) throw new Error("同步队列已变化");
          return { ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, request }) };
        });
      }
      const pending = record.queue[0];
      let response, body;
      try {
        ({ response, body } = await callApi(pending.request.path, id, { method: pending.request.method, headers: pending.request.headers, body: pending.request.body }));
      } catch (error) {
        if (error.code === "ACTIVE_TIMER_EXISTS" && pending.kind === "timers" && pending.action === "create") {
          const submitted = await submitRoundConflict(id, pending, incarnation);
          record = submitted.record;
          if (!submitted.conflictId) continue;
          error.message = "不同设备开启了不同轮专注，请在账号与学习空间中选择保留哪一轮";
        }
        if (error.code === "DATA_EPOCH_MISMATCH") {
          record = await changeSpace(id, (existing) => {
            if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== pending.operationId) throw new Error("同步队列已变化");
            return { ...existing, queue: existing.queue.map((item) => ({ ...item, staleEpoch: true })) };
          });
          setCurrentRecord(id, record);
          error.message = "账号数据已重置，旧修改保留在本机，请先导出备份后处理";
        }
        if (error.code === "OPERATION_RESULT_EXPIRED") {
          record = await changeSpace(id, (existing) => {
            if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== pending.operationId) throw new Error("同步队列已变化");
            return { ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, resultExpired: true }) };
          });
          setCurrentRecord(id, record);
          error.message = "服务器已执行操作但结果已过期，本机修改已保留，请导出备份并核对";
        }
        if ((error.status === 412 || error.status === 404) && pending.action === "delete" && ["projects", "tasks"].includes(pending.kind)) {
          const settled = await settleDeleteOperation(id, record, incarnation, pending, error);
          record = settled.record;
          if (settled.done) continue;
        }
        // 并发转换同一资料（或此前删除后的重建）会遇到固定 ID 已存在。
        // 与普通版本冲突一样保留两份候选，由用户明确选择；包括服务器已删除的候选。
        if (((error.status === 412 || error.status === 404) && pending.action === "update" && ["projects", "tasks", "settings", "timers"].includes(pending.kind)) || isBriefCreateConflict(pending, error)) {
          const conflictOperationId = pending.conflictOperationId || uid();
          const action = pending.payload?.action;
          const candidate = pending.kind === "timers" ? {
            sessionId: pending.after.sessionId, taskId: pending.after.taskId || null,
            status: action === "complete" ? "completed" : action === "finish" ? "ended" : pending.after.running ? "running" : "paused",
            durationSeconds: pending.after.duration, remainingSeconds: pending.after.remaining,
            timeZone: pending.after.timeZone,
            deadlineAt: pending.after.running && pending.after.deadline ? new Date(pending.after.deadline).toISOString() : null,
            ...(["finish", "complete"].includes(action) ? { endedAt: pending.payload.clientOccurredAt } : {}),
          } : wireRecord(pending.after);
          const conflictBody = pending.conflictBody || { entity: pending.kind, entityId: pending.id, candidate, clientModifiedAt: pending.clientModifiedAt, deviceId: "web" };
          record = await changeSpace(id, (existing) => ({ ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, conflictOperationId, conflictBody }) }));
          const submitted = await callApi("/sync/conflicts", id, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": conflictOperationId }, body: JSON.stringify(conflictBody) });
          record = await changeSpace(id, (existing) => ({ ...existing, queue: existing.queue.map((item, index) => index ? item : { ...item, conflictId: submitted.body.data.id }) }));
          setCurrentRecord(id, record);
          error.status = 409;
          if (isBriefCreateConflict(pending, error)) error.message = "同一资料的任务存在不同版本，请在账号与学习空间中选择保留哪一边";
        }
        throw error;
      }
      const revision = body?.data?.revision;
      record = await changeSpace(id, (existing) => {
        if (!existing || existing.incarnation !== incarnation || existing.queue[0]?.operationId !== pending.operationId) throw new Error("同步队列已变化");
        const versions = { ...(existing.versions || {}) };
        if (Number.isInteger(revision)) versions[`${pending.kind}:${pending.id}`] = revision;
        else if (response.status === 204) delete versions[`${pending.kind}:${pending.id}`];
        const timer = pending.kind === "timers" && body?.data ? { ...existing.timer, revision: body.data.revision } : existing.timer;
        return { ...existing, timer, versions, queue: existing.queue.slice(1) };
      });
      setCurrentRecord(id, record);
    }
    if (record?.forceResync && !record.queue?.length) {
      record = await changeSpace(id, (existing) => existing && existing.incarnation === incarnation ? { ...existing, forceResync: false } : existing);
      // 撤销删除后按服务器快照重建关联；失败不影响本次同步结果，下次同步会重试。
      try { await reloadCurrentAccount(); } catch { /* 保留本地状态，下一次同步重试 */ }
      record = (await readSpace(id)) || record;
    }
    await pullChanges(id, incarnation);
    const latest = await readSpace(id);
    if (latest?.incarnation === incarnation) setCurrentRecord(id, latest);
    if (currentSpace === id) await refreshRoundConflicts(id);
  } catch (error) {
    if (currentSpace === id) {
      ui.syncStatus = ui.stalePendingCount || ui.expiredResultPendingCount || ui.timerRoundPendingCount ? "需要处理本机修改" : error.code === "DELETE_TARGET_UNKNOWN" ? "有删除待确认" : error.status === 401 || error.status === 403 ? "需要重新登录" : error.status === 409 || error.status === 412 ? "有冲突待处理" : "等待同步";
      ui.syncError = error.message;
    }
  } finally {
    syncing = false;
    if (briefRefreshAfterSync === id && currentSpace === id && currentRecord?.dataEpoch) {
      briefRefreshAfterSync = null;
      void store.refreshBriefs();
    }
    if (currentSpace !== id && currentSpace !== "guest") void syncNow();
  }
}

async function pullChanges(id, expectedIncarnation) {
  const initial = await readSpace(id);
  if (!initial || (expectedIncarnation && initial.incarnation !== expectedIncarnation)) return;
  if (initial.queue?.length) return;
  let cursor = initial.cursor || "0";
  const events = [];
  for (;;) {
    let body;
    try { ({ body } = await callApi(`/sync/changes?cursor=${encodeURIComponent(cursor)}`, id)); }
    catch (error) {
      if (["SYNC_CURSOR_EXPIRED", "DATA_EPOCH_MISMATCH"].includes(error.code) && currentSpace === id) {
        await reloadCurrentAccount();
        return;
      }
      throw error;
    }
    if (body.meta.dataEpoch !== initial.dataEpoch) {
      if (currentSpace === id) await reloadCurrentAccount();
      return;
    }
    events.push(...body.data);
    cursor = body.meta.nextCursor;
    if (!body.meta.hasMore) break;
  }
  if (!events.length && cursor === initial.cursor) return;
  const saved = await changeSpace(id, (record) => {
    if (!record || record.incarnation !== initial.incarnation || record.queue?.length || record.generation !== initial.generation || record.cursor !== initial.cursor) throw new Error("本地数据已变化，请重新同步");
    const data = plain(record.data);
    let timer = record.serverTimer || null;
    const conflicts = { ...(record.conflicts || {}) };
    for (const event of events) {
      if (event.entity === "settings" && event.data) data.settings = event.data;
      else if (["projects", "tasks", "sessions"].includes(event.entity)) {
        const list = data[event.entity];
        const index = list.findIndex((item) => item.id === event.id);
        if (event.action === "delete") { if (index >= 0) list.splice(index, 1); }
        else if (event.data) { if (index < 0) list.push(event.data); else list.splice(index, 1, event.data); }
      } else if (event.entity === "timers") {
        // 解决计时轮次冲突时，胜者与落败轮会同批到达；只有仍在进行的轮次才是当前计时。
        if (event.action === "delete" || !["running", "paused"].includes(event.data?.status)) { if (timer?.id === event.id) timer = null; }
        else timer = event.data;
      }
      else if (event.entity === "conflicts") conflicts[event.id] = event.data;
    }
    const normalized = normalizeSnapshot(data);
    return { ...record, data: normalized, timer: events.some((event) => event.entity === "timers") ? timerFromServer(timer) : record.timer, serverTimer: timer, conflicts, versions: { ...(record.versions || {}), ...versionsFromData(data, timer) }, cursor, generation: record.generation + 1 };
  });
  setCurrentRecord(id, saved, true);
  if (currentSpace === id && events.some((event) => event.entity === "timers")) ui.timerRevision += 1;
}
store.reloadCurrentAccount = reloadCurrentAccount;
store.syncNow = syncNow;
store.getLocalTimer = () => currentRecord?.timer || null;
store.getDataEpoch = () => currentRecord?.dataEpoch || null;
store.describeTimerConnection = () => describeConnection(ui.timerConnection);
store.refreshTimerConnection = refreshTimerConnection;
store.heartbeatTimer = heartbeatTimer;
store.reconcileTimer = reconcileTimer;
store.sendTimerDeparture = sendTimerDeparture;
store.refreshPendingLogouts = refreshPendingLogouts;
store.getLogoutOperation = async (grantId) => {
  const { body } = await deviceCall(`/auth/logout-operations/${encodeURIComponent(grantId)}`);
  return body?.data || null;
};
store.retryLogoutOperation = async (grantId) => {
  if (!globalThis.indexedDB) throw new Error("本机数据不可用");
  const pending = (await readControl("pendingLogouts")) || [];
  const item = pending.find((entry) => entry.grantId === grantId);
  if (!item) throw new Error("没有待重试的退出操作");
  let data;
  try {
    const response = await deviceCall(`/auth/logout-operations/${encodeURIComponent(grantId)}/retry`, { method: "POST" });
    data = response.body?.data || { grantId, revoked: true, timerOutcome: "pending" };
  } catch (error) {
    if (error.status !== 404) throw error;
    // 服务器没有保存这次退出：退回完整退出请求，幂等撤销授权并处理计时。
    const response = await callApi("/auth/logout", item.accountId, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item.body) });
    data = response.body?.data || { grantId, revoked: true, timerOutcome: "pending" };
  }
  if (data.timerOutcome !== "pending") await removePendingLogout(grantId);
  await refreshPendingLogouts();
  return data;
};
store.saveTimerAction = async (timer, action) => {
  const id = currentSpace;
  await mutationChain;
  const previous = await readSpace(id);
  if (!previous) throw new Error("账号空间已清除");
  const before = previous.timer || null;
  const snapshot = plain(timer);
  snapshot.timeZone = snapshot.timeZone || before?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const stamp = new Date().toISOString();
  const timerId = snapshot.sessionId;
  const payload = action === "create" ? {
    id: timerId, sessionId: timerId, taskId: snapshot.taskId || null, status: snapshot.running ? "running" : "paused", durationSeconds: snapshot.duration, remainingSeconds: snapshot.remaining, deadlineAt: snapshot.deadline ? new Date(snapshot.deadline).toISOString() : null, timeZone: snapshot.timeZone,
  } : { action, clientOccurredAt: action === "complete" && before?.deadline ? new Date(before.deadline).toISOString() : stamp, remainingSeconds: snapshot.remaining, ...(snapshot.deadline ? { deadlineAt: new Date(snapshot.deadline).toISOString() } : {}) };
  const operation = { kind: "timers", id: timerId, action: action === "create" ? "create" : "update", before, after: snapshot, payload, operationId: uid(), clientModifiedAt: stamp };
  const saved = await changeSpace(id, (space) => {
    if (!space) throw new Error("账号空间已清除");
    const data = plain(space.data);
    const elapsedSeconds = action === "complete" ? snapshot.duration : action === "finish" ? snapshot.duration - snapshot.remaining : 0;
    if (elapsedSeconds > 0 && !data.sessions.some((item) => item.id === timerId)) data.sessions.push({ id: timerId, date: dateKey(new Date(action === "complete" && before?.deadline || Date.now())), minutes: elapsedSeconds / 60, taskId: snapshot.taskId || "" });
    return { ...space, data, timer: snapshot, queue: id === "guest" ? space.queue : [...space.queue, operation], generation: space.generation + 1 };
  });
  if (currentSpace === id) { currentRecord = saved; replaceVisible(saved.data); updateIndicators(saved); }
  if (id !== "guest") void syncNow();
};
store.recoverConflict = async (conflictId, candidateId, baseResourceRevision, baseConflictRevision) => {
  const id = currentSpace;
  if (id === "guest") throw new Error("请先登录账号");
  await mutationChain;
  let record = await readSpace(id);
  if (!record || record.queue?.length) throw new Error("请先同步本地修改再恢复候选版本");
  const body = { candidateId, baseResourceRevision, baseConflictRevision };
  const request = record.recoveryRequest;
  if (request && (request.conflictId !== conflictId || JSON.stringify(request.body) !== JSON.stringify(body))) throw new Error("上次恢复结果尚未确认，请先重试原选择");
  const recoveryRequest = request || { conflictId, body, operationId: uid() };
  record = await changeSpace(id, (space) => {
    if (!space || space.queue?.length || space.generation !== record.generation) throw new Error("本地数据已变化，请重新同步");
    return { ...space, recoveryRequest };
  });
  try {
    await callApi(`/sync/conflicts/${encodeURIComponent(conflictId)}/recoveries`, id, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": recoveryRequest.operationId }, body: JSON.stringify(body) });
  } catch (error) {
    if ([404, 409, 410, 422].includes(error.status)) await changeSpace(id, (space) => space && space.incarnation === record.incarnation ? { ...space, recoveryRequest: null } : space);
    throw error;
  }
  await changeSpace(id, (space) => space ? { ...space, recoveryRequest: null } : null);
  await pullChanges(id);
};
store.resolveConflict = async (conflictId, selectedCandidateId, baseResourceRevision, baseConflictRevision) => {
  const id = currentSpace;
  await mutationChain;
  let record = await readSpace(id);
  const pending = record?.queue?.find((item) => item.conflictId === conflictId);
  if (!pending) {
    if (!record || record.queue?.length) throw new Error("请先同步本机修改后再处理其他设备的冲突");
    const body = { selectedCandidateId, baseResourceRevision, baseConflictRevision };
    const previous = record.remoteResolveRequest;
    if (previous && (previous.conflictId !== conflictId || JSON.stringify(previous.body) !== JSON.stringify(body))) throw new Error("前一次选择结果尚未确认，请先重试原选择");
    const request = previous || { conflictId, body, operationId: uid() };
    record = await changeSpace(id, (space) => {
      if (!space || space.queue?.length || space.generation !== record.generation) throw new Error("本地数据已变化，请重新同步");
      return { ...space, remoteResolveRequest: request };
    });
    try {
      await callApi(`/sync/conflicts/${encodeURIComponent(conflictId)}/resolve`, id, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": request.operationId }, body: JSON.stringify(body) });
    } catch (error) {
      if ([404, 409, 410, 422].includes(error.status)) await changeSpace(id, (space) => space && space.incarnation === record.incarnation ? { ...space, remoteResolveRequest: null } : space);
      throw error;
    }
    await changeSpace(id, (space) => space ? { ...space, remoteResolveRequest: null } : null);
    await pullChanges(id);
    return;
  }
  if (record.queue.some((item) => item.operationId !== pending.operationId && item.kind === pending.kind && item.id === pending.id)) throw new Error("该对象还有后续本地修改，请先导出备份，避免覆盖修改");
  const body = { selectedCandidateId, baseResourceRevision, baseConflictRevision };
  if (pending.resolveRequest && JSON.stringify(pending.resolveRequest.body) !== JSON.stringify(body)) throw new Error("前一次选择结果尚未确认，请先重试原选择");
  const resolveRequest = pending.resolveRequest || { operationId: uid(), body };
  record = await changeSpace(id, (space) => ({ ...space, queue: space.queue.map((item) => item.operationId === pending.operationId ? { ...item, resolveRequest } : item) }));
  await callApi(`/sync/conflicts/${encodeURIComponent(conflictId)}/resolve`, id, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": resolveRequest.operationId }, body: JSON.stringify(resolveRequest.body) });
  const latest = await callApi(`/sync/conflicts/${encodeURIComponent(conflictId)}`, id);
  const current = latest.body.data.current;
  if (!current) throw new Error("无法确认解决后的数据，请重试");
  const saved = await changeSpace(id, (space) => {
    const item = space.queue.find((entry) => entry.operationId === pending.operationId);
    if (!item || !item.resolveRequest) throw new Error("本地冲突状态已变化");
    const data = plain(space.data);
    if (pending.kind === "settings") data.settings = current.data;
    else if (pending.kind === "timers") {
      if (["complete", "finish"].includes(pending.payload?.action)) data.sessions = data.sessions.filter((entry) => entry.id !== pending.id);
    }
    else {
      const list = data[pending.kind];
      const index = list.findIndex((entry) => entry.id === pending.id);
      if (current.deleted) { if (index >= 0) list.splice(index, 1); }
      else if (index < 0) list.push(current.data); else list.splice(index, 1, current.data);
    }
    // 保留服务端版本意味着本机删除被撤销：删除时本地解除的关联（任务的 projectId、专注记录的 taskId）
    // 需要从服务器快照重建，否则界面会缺关联。标记后在下一次同步成功时拉取快照。
    const restoredAssociation = pending.action === "delete" && !current.deleted && (pending.kind === "projects" || pending.kind === "tasks");
    return { ...space, data: normalizeSnapshot(data), timer: pending.kind === "timers" ? timerFromServer(current.data) : space.timer, queue: space.queue.filter((entry) => entry.operationId !== pending.operationId), versions: { ...space.versions, [`${pending.kind}:${pending.id}`]: current.revision }, ...(restoredAssociation ? { forceResync: true } : {}), generation: space.generation + 1 };
  });
  setCurrentRecord(id, saved, true);
  if (id === currentSpace && pending.kind === "timers") ui.timerRevision += 1;
  if (id === currentSpace) void syncNow();
};
store.listRoundConflicts = async () => {
  const id = currentSpace;
  if (id === "guest") throw new Error("请先登录账号");
  await mutationChain;
  const { body } = await callApi("/focus-timers/round-conflicts", id);
  const items = body.data || [];
  if (currentSpace === id) {
    ui.roundConflictCount = items.filter((item) => item.state === "open").length;
    updateIndicators(currentRecord);
  }
  return items;
};
store.getRoundConflict = async (conflictId) => {
  const id = currentSpace;
  if (id === "guest") throw new Error("请先登录账号");
  await mutationChain;
  const { body } = await callApi(`/focus-timers/round-conflicts/${encodeURIComponent(conflictId)}`, id);
  return body.data;
};
store.resolveRoundConflict = async (conflictId, selectedCandidateId, baseConflictRevision, baseRounds) => {
  const id = currentSpace;
  if (id === "guest") throw new Error("请先登录账号");
  await mutationChain;
  let record = await readSpace(id);
  if (!record) throw new Error("账号空间已清除");
  const body = { selectedCandidateId, baseConflictRevision, baseRounds };
  const previous = record.roundResolveRequest;
  if (previous && (previous.conflictId !== conflictId || JSON.stringify(previous.body) !== JSON.stringify(body))) throw new Error("上次选择结果尚未确认，请先重试原选择");
  const request = previous || { conflictId, body, operationId: uid() };
  record = await changeSpace(id, (space) => {
    if (!space || space.generation !== record.generation) throw new Error("本地数据已变化，请重新同步");
    return { ...space, roundResolveRequest: request };
  });
  let result;
  try {
    const response = await callApi(`/focus-timers/round-conflicts/${encodeURIComponent(conflictId)}/resolve`, id, { method: "POST", headers: { "Content-Type": "application/json", "X-Data-Epoch": record.dataEpoch, "Idempotency-Key": request.operationId }, body: JSON.stringify(body) });
    result = response.body.data;
  } catch (error) {
    if ([404, 409, 410, 422].includes(error.status)) await changeSpace(id, (space) => space && space.incarnation === record.incarnation ? { ...space, roundResolveRequest: null } : space);
    throw error;
  }
  const saved = await changeSpace(id, (space) => {
    if (!space) throw new Error("账号空间已清除");
    const data = plain(space.data);
    const sessions = result.session && !data.sessions.some((item) => item.id === result.session.id)
      ? [...data.sessions, { id: result.session.id, date: result.session.date, minutes: result.session.minutes, taskId: result.session.taskId || "" }]
      : data.sessions;
    const created = new Set((space.queue || []).filter((item) => item.kind === "timers" && item.action === "create" && item.roundSubmit).map((item) => item.id));
    const localLost = result.loser && created.has(result.loser.id);
    const localWon = result.winner && created.has(result.winner.id);
    // 落败轮已按实际时长结算，胜者已由服务器落地；依赖旧版本的创建操作不再提交。
    const queue = (space.queue || []).filter((item) => {
      if (item.kind !== "timers") return true;
      if (localLost && item.id === result.loser.id) return false;
      if (localWon && item.id === result.winner.id && item.action === "create") return false;
      return true;
    });
    return { ...space, data: normalizeSnapshot({ ...data, sessions }), queue, timer: timerFromServer(result.winner), roundResolveRequest: null, versions: { ...(space.versions || {}), [`timers:${result.winner.id}`]: result.winner.revision }, generation: space.generation + 1 };
  });
  setCurrentRecord(id, saved, true);
  if (currentSpace === id) ui.timerRevision += 1;
  ui.roundConflictCount = Math.max(0, (ui.roundConflictCount || 0) - 1);
  await pullChanges(id);
  if (currentSpace === id) void syncNow();
  return result;
};
export function useStudyStore() {
  return store;
}

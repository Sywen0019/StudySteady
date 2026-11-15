import { computed, ref, watch } from "vue";
import { useStudyStore } from "../stores/study.js";
import { dateKey } from "../utils/date.js";

export const FOCUS_STORAGE_KEY = "studysteady-focus-v1";
const newSessionId = () =>
  `focus-${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;

/** 按真实截止时间计算剩余秒数，避免后台标签页定时回调变慢导致计时漂移；依赖可注入以便测试。 */
export function createFocusTimer({
  store = useStudyStore(),
  storage,
  now = Date.now,
  autoTick = true,
} = {}) {
  const { state, addSession, notify } = store;
  const duration = ref(state.settings.focusMinutes * 60);
  const remaining = ref(duration.value);
  const running = ref(false);
  const deadline = ref(null);
  const taskId = ref("");
  const sessionId = ref(newSessionId());
  const storageError = ref(false);
  let configuredMinutes = state.settings.focusMinutes;
  let completing = false;
  let started = false;
  let interval;
  // 后台壳层（Android）通过 hide 暂停心跳，但计时本身继续；show 恢复心跳并立即核对。
  let suspended = false;
  let heartbeatInterval;
  let lifecycleCleanup = null;
  // 同一轮只提示一次"已按服务器校正计时"，避免每次回到前台重复弹窗。
  const reconciledRounds = new Set();
  const HEARTBEAT_MS = 30000;
  if (!storage) {
    try {
      storage = globalThis.localStorage;
    } catch {
      storageError.value = true;
    }
  }
  function persist() {
    if (store.ui?.activeAccount || store.ui?.switchingSpace) return;
    try {
      if (!storage) {
        storageError.value = true;
        return;
      }
      storage.setItem(
        FOCUS_STORAGE_KEY,
        JSON.stringify({
          duration: duration.value,
          remaining: remaining.value,
          running: running.value,
          deadline: deadline.value,
          taskId: taskId.value,
          sessionId: sessionId.value,
          configuredMinutes,
          started,
        }),
      );
      storageError.value = false;
    } catch {
      storageError.value = true;
    }
  }
  function reset() {
    running.value = false;
    deadline.value = null;
    configuredMinutes = state.settings.focusMinutes;
    duration.value = configuredMinutes * 60;
    remaining.value = duration.value;
    sessionId.value = newSessionId();
    reconciledRounds.clear();
    started = false;
    persist();
  }
  function finish() {
    if (completing || !running.value) return;
    completing = true;
    const revision = store.ui?.accountRevision;
    // 先记录再重置；若两步之间关闭页面，恢复时仍用同一编号，由数据层去重。
    const minutes = duration.value / 60;
    const complete = (recorded) => {
      if (revision !== store.ui?.accountRevision) return;
      reset();
      completing = false;
      if (recorded !== false) notify(`真棒！完成了 ${minutes} 分钟专注，起来休息一下吧。`);
    };
    const failed = () => {
      if (revision !== store.ui?.accountRevision) return;
      completing = false;
      storageError.value = true;
      notify("专注记录尚未保存，请检查设备存储。", "error");
    };
    try {
      if (store.ui?.activeAccount) {
        const snapshot = { duration: duration.value, remaining: 0, running: false, deadline: null, taskId: taskId.value, sessionId: sessionId.value, configuredMinutes };
        store.saveTimerAction(snapshot, "complete").then(complete, failed);
        return;
      }
      const recorded = addSession(minutes, taskId.value, {
        id: sessionId.value,
        date: dateKey(new Date(deadline.value)),
      });
      if (recorded && typeof recorded.then === "function") recorded.then(complete, failed);
      else complete(recorded);
    } catch { failed(); }
  }
  function tick() {
    if (!running.value) return;
    remaining.value = Math.max(0, Math.ceil((deadline.value - now()) / 1000));
    if (remaining.value === 0) finish();
  }
  function toggle() {
    if (completing) return;
    if (store.ui?.activeAccount) {
      if (running.value) {
        tick();
        if (completing) return;
      }
      const nextRunning = !running.value;
      const nextDeadline = nextRunning ? now() + remaining.value * 1000 : null;
      const snapshot = { duration: duration.value, remaining: remaining.value, running: nextRunning, deadline: nextDeadline, taskId: taskId.value, sessionId: sessionId.value, configuredMinutes, revision: store.getLocalTimer()?.revision };
      const action = started ? (nextRunning ? "resume" : "pause") : "create";
      const revision = store.ui?.accountRevision;
      completing = true;
      store.saveTimerAction(snapshot, action).then(() => {
        if (revision !== store.ui?.accountRevision) return;
        running.value = nextRunning;
        deadline.value = nextDeadline;
        started = true;
        completing = false;
      }, () => { if (revision !== store.ui?.accountRevision) return; completing = false; storageError.value = true; notify("计时进度尚未保存，请重试。", "error"); });
      return;
    }
    if (running.value) {
      tick();
      if (!running.value) return;
      running.value = false;
      deadline.value = null;
    } else {
      if (remaining.value <= 0) reset();
      deadline.value = now() + remaining.value * 1000;
      running.value = true;
      started = true;
    }
    persist();
  }
  function confirmReset() {
    if (completing) return;
    if (running.value) {
      tick();
      if (completing) return;
    }
    if (store.ui?.activeAccount && started) {
      const snapshot = { duration: duration.value, remaining: remaining.value, running: false, deadline: null, taskId: taskId.value, sessionId: sessionId.value, configuredMinutes, revision: store.getLocalTimer()?.revision };
      const revision = store.ui?.accountRevision;
      completing = true;
      store.saveTimerAction(snapshot, "finish").then(() => { if (revision !== store.ui?.accountRevision) return; reset(); completing = false; notify("已结束专注并保存实际时长"); }, () => { if (revision !== store.ui?.accountRevision) return; completing = false; storageError.value = true; notify("计时进度尚未保存，请重试。", "error"); });
      return;
    }
    const elapsed = duration.value - remaining.value;
    if (started && elapsed > 0) {
      const revision = store.ui?.accountRevision;
      completing = true;
      const done = () => { if (revision !== store.ui?.accountRevision) return; reset(); completing = false; notify("已结束专注并保存实际时长"); };
      const failed = () => { if (revision !== store.ui?.accountRevision) return; completing = false; storageError.value = true; notify("专注记录尚未保存，请重试。", "error"); };
      try {
        const result = addSession(elapsed / 60, taskId.value, { id: sessionId.value, date: dateKey(new Date(now())) });
        if (result && typeof result.then === "function") result.then(done, failed); else done();
      } catch { failed(); }
      return;
    }
    reset();
    notify("专注计时已重置");
  }

  function restore() {
   completing = false;
   try {
    const raw = storage?.getItem(FOCUS_STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (
        saved &&
        Number.isInteger(saved.duration) &&
        saved.duration >= 60 &&
        saved.duration <= 7200 &&
        Number.isInteger(saved.remaining) &&
        saved.remaining >= 0 &&
        saved.remaining <= saved.duration &&
        typeof saved.running === "boolean" &&
        (!saved.running ||
          (Number.isFinite(saved.deadline) &&
            saved.deadline > 0 &&
            saved.deadline <= now() + saved.duration * 1000 + 1000))
      ) {
        duration.value = saved.duration;
        remaining.value = saved.remaining;
        running.value = saved.running;
        deadline.value = saved.running ? saved.deadline : null;
        taskId.value =
          typeof saved.taskId === "string" &&
          state.tasks.some((task) => task.id === saved.taskId)
            ? saved.taskId
            : "";
        sessionId.value =
          typeof saved.sessionId === "string" && saved.sessionId
            ? saved.sessionId
            : newSessionId();
        configuredMinutes = saved.configuredMinutes || saved.duration / 60;
        started = saved.started ?? (!!store.ui?.activeAccount || saved.running || saved.remaining < saved.duration);
        // 页面关闭期间若修改过设置，空闲或暂停中的旧计时应改用新的专注时长。
        if (!store.ui?.activeAccount && !running.value && configuredMinutes !== state.settings.focusMinutes)
          reset();
        else {
          persist();
          tick();
        }
      } else reset();
    } else reset();
   } catch {
    storageError.value = true;
   }
  }
  restore();

  const canSync = () =>
    !!store.ui?.activeAccount &&
    !store.ui?.switchingSpace &&
    globalThis.navigator?.onLine !== false &&
    typeof store.heartbeatTimer === "function";
  function timerSessionId() {
    const local = typeof store.getLocalTimer === "function" ? store.getLocalTimer() : null;
    return local?.sessionId || sessionId.value || "";
  }
  function swallow(result) {
    if (result && typeof result.catch === "function") result.catch(() => {});
  }
  function heartbeatNow() {
    if (suspended || !started || !canSync()) return;
    const id = timerSessionId();
    if (!id) return;
    swallow(store.heartbeatTimer(id));
  }
  function reconcileNow() {
    if (suspended || !started || !store.ui?.activeAccount || globalThis.navigator?.onLine === false) return;
    if (typeof store.reconcileTimer !== "function") return;
    if (running.value) tick();
    // tick() 可能刚刚完成本轮并已重置：此时没有需要核对的本机轮次。
    if (!started) return;
    const id = timerSessionId();
    if (!id) return;
    const revision = store.ui?.accountRevision;
    swallow(
      store.reconcileTimer({
        sessionId: id,
        observed: {
          status: running.value ? "running" : "paused",
          remainingSeconds: remaining.value,
          occurredAt: new Date(now()).toISOString(),
        },
        deviceId: "web",
      }).then((data) => {
        if (!data || revision !== store.ui?.accountRevision) return;
        if (["server_finished", "applied"].includes(data.outcome)) {
          reset();
          notify(data.outcome === "server_finished" ? "服务器上的这轮专注已结束，已按云端记录同步" : "已核对并保存离线专注记录");
        } else if (data.outcome === "needs_decision") {
          const serverTimer = data.timer;
          const sameRound =
            !!serverTimer &&
            (serverTimer.id === id || serverTimer.sessionId === id);
          // 同一轮仍在服务器运行：数据层已采纳服务器权威快照，只提示一次校正结果；
          // 只有跨轮或暂停等真正需要选择的冲突才继续提示用户确认。
          if (sameRound && serverTimer.status === "running") {
            if (!reconciledRounds.has(id)) {
              reconciledRounds.add(id);
              notify("已按服务器校正计时");
            }
          } else {
            notify("本机与云端计时不一致，已保留本机状态，请确认后再继续", "error");
          }
        }
      }),
    );
  }
  function heartbeatLoop() {
    if (suspended || globalThis.navigator?.onLine === false) return;
    if (!store.ui?.activeAccount) return;
    if (started && timerSessionId()) heartbeatNow();
    else if (typeof store.refreshTimerConnection === "function") swallow(store.refreshTimerConnection());
  }
  function startHeartbeat() {
    if (!autoTick || heartbeatInterval || suspended) return;
    heartbeatInterval = setInterval(heartbeatLoop, HEARTBEAT_MS);
    heartbeatInterval.unref?.();
  }
  function pauseHeartbeat() {
    suspended = true;
    clearInterval(heartbeatInterval);
    heartbeatInterval = undefined;
  }
  function resumeHeartbeat() {
    // 只恢复周期心跳；立即心跳+核对由 show/visibilitychange 显式触发，避免重复请求。
    suspended = false;
    startHeartbeat();
  }
  function reportDeparture(reason = "app-close") {
    if (!started || !store.ui?.activeAccount || typeof store.sendTimerDeparture !== "function") return false;
    const id = timerSessionId();
    if (!id) return false;
    swallow(store.sendTimerDeparture({ timerId: id, reason, keepalive: true }));
    return true;
  }

  const stopSettingsWatch = watch(
    () => state.settings.focusMinutes,
    () => {
      if (!store.ui?.activeAccount && !running.value) reset();
    },
  );
  const stopTaskWatch = watch(taskId, persist, { flush: "sync" });
  const stopTaskListWatch = watch(
    () => taskId.value && state.tasks.some((task) => task.id === taskId.value),
    (exists) => {
      if (!store.ui?.switchingSpace && !store.ui?.activeAccount && taskId.value && !exists) taskId.value = "";
    },
    { flush: "sync" },
  );
  const stopDataWatch = watch(() => store.ui?.dataRevision, reset, {
    flush: "sync",
  });
  const stopAccountWatch = watch(() => [store.ui?.accountRevision, store.ui?.timerRevision], restore, { flush: "sync" });
  if (autoTick) {
    interval = setInterval(tick, 500);
    interval.unref?.();
    startHeartbeat();
    if (globalThis.window && globalThis.document) {
      const onVisible = () => {
        // 回到前台立即心跳并核对；切到后台/锁屏不下发任何"关闭"信号（FR-TIMER-16/17）。
        if (globalThis.document.visibilityState !== "visible" || suspended) return;
        heartbeatNow();
        reconcileNow();
      };
      const onPageHide = (event) => {
        // 只有真正离开页面（含关闭标签页/窗口）才上报关闭；往返缓存不算关闭。
        if (event?.persisted) return;
        suspended = true;
        reportDeparture("app-close");
      };
      const onOnline = () => heartbeatNow();
      globalThis.document.addEventListener("visibilitychange", onVisible);
      globalThis.window.addEventListener("pagehide", onPageHide);
      globalThis.window.addEventListener("online", onOnline);
      lifecycleCleanup = () => {
        globalThis.document.removeEventListener("visibilitychange", onVisible);
        globalThis.window.removeEventListener("pagehide", onPageHide);
        globalThis.window.removeEventListener("online", onOnline);
      };
    }
  }
  return {
    duration,
    remaining,
    running,
    deadline,
    taskId,
    storageError,
    toggle,
    reset,
    confirmReset,
    tick,
    label: computed(
      () =>
        `${String(Math.floor(remaining.value / 60)).padStart(2, "0")}:${String(remaining.value % 60).padStart(2, "0")}`,
    ),
    progress: computed(() =>
      Math.max(0, Math.min(100, (1 - remaining.value / duration.value) * 100)),
    ),
    tasks: computed(() => state.tasks.filter((task) => task.status !== "done")),
    heartbeatNow,
    heartbeatLoop,
    reconcileNow,
    pauseHeartbeat,
    resumeHeartbeat,
    reportDeparture,
    dispose() {
      clearInterval(interval);
      clearInterval(heartbeatInterval);
      lifecycleCleanup?.();
      stopSettingsWatch();
      stopTaskWatch();
      stopTaskListWatch();
      stopDataWatch();
      stopAccountWatch();
    },
  };
}

// 页面组件只获取共享实例；切换路由不会创建新计时器，也不会中断当前专注。
let timer;
export function useFocusTimer() {
  if (!timer) {
    const store = useStudyStore();
    timer = createFocusTimer({ store, storage: globalThis.indexedDB ? store.timerStorage : undefined });
  }
  return timer;
}

import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { changeSpace, readSpace } from "../stores/localDatabase.js";
import { callApi, useStudyStore } from "../stores/study.js";

const empty = () => ({ generation: "", epoch: "", lastSequence: 0, turns: [], pending: [] });
const json = (method, value, headers = {}) => ({
  method, body: JSON.stringify(value), headers: { "Content-Type": "application/json", ...headers },
});
const changed = (error) => ["ASSISTANT_HISTORY_CHANGED", "DATA_EPOCH_MISMATCH"].includes(error.code);
const operationResultExpired = (error) => error.code === "OPERATION_RESULT_EXPIRED";

export function useDashboardAssistant() {
  const { ui } = useStudyStore();
  const accountId = computed(() => ui.activeAccount?.kind === "personal" ? ui.activeAccount.id : "");
  const cache = ref(empty());
  const online = ref(navigator.onLine !== false);
  const syncError = ref("");
  const initialized = ref(false);
  let scope = 0;
  let inFlight = null;

  const turns = computed(() => {
    const map = new Map(cache.value.turns.map((turn) => [turn.id, turn]));
    for (const { turn } of cache.value.pending) if (!map.has(turn.id)) map.set(turn.id, turn);
    return [...map.values()].slice(-50);
  });

  const current = (session) => session.scope === scope && accountId.value === session.id;

  function publish(session, record) {
    if (current(session) && record?.incarnation === session.incarnation) cache.value = record.assistantHistory || empty();
  }

  async function forSession() {
    const session = { id: accountId.value, scope };
    if (!session.id) return null;
    const record = await readSpace(session.id);
    if (!current(session) || !record) return null;
    return { ...session, incarnation: record.incarnation, record };
  }

  async function storeHistory(session, update) {
    const record = await changeSpace(session.id, (previous) => {
      if (!previous || previous.incarnation !== session.incarnation) return previous;
      return { ...previous, assistantHistory: update(previous.assistantHistory || empty()) };
    });
    publish(session, record);
    return record?.incarnation === session.incarnation ? record.assistantHistory : null;
  }

  async function pull(session, base) {
    const { body } = await callApi("/assistant/history", session.id);
    const { generation, lastSequence, turns: rows } = body.data;
    const epoch = body.meta.dataEpoch;
    return storeHistory(session, (existing) => {
      const same = existing.generation === generation && existing.epoch === epoch;
      if (same && existing.lastSequence > lastSequence) return existing;
      if (!same && (existing.generation !== base.generation || existing.epoch !== base.epoch)) return existing;
      const received = new Set(rows.map(({ id }) => id));
      return { generation, epoch, lastSequence, turns: rows, pending: same ? existing.pending.filter((entry) => !received.has(entry.turn.id)) : [] };
    });
  }

  async function reconcile() {
    const session = await forSession();
    if (!session) return;
    publish(session, session.record);
    if (!online.value) return;
    let latest = await pull(session, session.record.assistantHistory || empty());
    if (!current(session) || !latest) return;
    initialized.value = true;
    const { generation, epoch } = latest;
    for (const entry of latest.pending) {
      if (!current(session)) return;
      try {
        await callApi("/assistant/history", session.id, json("POST", {
          historyGeneration: generation, turn: entry.turn, receipt: entry.receipt,
        }, { "X-Data-Epoch": epoch, "Idempotency-Key": `assistant-turn-${entry.turn.id}` }));
      } catch (error) {
        if (changed(error) || operationResultExpired(error)) {
          if (operationResultExpired(error)) {
            latest = await storeHistory(session, (history) => ({ ...history, pending: history.pending.filter(({ turn }) => turn.id !== entry.turn.id) }));
          }
          if (latest) await pull(session, latest);
          return;
        }
        throw error;
      }
    }
    if (latest.pending.length) await pull(session, latest);
  }

  function sync() {
    if (inFlight) return inFlight;
    const started = scope;
    const task = reconcile().then(() => {
      if (started === scope) syncError.value = "";
    }).catch((error) => {
      if (started === scope) syncError.value = error instanceof TypeError ? "暂时无法同步对话。" : error.message;
    }).finally(() => { if (inFlight === task) inFlight = null; });
    inFlight = task;
    return task;
  }

  watch(accountId, () => {
    scope += 1;
    inFlight = null;
    cache.value = empty();
    syncError.value = "";
    initialized.value = false;
    void sync();
  }, { immediate: true, flush: "sync" });

  function refreshOnline() {
    online.value = navigator.onLine !== false;
    if (online.value && document.visibilityState === "visible") void sync();
  }

  onMounted(() => {
    window.addEventListener("online", refreshOnline);
    window.addEventListener("offline", refreshOnline);
    window.addEventListener("focus", refreshOnline);
    document.addEventListener("visibilitychange", refreshOnline);
  });
  onUnmounted(() => {
    scope += 1;
    window.removeEventListener("online", refreshOnline);
    window.removeEventListener("offline", refreshOnline);
    window.removeEventListener("focus", refreshOnline);
    document.removeEventListener("visibilitychange", refreshOnline);
  });

  async function request(path, bodyFactory, method = "POST") {
    if (!accountId.value) throw new Error("请登录正式账号使用问答");
    if (!online.value) throw new Error("连接网络后可以继续提问。");
    // Send the previous turn before asking a follow-up so the server can use it.
    const session = await forSession();
    if (!session) return null;
    if (!initialized.value || path === "/ask" && cache.value.pending.length) await sync();
    if (!current(session)) return null;
    const history = cache.value;
    if (!history.generation) throw new Error(syncError.value || "对话尚未就绪，请重试。");
    if (path === "/ask" && history.pending.length) throw new Error("上一条问答尚未同步，请先重试同步。");
    try {
      const { body } = await callApi(`/assistant${path}`, session.id, json(method, {
        historyGeneration: history.generation, ...bodyFactory(),
      }, method === "DELETE" ? { "X-Data-Epoch": history.epoch, "Idempotency-Key": `assistant-clear-${history.generation}` } : {}));
      if (!current(session)) return null;
      if (method === "DELETE") {
        await storeHistory(session, (existing) => existing.generation === history.generation ? empty() : existing);
        await sync();
        return true;
      }
      if (body.data.turn) {
        const { turn, receipt } = body.data;
        const entry = { turn, receipt };
        const saved = await storeHistory(session, (existing) => {
          if (existing.generation !== history.generation || existing.epoch !== history.epoch) return existing;
          return { ...existing, pending: [...existing.pending.filter((item) => item.turn.id !== turn.id), entry] };
        });
        if (!current(session) || saved?.generation !== history.generation) return null;
        // A snapshot fetch may already have been in flight when this turn was saved.
        if (inFlight) await inFlight;
        if (current(session)) void sync();
      }
      return current(session) ? body.data : null;
    } catch (error) {
      if (!current(session)) return null;
      if (changed(error)) await sync();
      throw error;
    }
  }

  return {
    accountId, online, initialized, turns, syncError, sync,
    pending: computed(() => cache.value.pending.length),
    ask: (question, taskToken) => request("/ask", () => ({ question, turnId: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`, ...(taskToken ? { taskToken } : {}) })),
    preview: (question, taskIds) => request("/task-preview", () => ({ question, taskIds })),
    clear: () => request("/history", () => ({}), "DELETE"),
  };
}

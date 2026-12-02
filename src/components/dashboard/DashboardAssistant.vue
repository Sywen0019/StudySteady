<script setup>
import { computed, nextTick, ref, watch } from "vue";
import { MessageCircle, Send } from "lucide-vue-next";
import BaseModal from "../ui/BaseModal.vue";
import { useDashboardAssistant } from "../../composables/useDashboardAssistant.js";
import { STATUS_OPTIONS, useStudyStore } from "../../stores/study.js";
import { dateKey } from "../../utils/date.js";

const store = useStudyStore();
const assistant = useDashboardAssistant();
const { accountId, online, turns, pending, syncError } = assistant;
const draft = ref("");
const selected = ref([]);
const picker = ref(false);
const preview = ref(null);
const busy = ref(false);
const issue = ref("");
const note = ref(null);
const clearing = ref(false);
const filter = ref("");
const input = ref(null);
const taskFilter = ref(null);
const confirmButton = ref(null);
const log = ref(null);
let scope = 0;

const quick = [
  { label: "今天专注多久", question: "我今天专注了多久？", metric: "focus" },
  { label: "今日待办", question: "我今天有哪些待办？", metric: "today" },
  { label: "逾期任务", question: "我有哪些逾期任务？", metric: "overdue" },
];
const labels = { general: "学习讲解", site: "网站指南", source: "资料依据", personal: "我的学习" };
const taskStatus = Object.fromEntries(STATUS_OPTIONS.map(({ label, value }) => [value, label]));
const tasks = computed(() => {
  const query = filter.value.trim().toLowerCase();
  return store.state.tasks.filter((task) => selected.value.includes(task.id) || task.title.toLowerCase().includes(query));
});

function resetSelection() {
  picker.value = false;
  preview.value = null;
  selected.value = [];
  filter.value = "";
}

watch(accountId, () => {
  scope += 1;
  draft.value = "";
  note.value = null;
  issue.value = "";
  busy.value = false;
  clearing.value = false;
  resetSelection();
}, { flush: "sync" });

watch(() => turns.value.at(-1)?.id, async () => {
  await nextTick();
  if (log.value) log.value.scrollTop = log.value.scrollHeight;
});

async function startPicker() {
  if (!draft.value.trim()) {
    issue.value = "先输入你想讨论的问题。";
    input.value?.focus();
    return;
  }
  if (!online.value) {
    issue.value = "连接网络后才能获取任务预览。";
    return;
  }
  issue.value = "";
  picker.value = true;
  preview.value = null;
  await nextTick();
  if (!busy.value) taskFilter.value?.focus();
}

async function cancelSelection() {
  resetSelection();
  note.value = null;
  issue.value = "";
  await nextTick();
  input.value?.focus();
}

function errorMessage(error) {
  return error instanceof TypeError ? "暂时无法连接学习助手，请重试。" : error.message;
}

async function makePreview() {
  if (!selected.value.length || busy.value) return;
  const started = scope;
  busy.value = true;
  issue.value = "";
  try {
    const result = await assistant.preview(draft.value.trim(), selected.value);
    if (result && started === scope) {
      preview.value = result;
    }
  } catch (error) {
    if (started === scope) issue.value = errorMessage(error);
  } finally {
    if (started === scope) {
      busy.value = false;
      if (preview.value) { await nextTick(); confirmButton.value?.focus(); }
    }
  }
}

async function send(token) {
  const question = draft.value.trim();
  if (!question || busy.value) return;
  const started = scope;
  busy.value = true;
  issue.value = "";
  note.value = null;
  try {
    const result = await assistant.ask(question, token);
    if (!result || started !== scope) return;
    if (result.status === "needs_tasks") {
      note.value = { question, text: result.message };
      await startPicker();
    } else if (result.turn) {
      draft.value = "";
      resetSelection();
    } else {
      issue.value = result.message;
    }
  } catch (error) {
    if (started !== scope) return;
    issue.value = errorMessage(error);
    if (error.code === "ASSISTANT_PREVIEW_CHANGED") preview.value = null;
  } finally {
    if (started === scope) {
      busy.value = false;
      await nextTick();
      if (!picker.value) input.value?.focus();
      else if (!preview.value) taskFilter.value?.focus();
    }
  }
}

function cachedMetric({ question, metric }) {
  const today = dateKey();
  let text;
  if (metric === "focus") {
    const minutes = store.state.sessions.filter((item) => item.date === today).reduce((sum, item) => sum + item.minutes, 0);
    text = `今天已记录 ${Number(minutes.toFixed(1))} 分钟专注。`;
  } else {
    const rows = store.state.tasks.filter((task) => task.status !== "done" && task.dueDate && (metric === "today" ? task.dueDate === today : task.dueDate < today));
    const label = metric === "today" ? "今日待办" : "逾期任务";
    text = rows.length ? `${label}有 ${rows.length} 项。\n${rows.slice(0, 8).map((task) => `• ${task.title}（${task.dueDate}）`).join("\n")}` : `暂无${label}。`;
  }
  note.value = { question, text, cached: true };
  issue.value = "";
}

async function runQuick(item) {
  if (busy.value) return;
  if (!online.value) {
    cachedMetric(item);
    return;
  }
  draft.value = item.question;
  await send();
}

async function clearHistory() {
  const started = scope;
  busy.value = true;
  issue.value = "";
  try {
    if (await assistant.clear()) {
      note.value = null;
      resetSelection();
      clearing.value = false;
    }
  } catch (error) {
    if (started === scope) { clearing.value = false; issue.value = errorMessage(error); }
  } finally {
    if (started === scope) busy.value = false;
  }
}
</script>

<template>
  <section class="assistant-panel" aria-labelledby="assistant-title">
    <header class="assistant-heading">
      <div>
        <h2 id="assistant-title"><MessageCircle :size="20" aria-hidden="true" /> 学习助手</h2>
        <p v-if="accountId">可以问学习知识、网站操作，也可以查自己的学习进度。</p>
        <p v-else>登录正式账号后，就可以在这里提问。</p>
      </div>
      <button v-if="!accountId" class="btn btn-primary" type="button" @click="store.ui.accountPrompt = 'login'">登录提问</button>
      <button v-else-if="turns.length" class="btn btn-ghost" type="button" :disabled="busy || !online" @click="clearing = true">清空对话</button>
    </header>
    <nav class="assistant-help" aria-label="网站操作指引">
      <RouterLink to="/projects">管理任务</RouterLink>
      <RouterLink to="/analytics">查看学习统计</RouterLink>
      <RouterLink to="/settings">备份与恢复</RouterLink>
    </nav>
    <template v-if="accountId">
      <p v-if="!online" class="assistant-meta" role="status">当前离线，可以查看本机对话和学习统计。</p>
      <div v-if="syncError || pending" class="assistant-meta assistant-tools" role="status">
        <span>{{ syncError || `${pending} 条对话待同步` }}</span>
        <button type="button" class="btn btn-ghost" :disabled="!online || busy" @click="assistant.sync()">重试同步</button>
      </div>
      <div v-if="turns.length || note" ref="log" class="assistant-log" role="log" aria-label="学习助手对话" tabindex="0">
        <article v-for="turn in turns" :key="turn.id" class="assistant-turn">
          <p class="assistant-question">{{ turn.question }}</p>
          <div class="assistant-response">
            <p v-if="turn.message">{{ turn.message }}</p>
            <div v-for="(section, index) in turn.sections" :key="index" class="assistant-section">
              <strong class="assistant-meta">{{ labels[section.kind] }}</strong>
              <p>{{ section.text }}</p>
              <details v-for="(cite, citeIndex) in section.citations" :key="citeIndex">
                <summary>查看依据 · {{ cite.title }}</summary>
                <blockquote>{{ cite.quote }}</blockquote>
                <RouterLink v-if="section.kind === 'site'" :to="cite.url">打开{{ cite.title }}</RouterLink>
                <a v-else :href="cite.url" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>
              </details>
            </div>
          </div>
        </article>
        <article v-if="note" class="assistant-turn">
          <p class="assistant-question">{{ note.question }}</p>
          <div class="assistant-response">
            <strong v-if="note.cached" class="assistant-meta">本机缓存，可能尚未同步</strong>
            <p>{{ note.text }}</p>
          </div>
        </article>
      </div>
      <div v-if="!picker" class="assistant-tools assistant-presets">
        <button v-for="item in quick" :key="item.metric" class="btn btn-secondary" type="button" :disabled="busy" @click="runQuick(item)">{{ item.label }}</button>
      </div>
      <form v-if="!picker" class="assistant-form" @submit.prevent="send()">
        <label for="assistant-question">问题</label>
        <textarea id="assistant-question" ref="input" v-model="draft" class="input" rows="2" maxlength="2000" placeholder="例如：怎样用番茄钟复习？" :disabled="busy" required />
        <div class="assistant-tools">
          <button class="btn btn-primary" type="submit" :disabled="busy || !online || !draft.trim()"><Send :size="15" aria-hidden="true" />发送</button>
          <button class="btn btn-ghost" type="button" :disabled="busy || !online" @click="startPicker">选择任务</button>
        </div>
      </form>
      <section v-else class="assistant-preview" aria-label="选择并确认任务">
        <h3>{{ preview ? '发送内容预览' : '选择要讨论的任务' }}</h3>
        <p>{{ draft.trim() }}</p>
        <template v-if="!preview">
          <label for="assistant-task-filter">搜索本空间任务</label>
          <input id="assistant-task-filter" ref="taskFilter" v-model="filter" class="input" :disabled="busy" />
          <p v-if="!tasks.length">没有匹配的任务。</p>
          <fieldset v-else class="assistant-task-list" :disabled="busy">
            <legend>已选 {{ selected.length }} / 5</legend>
            <label v-for="task in tasks" :key="task.id"><input v-model="selected" type="checkbox" :value="task.id" :disabled="selected.length >= 5 && !selected.includes(task.id)" />{{ task.title }}</label>
          </fieldset>
          <div class="assistant-tools">
            <button class="btn btn-primary" type="button" :disabled="busy || !selected.length" @click="makePreview">预览发送内容</button>
            <button class="btn btn-secondary" type="button" :disabled="busy" @click="cancelSelection">取消</button>
          </div>
        </template>
        <template v-else>
          <ul class="assistant-preview-list">
            <li v-for="(task, index) in preview.tasks" :key="index"><strong>{{ task.title }}</strong> · {{ taskStatus[task.status] || task.status }} · {{ task.dueDate || '无截止日' }} · 预计 {{ task.estimatedMinutes }} 分钟</li>
          </ul>
          <details v-if="preview.context.prior_memory || preview.context.older_context.length || preview.context.recent_context.length">
            <summary>查看将一起发送的对话上下文</summary>
            <p v-if="preview.context.prior_memory">{{ preview.context.prior_memory }}</p>
            <div v-for="(turn, index) in [...preview.context.older_context, ...preview.context.recent_context]" :key="index" class="assistant-section">
              <strong>{{ turn.question }}</strong><p>{{ turn.answer }}</p>
            </div>
          </details>
          <p class="assistant-meta">问题、上面的任务字段和所列上下文将发送给模型。问答记录会同步到你的其他设备。</p>
          <div class="assistant-tools">
            <button ref="confirmButton" class="btn btn-primary" type="button" :disabled="busy || !online" @click="send(preview.token)">确认发送</button>
            <button class="btn btn-secondary" type="button" :disabled="busy" @click="cancelSelection">取消</button>
          </div>
        </template>
      </section>
      <p v-if="busy" class="assistant-meta" role="status">正在处理…</p>
      <p v-if="issue" class="assistant-issue" role="alert">{{ issue }}</p>
    </template>
    <BaseModal v-if="clearing" title="清空对话？" description="该账号在所有设备上的学习助手对话都会清除。" @close="!busy && (clearing = false)">
      <template #footer>
        <button type="button" class="btn btn-secondary" :disabled="busy" @click="clearing = false">取消</button>
        <button type="button" class="btn btn-primary" :disabled="busy" @click="clearHistory">确认清空</button>
      </template>
    </BaseModal>
  </section>
</template>

<style scoped>
.assistant-panel { display: grid; gap: 14px; padding: 20px 22px; margin: 18px 0; border: 1px solid var(--glass-edge); border-radius: 16px; background: var(--surface); min-width: 0; }
.assistant-heading { display: flex; align-items: start; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.assistant-heading h2 { display: flex; align-items: center; gap: 8px; font-size: 18px; margin-bottom: 4px; }
.assistant-heading p, .assistant-meta { font-size: 13px; color: var(--muted); }
.assistant-tools, .assistant-help { display: flex; align-items: center; gap: 8px 15px; flex-wrap: wrap; }
.assistant-help { font-size: 13px; }
.assistant-panel a { color: var(--green); text-decoration: underline; text-underline-offset: 3px; }
.assistant-log { overflow: auto; max-height: 420px; display: grid; gap: 14px; padding: 6px 8px 8px 2px; }
.assistant-turn { min-width: 0; display: grid; gap: 6px; }
.assistant-question, .assistant-response { border: 1px solid var(--glass-edge); border-radius: 12px; padding: 9px 12px; overflow-wrap: anywhere; white-space: pre-wrap; }
.assistant-question { justify-self: end; max-width: 88%; background: var(--surface-soft); }
.assistant-response { display: grid; gap: 8px; }
.assistant-section + .assistant-section { border-top: 1px solid var(--glass-edge); padding-top: 8px; }
.assistant-section summary { cursor: pointer; }
.assistant-section blockquote { border-left: 2px solid var(--green); margin: 5px 0; padding: 4px 10px; }
.assistant-presets .btn { padding: 4px 10px; min-height: 32px; font-size: 13px; }
.assistant-form, .assistant-preview { display: grid; gap: 8px; }
.assistant-preview { border: 1px solid var(--glass-edge); border-radius: 12px; padding: 14px; overflow-wrap: anywhere; }
.assistant-preview-list { padding-inline-start: 23px; margin: 0; }
.assistant-preview details { white-space: pre-wrap; }
.assistant-task-list { display: grid; gap: 6px; max-height: 200px; overflow: auto; padding: 8px; }
.assistant-task-list label { display: flex; gap: 8px; align-items: baseline; }
.assistant-issue { color: var(--danger, #aa3322); }
@media (max-width: 600px) { .assistant-panel { padding: 16px; } }
</style>

<script setup>
import { computed, reactive, ref, watch } from "vue";
import PageHeader from "../components/ui/PageHeader.vue";
import { useStudyStore } from "../stores/study.js";

const store = useStudyStore();
const { state, ui } = store;
const tab = ref("inbox");
const draft = reactive({ topics: "", excludeWords: "", sources: [], projectTopics: {} });
const question = reactive({});
const answer = reactive({});
const asking = reactive({});
const error = ref("");
const canAsk = computed(() => ui.activeAccount?.kind === "personal");
const SEARCH_QUERY_LIMIT = 128;
watch(() => ui.briefPreparing, (preparing, _, onCleanup) => {
  if (!preparing) return;
  const timer = setInterval(() => {
    if (document.visibilityState === "visible" && navigator.onLine && ui.briefStatus !== "loading") {
      void store.refreshBriefs();
    }
  }, 3000);
  onCleanup(() => clearInterval(timer));
}, { immediate: true });
let askScope = 0;
watch(() => ui.activeAccount?.id, () => {
  askScope += 1;
  for (const entry of [question, answer, asking]) Object.keys(entry).forEach((key) => delete entry[key]);
}, { flush: "sync" });
const sourceOptions = [{ id: "python", name: "Python 官方博客" }, { id: "vue", name: "Vue 官方博客" }];
const parseList = (s) => [...new Set(s.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean))];
const feedback = (id) => store.briefFeedback[id] || {};
const savedTask = (id) => state.tasks.find((task) => task.source?.document_id === id);
const visible = computed(() => tab.value === "library"
  ? store.briefDocuments.filter((doc) => feedback(doc.id).favorite)
  : store.briefToday.filter((doc) => !feedback(doc.id).ignored));
watch(() => store.briefPreferences, (prefs) => {
  draft.topics = (prefs.topics || []).join(", ");
  draft.excludeWords = (prefs.excludeWords || []).join(", ");
  draft.sources = [...(prefs.sources || [])];
  draft.projectTopics = Object.fromEntries(state.projects.map((project) => [project.id, (prefs.projectTopics?.[project.id] || []).join(", ")]));
}, { immediate: true });
function reason(doc) {
  const match = store.briefReasons?.[doc.id];
  if (!match) return "此前推荐";
  return [...(match.topics || []).map((x) => `主题：${x}`), ...(match.projects || []).map((x) => `项目：${x.name}`)].join(" · ") || "此前推荐";
}
async function savePreferences() {
  try {
    error.value = "";
    await store.updateBriefPreferences({ topics: parseList(draft.topics), excludeWords: parseList(draft.excludeWords), sources: [...draft.sources], projectTopics: Object.fromEntries(Object.entries(draft.projectTopics).map(([id, value]) => [id, parseList(value)])) });
    await store.refreshBriefs();
    tab.value = "inbox";
  } catch (err) { error.value = err.message || "保存失败"; }
}
async function setFeedback(id, patch) {
  try { await store.setBriefFeedback(id, patch); } catch (err) { error.value = err.message || "保存失败"; }
}
function toggleQuestion(id) {
  if (!canAsk.value) { ui.accountPrompt = "login"; return; }
  if (!question[id]) question[id] = { open: true, text: "", allowWeb: false, query: "" };
  else question[id].open = !question[id].open;
}
async function submitQuestion(doc) {
  if (!canAsk.value) { ui.accountPrompt = "login"; return; }
  const form = question[doc.id];
  const query = form.query.trim();
  if (!form.text.trim()) { error.value = "请输入问题。"; return; }
  if (form.allowWeb && !query) { error.value = "请输入同意发送的公开检索词。"; return; }
  if (form.allowWeb && [...query].length > SEARCH_QUERY_LIMIT) { error.value = "公开检索词最多 128 个字符，请缩短后再确认。"; return; }
  error.value = "";
  asking[doc.id] = true;
  const scope = askScope;
  try {
    const result = await store.askBrief(doc.id, form.text.trim(), form.allowWeb, form.allowWeb ? query : "");
    if (scope === askScope) answer[doc.id] = result;
  } catch (err) {
    if (scope === askScope) answer[doc.id] = { status: "failed", gap: err.message || "问答失败", claims: [], steps: [], search_results: [] };
  } finally {
    if (scope === askScope) asking[doc.id] = false;
  }
}
function openDraft(id) {
  try { store.openBriefTaskDraft(id); } catch (err) { error.value = err.message || "无法打开任务草案"; }
}
const statusText = { answered: "已依据资料回答", insufficient_evidence: "证据不足", search_failed: "联网补证失败", failed: "生成失败", unconfigured: "模型未配置" };
const stepText = { local_search: "检索本地资料", answer: "生成回答", web_search: "联网搜索", search: "联网搜索", recheck: "重新检索", local_search_after_web: "检索补充正文", answer_after_web: "依据补充资料回答" };
</script>

<template>
  <div class="brief-page">
    <PageHeader title="学习简报" eyebrow="LEARNING BRIEF" description="发现可信资料，核对原文后再决定如何学习。" />
    <nav class="brief-tabs" aria-label="学习简报栏目">
      <button type="button" :aria-pressed="tab === 'inbox'" @click="tab = 'inbox'">学习收件箱</button>
      <button type="button" :aria-pressed="tab === 'library'" @click="tab = 'library'">资料库</button>
      <button type="button" :aria-pressed="tab === 'settings'" @click="tab = 'settings'">简报偏好</button>
    </nav>
    <p v-if="error" class="brief-message" role="alert">{{ error }}</p>
    <section v-if="tab === 'settings'" class="brief-panel">
      <h2>简报偏好</h2>
      <p>主题和项目关联只保存在你的学习空间；摘要服务只接收公共资料。</p>
      <form class="brief-form" @submit.prevent="savePreferences">
        <label>主题 <span>（逗号分隔）</span><input v-model="draft.topics" placeholder="例如 python, vue" /></label>
        <fieldset><legend>来源（不选择表示全部）</legend><label v-for="source in sourceOptions" :key="source.id" class="brief-check"><input v-model="draft.sources" type="checkbox" :value="source.id" /> {{ source.name }}</label></fieldset>
        <label>排除词 <span>（逗号分隔）</span><input v-model="draft.excludeWords" placeholder="不感兴趣的词" /></label>
        <fieldset><legend>项目关联主题（逗号分隔）</legend><p v-if="!state.projects.length">创建项目后可在此关联主题。</p><label v-for="project in state.projects" :key="project.id">{{ project.name }}<input v-model="draft.projectTopics[project.id]" :aria-label="`${project.name}的主题`" /></label></fieldset>
        <button class="brief-primary" type="submit">保存偏好</button>
      </form>
    </section>
    <template v-else>
      <div class="brief-toolbar"><p>{{ tab === 'inbox' ? '每天最多推荐三条，忽略的资料仍占当日名额。' : '收藏的外部资料，与个人笔记分别管理。' }}</p><button type="button" :disabled="ui.briefStatus === 'loading'" @click="store.refreshBriefs()">刷新简报</button></div>
      <p v-if="ui.briefStatus === 'loading'" role="status">正在读取资料…</p>
      <p v-if="ui.briefPreparing" role="status">正在准备首批官方资料。完成后会自动更新。</p>
      <p v-if="ui.briefError" role="status" class="brief-message">{{ ui.briefError }}。可继续查看已保存的资料。</p>
      <p v-if="!visible.length && ui.briefStatus !== 'loading' && !ui.briefPreparing" class="brief-panel">{{ tab === 'inbox' ? '暂无匹配资料。请在简报偏好中设置主题或稍后刷新。' : '还没有收藏资料。' }}</p>
      <article v-for="doc in visible" :key="doc.id" class="brief-panel brief-card">
        <div class="brief-meta">{{ doc.source_name }} · 发布时间：{{ doc.published_at || '未知' }} · 约 {{ doc.reading_minutes || 1 }} 分钟 · {{ feedback(doc.id).read ? '已读' : '未读' }}</div>
        <h2>{{ doc.title }}</h2><p class="brief-meta">{{ reason(doc) }}</p>
        <a :href="doc.url" target="_blank" rel="noopener noreferrer" @click="setFeedback(doc.id, { read: true })">打开原文 ↗</a>
        <div v-if="doc.summary?.status === 'ready'" class="brief-summary">
          <p>{{ doc.summary.text }}</p>
          <p class="brief-meta">模型：{{ doc.summary.model || '未知' }} · 生成时间：{{ doc.summary.generated_at || '未知' }}<span v-if="doc.summary.cached"> · 缓存结果</span></p>
          <div v-for="(claim, index) in doc.summary.claims" :key="index" class="brief-claim"><p>{{ claim.text }}</p><details v-for="(citation, n) in claim.citations" :key="n"><summary>查看证据 {{ citation.paragraph_id }}</summary><blockquote>{{ citation.quote }}</blockquote><a :href="citation.url" target="_blank" rel="noopener noreferrer">查看引用原文 ↗</a></details></div>
        </div>
        <p v-else class="brief-message">{{ doc.summary?.error || '摘要尚未生成' }}，仍可查看原文。</p>
        <div class="brief-actions">
          <button type="button" @click="setFeedback(doc.id, { read: !feedback(doc.id).read })">{{ feedback(doc.id).read ? '标为未读' : '标为已读' }}</button>
          <button type="button" @click="setFeedback(doc.id, { favorite: !feedback(doc.id).favorite })">{{ feedback(doc.id).favorite ? '取消收藏' : '收藏' }}</button>
          <button type="button" @click="setFeedback(doc.id, { ignored: !feedback(doc.id).ignored })">{{ feedback(doc.id).ignored ? '取消忽略' : '忽略' }}</button>
          <button class="brief-primary" type="button" @click="openDraft(doc.id)">{{ savedTask(doc.id) ? '查看任务' : '加入计划' }}</button>
          <button type="button" :aria-expanded="canAsk ? !!question[doc.id]?.open : undefined" @click="toggleQuestion(doc.id)">{{ canAsk ? '围绕这条资料提问' : '登录后提问' }}</button>
        </div>
        <form v-if="question[doc.id]?.open" class="brief-form brief-question" @submit.prevent="submitQuestion(doc)">
          <label>问题<textarea v-model="question[doc.id].text" rows="3" required /></label>
          <label class="brief-check"><input v-model="question[doc.id].allowWeb" type="checkbox" /> 证据不足时联网补充</label>
          <label v-if="question[doc.id].allowWeb">公开检索词<input v-model="question[doc.id].query" required /><small>最多 128 个字符。提交即确认，仅在本地证据不足时发送这段检索词。</small></label>
          <button type="submit" class="brief-primary" :disabled="asking[doc.id]">{{ asking[doc.id] ? '正在查找证据…' : '提交问题' }}</button>
        </form>
        <section v-if="answer[doc.id]" class="brief-answer" aria-live="polite">
          <h3>{{ statusText[answer[doc.id].status] || answer[doc.id].status }}</h3>
          <p v-if="answer[doc.id].steps?.length" class="brief-meta">执行步骤：{{ answer[doc.id].steps.map((step) => stepText[step] || step).join(' → ') }}</p>
          <div v-if="answer[doc.id].search_results?.length"><strong>搜索结果</strong><ul><li v-for="(item, i) in answer[doc.id].search_results" :key="i"><a :href="item.url" target="_blank" rel="noopener noreferrer">{{ item.title || item.url }}</a></li></ul></div>
          <p v-if="answer[doc.id].gap">{{ answer[doc.id].gap }}</p>
          <div v-for="(claim, i) in answer[doc.id].claims" :key="i" class="brief-claim"><p>{{ claim.text }}</p><details v-for="(citation, n) in claim.citations" :key="n"><summary>查看采用的证据 {{ citation.paragraph_id }}</summary><blockquote>{{ citation.quote }}</blockquote><a :href="citation.url" target="_blank" rel="noopener noreferrer">查看引用原文 ↗</a></details></div>
        </section>
      </article>
    </template>
  </div>
</template>
<style scoped>
.brief-page { max-width: 1000px; margin: 0 auto; padding-bottom: 40px; }
.brief-tabs,.brief-actions,.brief-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.brief-tabs { margin: 20px 0; }
.brief-toolbar { justify-content: space-between; margin: 18px 0; }
button { border: 1px solid var(--glass-edge); border-radius: 10px; padding: 9px 13px; background: var(--surface); color: inherit; cursor: pointer; }
button:disabled { opacity: .6; cursor: wait; }
button[aria-pressed="true"], .brief-primary { background: var(--green); color: white; }
.brief-panel { margin: 14px 0; padding: 22px; border: 1px solid var(--glass-edge); border-radius: 18px; background: var(--surface); }
.brief-card h2 { margin: 10px 0; font-size: 20px; overflow-wrap: anywhere; }
.brief-meta, small { font-size: 13px; opacity: .75; }
.brief-summary, .brief-answer, .brief-question { margin: 20px 0; }
.brief-claim { margin: 12px 0; }
blockquote { margin: 10px 0; padding: 10px 14px; border-left: 3px solid var(--green); overflow-wrap: anywhere; }
a { color: var(--green); overflow-wrap: anywhere; }
.brief-message { padding: 12px; border-radius: 10px; background: var(--surface-soft); }
.brief-form { display: grid; gap: 15px; margin-top: 18px; }
.brief-form label:not(.brief-check) { display: grid; gap: 6px; }
.brief-form input:not([type="checkbox"]), .brief-form textarea { width: 100%; padding: 10px; border: 1px solid var(--glass-edge); border-radius: 9px; background: var(--surface); color: inherit; font: inherit; }
fieldset { border: 1px solid var(--glass-edge); border-radius: 10px; padding: 14px; }
fieldset label { margin: 8px 0; }
.brief-check { display: flex; align-items: center; gap: 8px; }
.brief-form button { justify-self: start; }
@media (max-width: 600px) { .brief-panel { padding: 16px; } .brief-actions button { flex: 1 1 auto; } }
</style>

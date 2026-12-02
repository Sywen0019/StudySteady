<script setup>
import { onMounted, onUnmounted, ref, watch } from "vue";
import AppSidebar from "./components/layout/AppSidebar.vue";
import AppTopbar from "./components/layout/AppTopbar.vue";
import TaskEditor from "./components/tasks/TaskEditor.vue";
import ProjectEditor from "./components/projects/ProjectEditor.vue";
import ConfirmDialog from "./components/ui/ConfirmDialog.vue";
import ToastMessage from "./components/ui/ToastMessage.vue";
import AccountModal from "./components/layout/AccountModal.vue";
import { useStudyStore } from "./stores/study";
import { useFocusTimer } from "./composables/useFocusTimer.js";
import { useAppLifecycle } from "./composables/useAppLifecycle.js";
const store = useStudyStore();
const { state, ui, notify } = store;
// 在根组件初始化共享计时器，即使当前不在总览页，也能恢复并完成上一次专注。
useFocusTimer();
// 只安装一次 window.__studysteadyLifecycle(kind)，供 Android 壳层转发 show/hide/quit。
useAppLifecycle();
const menuOpen = ref(false);
const emailAction = ref(null);
const media = window.matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  // 主题偏好可能是 system，根节点只接收最终的 light/dark，CSS 变量据此切换。
  document.documentElement.dataset.theme =
    state.settings.theme === "system"
      ? media.matches
        ? "dark"
        : "light"
      : state.settings.theme;
}
watch(() => state.settings.theme, applyTheme, { immediate: true });
// 目录只包含公共资料；空间切换后按新的本地偏好计算当天推荐。
watch(() => ui.activeAccount?.id || "guest", () => { void store.loadBriefs(); }, { immediate: true });
onMounted(() => {
  media.addEventListener("change", applyTheme);
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const bind = fragment.get("bind"), reset = fragment.get("reset");
  if (bind || reset) {
    emailAction.value = { action: bind ? "verify" : "reset", token: bind || reset };
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  }
  if (ui.storageError)
    notify("浏览器存储不可用或数据损坏，请到设置中导出备份。", "error");
});
onUnmounted(() => media.removeEventListener("change", applyTheme));
</script>
<template>
  <div class="app-shell">
    <a class="skip-link" href="#main-content">跳到主要内容</a
    ><AppSidebar :open="menuOpen" @close="menuOpen = false" />
    <div class="app-main" :inert="menuOpen || undefined">
      <AppTopbar :menu-open="menuOpen" @menu="menuOpen = !menuOpen" />
      <div v-if="ui.storageError" class="storage-alert" role="alert">
        本地数据暂时无法保存或读取，请先备份当前学习记录。
        <RouterLink to="/settings">前往数据备份 →</RouterLink>
      </div>
      <main id="main-content" class="page-content"><RouterView /></main>
      <footer class="app-footer">
        <span>一点点积累，慢慢成为更好的自己。</span
        ><span>Made for your next small step. <i>✳</i></span>
      </footer>
    </div>
    <TaskEditor v-if="ui.taskModal" /><ProjectEditor
      v-if="ui.projectModal"
    /><ConfirmDialog /><ToastMessage /><AccountModal v-if="emailAction" :initial-action="emailAction.action" :token="emailAction.token" @close="emailAction = null" />
  </div>
</template>

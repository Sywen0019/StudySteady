import { createApp } from "vue";
import App from "./App.vue";
import router from "./router";
import { useStudyStore } from "./stores/study.js";
import "./assets/styles.css";

const store = useStudyStore();
try {
  await store.initializeStorage();
} catch (error) {
  store.ui.storageError = true;
  store.notify(error.message || "本地数据暂时无法读取，请检查设备存储。", "error");
}
createApp(App).use(router).mount("#app");

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {
    store.notify("离线资源暂未准备好，请联网后重试。", "error");
  });
}

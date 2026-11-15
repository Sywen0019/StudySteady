<script setup>
import { ref } from "vue";
import {
  onBackPress,
  onHide,
  onReady,
  onResize,
  onShow,
  onUnload,
} from "@dcloudio/uni-app";

const websiteUrl = "https://studysteady.pages.dev/";
const webviewStyles = ref({});

// #ifdef APP-PLUS
function updateWebviewBounds() {
  if (plus.os.name !== "Android") return;

  // 原生 WebView 独立于网页布局，需直接避让沉浸式状态栏。
  const { statusBarHeight } = uni.getWindowInfo();
  const inset = plus.navigator.isImmersedStatusbar()
    ? Math.max(0, Number(statusBarHeight) || 0)
    : 0;
  const top = `${inset}px`;
  if (webviewStyles.value.top === top) return;

  // 由 top/bottom 决定高度，避免下移后仍占满屏幕而裁切底部。
  webviewStyles.value = { top, bottom: "0px" };
}

// ---------------------------------------------------------------------------
// 原生生命周期 → 网页钩子（BACKEND_WORKPLAN.md 5.8，FR-TIMER-16/17，AC-38）
//
// show = 恢复心跳并核对计时；hide = 停止心跳但不结束计时；quit = 上报明确关闭。
// 壳层只调用网页暴露的 window.__studysteadyLifecycle(kind)，不直接调 API。
// 做不到：系统杀进程、断电、飞行模式不会触发任何回调，服务端只能按心跳超时
// 进入待确认；后台、锁屏与真正关闭在此壳层里无法互相区分。
// ---------------------------------------------------------------------------
const LIFECYCLE_HOOK = "__studysteadyLifecycle";
const LIFECYCLE_KINDS = ["show", "hide", "quit"];
const SHELL_STATE_KEY = "__studysteadyShellState";
const DELIVERY_RETRY_MS = 300;
const DELIVERY_MAX_RETRY = 20;
const QUIT_DELIVERY_DELAY_MS = 250;
const BACK_CONFIRM_WINDOW_MS = 2000;

const queuedKinds = [];
let lastKind = "";
let quitRequested = false;
let exitScheduled = false;
let lastBackPressAt = 0;
let deliveryTimer = null;
let deliveryAttempts = 0;

function normalizeKind(rawKind) {
  return LIFECYCLE_KINDS.indexOf(rawKind) >= 0 ? rawKind : "";
}

function looksLikeRemotePage(webview) {
  try {
    const url =
      webview && typeof webview.getURL === "function" ? webview.getURL() : "";
    return typeof url === "string" && /^https?:\/\//i.test(url);
  } catch (error) {
    return false;
  }
}

function collectChildWebviews() {
  try {
    const current = plus.webview.currentWebview();
    if (!current || typeof current.children !== "function") return [];
    const children = current.children();
    return Array.isArray(children) ? children : [];
  } catch (error) {
    console.warn("[StudySteady] 读取子 WebView 失败", error);
    return [];
  }
}

// <web-view> 在 App 端是承载远程网页的子 WebView。优先用子窗口，其次按远程地址
// 在全部窗口里查找；找不到就保持排队，绝不把脚本注入到壳层页面自身。
function resolveTargetWebview() {
  const children = collectChildWebviews();
  for (const child of children) {
    if (looksLikeRemotePage(child)) return child;
  }

  try {
    const all = plus.webview.all() || [];
    for (const view of all) {
      if (view && looksLikeRemotePage(view)) return view;
    }
  } catch (error) {
    console.warn("[StudySteady] 枚举 WebView 失败", error);
  }

  return null;
}

// kind 只来自上面的固定枚举，仍然用 JSON.stringify 生成字符串字面量，
// 保证任何内容都逃不出代码边界（引号、反斜杠、换行都会被正确转义）。
//
// 注入的脚本自带一次短等待：WebView 已就绪但远程网页的脚本还没定义钩子时，
// 先把 kind 排进网页侧的队列，最多 10 秒（200ms × 50）内补发；超时丢弃并
// 在控制台留痕，避免无限轮询。
function buildLifecycleScript(kind) {
  const kindLiteral = JSON.stringify(kind);
  const hookLiteral = JSON.stringify(LIFECYCLE_HOOK);
  const stateLiteral = JSON.stringify(SHELL_STATE_KEY);
  return [
    "(function () {",
    `  var kind = ${kindLiteral};`,
    `  var hookName = ${hookLiteral};`,
    `  var stateKey = ${stateLiteral};`,
    "  var WAIT_MS = 200;",
    "  var MAX_WAIT = 50;",
    "  var state = window[stateKey];",
    '  if (!state || typeof state !== "object") {',
    "    state = { queue: [], timer: null, attempts: 0 };",
    "    window[stateKey] = state;",
    "  }",
    "  function stopWaiting() {",
    "    if (state.timer) {",
    "      clearInterval(state.timer);",
    "      state.timer = null;",
    "    }",
    "  }",
    "  function flushQueue() {",
    "    var hook = window[hookName];",
    '    if (typeof hook !== "function") {',
    "      state.attempts += 1;",
    "      if (state.attempts >= MAX_WAIT) {",
    "        if (state.queue.length > 0) {",
    "          window.__studysteadyShellDropped = state.queue.splice(0);",
    '          console.warn("[StudySteady] 网页未暴露 " + hookName + "，已放弃投递", window.__studysteadyShellDropped);',
    "        }",
    "        stopWaiting();",
    "      }",
    "      return;",
    "    }",
    "    var pending = state.queue.splice(0);",
    "    stopWaiting();",
    "    for (var index = 0; index < pending.length; index += 1) {",
    "      try {",
    "        hook(pending[index]);",
    "      } catch (error) {",
    '        console.error("[StudySteady] 生命周期回调执行失败", error);',
    "      }",
    "    }",
    "  }",
    "  state.queue.push(kind);",
    "  state.attempts = 0;",
    '  if (typeof window[hookName] === "function") {',
    "    flushQueue();",
    "    return;",
    "  }",
    "  if (!state.timer) {",
    "    state.timer = setInterval(flushQueue, WAIT_MS);",
    "  }",
    "})();",
  ].join("\n");
}

function deliverKind(kind) {
  const target = resolveTargetWebview();
  if (!target || typeof target.evalJS !== "function") return false;

  try {
    target.evalJS(buildLifecycleScript(kind));
    return true;
  } catch (error) {
    console.warn("[StudySteady] 生命周期钩子注入失败", error);
    return false;
  }
}

function stopDeliveryRetry() {
  if (deliveryTimer) {
    clearTimeout(deliveryTimer);
    deliveryTimer = null;
  }
  deliveryAttempts = 0;
}

function scheduleDeliveryRetry() {
  if (deliveryTimer) return;

  if (deliveryAttempts >= DELIVERY_MAX_RETRY) {
    console.warn(
      "[StudySteady] WebView 始终未就绪，生命周期事件未送达",
      queuedKinds.slice(),
    );
    queuedKinds.length = 0;
    if (!quitRequested) lastKind = "";
    return;
  }

  deliveryTimer = setTimeout(() => {
    deliveryTimer = null;
    deliveryAttempts += 1;
    flushQueuedKinds();
  }, DELIVERY_RETRY_MS);
}

function flushQueuedKinds() {
  while (queuedKinds.length > 0) {
    if (!deliverKind(queuedKinds[0])) {
      scheduleDeliveryRetry();
      return;
    }
    queuedKinds.shift();
  }
  stopDeliveryRetry();
}

function queueKind(kind) {
  if (kind === "quit") {
    // 还没送出的前台状态被退出取代：网页从未收到它们，不必补发。
    queuedKinds.length = 0;
    queuedKinds.push("quit");
    return;
  }

  const lastIndex = queuedKinds.length - 1;
  if (lastIndex >= 0 && queuedKinds[lastIndex] !== "quit") {
    // 网页未就绪时只保留最新的前台状态，避免恢复后再补发过期的 hide。
    queuedKinds[lastIndex] = kind;
    return;
  }
  queuedKinds.push(kind);
}

function dispatchKind(rawKind) {
  const kind = normalizeKind(rawKind);
  if (!kind) return;
  if (quitRequested) return;

  if (kind === "quit") {
    quitRequested = true;
    queueKind("quit");
  } else {
    if (kind === lastKind) return;
    queueKind(kind);
  }

  lastKind = kind;
  deliveryAttempts = 0;
  flushQueuedKinds();
}

function requestQuit(trigger) {
  dispatchKind("quit");

  if (queuedKinds.length > 0) {
    console.warn(
      `[StudySteady] 关闭通知未能送达网页（${trigger}），本次只能依赖服务端心跳超时进入待确认`,
    );
  }

  if (exitScheduled) return;
  exitScheduled = true;

  // evalJS 只是把脚本排进 WebView 的 JS 队列，立即退出可能来不及执行；
  // 稍等一小段时间再退出，但投递仍无保证（进程被系统杀掉时无法拦截）。
  setTimeout(() => {
    try {
      plus.runtime.quit();
    } catch (error) {
      console.warn("[StudySteady] plus.runtime.quit 调用失败", error);
    }
  }, QUIT_DELIVERY_DELAY_MS);
}

function handleShow() {
  dispatchKind("show");
}

function handleHide() {
  dispatchKind("hide");
}

function handleReady() {
  flushQueuedKinds();
}

function handleBackPress(options) {
  // 单页壳层：Android 硬件返回键默认直接退出应用。改为二次确认，
  // 保证退出前先尝试上报 quit（系统杀进程、断电等场景仍无法拦截）。
  if (options && options.from && options.from !== "backbutton") return false;

  const now = Date.now();
  if (lastBackPressAt > 0 && now - lastBackPressAt <= BACK_CONFIRM_WINDOW_MS) {
    lastBackPressAt = 0;
    requestQuit("backbutton");
    return true;
  }

  lastBackPressAt = now;
  uni.showToast({
    title: "再按一次退出",
    icon: "none",
    duration: BACK_CONFIRM_WINDOW_MS,
  });
  return true;
}

function handleUnload() {
  stopDeliveryRetry();
  queuedKinds.length = 0;
  lastBackPressAt = 0;
}

updateWebviewBounds();
onShow(updateWebviewBounds);
onResize(updateWebviewBounds);

onShow(handleShow);
onHide(handleHide);
onReady(handleReady);
onResize(flushQueuedKinds);
onBackPress(handleBackPress);
onUnload(handleUnload);
// #endif
</script>

<template>
  <web-view
    :src="websiteUrl"
    :webview-styles="webviewStyles"
    :update-title="false"
  />
</template>

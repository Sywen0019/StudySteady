import { useFocusTimer } from "./useFocusTimer.js";

// Android 壳层通过 WebView evalJS 调用 window.__studysteadyLifecycle(kind)，
// 只由网页决定生命周期的业务含义；壳层不直接调用 API（WP7 契约）。
//   show：恢复心跳、立即心跳并核对本机与云端计时
//   hide：停止心跳但绝不结束计时（后台/锁屏不等同于关闭）
//   quit：按明确关闭上报 reason:"app-close"（是否结束由服务器按接续规则决定）
const KINDS = ["show", "hide", "quit"];

export function createAppLifecycle({ timer = useFocusTimer(), target = globalThis.window } = {}) {
  const handle = (kind) => {
    if (!KINDS.includes(kind)) return false;
    try {
      if (kind === "show") {
        timer.resumeHeartbeat?.();
        timer.heartbeatNow?.();
        timer.reconcileNow?.();
      } else if (kind === "hide") {
        timer.pauseHeartbeat?.();
      } else {
        timer.reportDeparture?.("app-close");
      }
      return true;
    } catch {
      // 壳层调用不能因为网页内部异常而崩溃；返回 false 供壳层记录。
      return false;
    }
  };
  handle.kinds = [...KINDS];
  if (target) target.__studysteadyLifecycle = handle;
  return {
    handle,
    dispose() {
      if (target && target.__studysteadyLifecycle === handle) delete target.__studysteadyLifecycle;
    },
  };
}

// 页面只安装一次；重复调用返回同一实例，避免覆盖壳层持有的函数引用。
let lifecycle;
export function useAppLifecycle() {
  if (!lifecycle) lifecycle = createAppLifecycle();
  return lifecycle;
}

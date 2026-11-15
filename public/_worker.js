function problem(status, code, title) {
  return Response.json({ type: "about:blank", status, code, title }, {
    status,
    headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    // 在替换上游 Origin 之前，先校验浏览器请求的真实来源。
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) {
      return problem(403, "ORIGIN_REJECTED", "请求来源不受信任");
    }

    let backend;
    try {
      backend = new URL(env.BACKEND_ORIGIN);
      if (backend.protocol !== "https:" || backend.username || backend.password ||
          backend.pathname !== "/" || backend.search || backend.hash || backend.origin === url.origin) {
        throw new Error("无效的后端地址");
      }
    } catch {
      return problem(503, "BACKEND_UNAVAILABLE", "请在 Pages 中配置有效的 BACKEND_ORIGIN");
    }

    const target = new URL(backend.origin);
    target.pathname = url.pathname;
    target.search = url.search;
    const headers = new Headers(request.headers);
    headers.delete("Host");
    if (origin) headers.set("Origin", backend.origin);
    // Cookie、账号、幂等键、数据代次和 If-Match 均随原请求传递。
    try {
      const response = await fetch(target, {
        method: request.method,
        headers,
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
        redirect: "manual",
        signal: request.signal,
        duplex: "half",
      });
      const result = new Response(response.body, response);
      result.headers.set("Cache-Control", "no-store");
      return result;
    } catch {
      return problem(502, "BACKEND_UNAVAILABLE", "本机后端暂时无法连接，请检查 Express 和 Tunnel");
    }
  },
};

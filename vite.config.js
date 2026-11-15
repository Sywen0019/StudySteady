import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { createHash } from "node:crypto";

function offlineAssets() {
  return {
    name: "studysteady-offline-assets",
    enforce: "post",
    apply: "build",
    generateBundle(_, bundle) {
      const files = Object.keys(bundle).filter((name) => /\.(?:html|js|css|svg|woff2?)$/.test(name)).sort();
      const digest = createHash("sha256");
      for (const name of files) {
        const item = bundle[name];
        digest.update(name).update(item.type === "chunk" ? item.code : item.source);
      }
      const cacheName = `studysteady-assets-${digest.digest("hex").slice(0, 16)}`;
      const assets = [...new Set(["/index.html", "/favicon.svg", ...files.map((name) => `/${name}`)])];
      const source = `const CACHE=${JSON.stringify(cacheName)};\nconst ASSETS=${JSON.stringify(assets)};\n` +
        `self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(ASSETS))));\n` +
        `self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith('studysteady-assets-')&&key!==CACHE).map(key=>caches.delete(key))))));\n` +
        `self.addEventListener('fetch',event=>{const request=event.request;const url=new URL(request.url);if(request.method!=='GET'||url.origin!==self.location.origin||url.pathname==='/api'||url.pathname.startsWith('/api/'))return;if(request.mode==='navigate'){event.respondWith(caches.open(CACHE).then(cache=>cache.match('/index.html')).then(response=>response||fetch(request)));return;}if(ASSETS.includes(url.pathname)){event.respondWith(caches.open(CACHE).then(cache=>cache.match(request,{ignoreSearch:true})).then(response=>response||fetch(request)));}});\n`;
      this.emitFile({ type: "asset", fileName: "sw.js", source });
    },
  };
}

export default defineConfig({
  plugins: [vue(), offlineAssets()],
  server: {
    proxy: {
      "/api": {
        target: process.env.VITE_API_PROXY_TARGET || "http://127.0.0.1:3001",
        changeOrigin: false,
      },
    },
  },
});

// ============================================================
// Service Worker：PWA 主屏 / 离线外壳缓存
//
// 策略：条件请求式 network-first —— 在线时向服务器验证，但不再重新下载未变的文件：
//   fetch 使用 { cache: "no-cache" }（允许本地副本 + 强制向服务器验证）。
//   服务器返回 304 Not Modified 时，浏览器直接复用本地副本，几乎零流量；
//   内容真变了（200）才下载新文件。语义仍是"永远拿最新"，但启动耗时降一个量级。
//
//   ★ 2026-12-07 性能修正：旧实现用 { cache: "reload" }，每次启动都强制重新下载
//     全部外壳文件。data.js 线上 gzip 后 1.34MB（4.4MB 原文），手机上每次冷启动
//     都要重下一次，这是"启动慢"的主因。改条件请求后，未变更时单文件仅 ~300 字节。
//
// 缓存名取自 version.json 的版本号：版本变化 → 新缓存名 →
//   activate 自动删除旧缓存，无需手改本文件常量。
// ============================================================

const DEFAULT_CACHE_NAME = "reviewer-shell-default";
let CACHE_NAME = DEFAULT_CACHE_NAME;

const SHELL = [
  "./",
  "./index.html",
  "./app.js",
  "./sync.js",
  "./state-safety.js",
  "./stats.js",
  "./cloud-sync.js",
  "./update.js",
  "./knowledge-studio/web/build/data.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
  "./hamster-clear.png",
  "./hamster-md-light.png",
  "./hamster-md-dark.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      // 从 version.json 取版本号拼缓存名（拿不到则退回默认名，不影响安装）
      try {
        const res = await fetch("version.json", { cache: "reload" });
        if (res.ok) {
          const data = await res.json();
          if (data && data.version) {
            CACHE_NAME = "reviewer-shell-" + data.version;
          }
        }
      } catch (e) { /* 离线安装：使用默认缓存名 */ }
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(SHELL);
      self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const stale = keys.filter((k) => k !== CACHE_NAME);
      await Promise.all(stale.map((k) => caches.delete(k)));
      await self.clients.claim();
      // 冷启动破局：若存在旧缓存（说明是"更新"而非首次安装），
      // 说明可能有一个旧的 cache-first SW 仍控制着页面、把旧外壳发给了用户。
      // 这里强制让所有受控窗口客户端重新导航一次，立刻拿到最新外壳，
      // 不需要用户手动注销旧 SW 或 F5。首次安装（无旧缓存）不受影响。
      if (stale.length > 0) {
        const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        await Promise.all(
          wins.map((w) => w.navigate(w.url).catch(() => {}))
        );
      }
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        // 条件请求：带 If-None-Match / If-Modified-Since 向服务器验证。
        // GitHub Pages 有 ETag → 内容未变回 304，浏览器复用本地副本（零下载）；
        // 变了才 200 返回新内容。既保证"永远最新"，又不每次重下 4.4MB。
        const fresh = await fetch(req, { cache: "no-cache" });
        if (fresh && fresh.ok && !url.search) {
          // 只缓存无查询参数的稳定资源，
          // 避免 version.json?t=… 之类的临时 URL 污染缓存
          //
          // 写缓存前先比 ETag：内容没变（304 合并后 ETag 与旧缓存一致）就跳过
          // cache.put，省掉每次启动把 4.4MB 重新写进 Cache Storage 的开销。
          const cached = await cache.match(req);
          const etag = fresh.headers.get("etag");
          const cachedEtag = cached ? cached.headers.get("etag") : null;
          if (!cached || !etag || !cachedEtag || etag !== cachedEtag) {
            cache.put(req, fresh.clone()).catch(() => {});
          }
        }
        return fresh;
      } catch (err) {
        // 离线：回退缓存；导航请求兜底到 index.html
        const cached = await cache.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const home = await cache.match("./index.html");
          if (home) return home;
        }
        throw err;
      }
    })()
  );
});

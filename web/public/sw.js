// kill-switch SW：让此源上残留的任何旧 Service Worker 自动更新到本脚本，
// 安装后立即清空所有缓存、注销自己并刷新页面 —— 修复旧 PWA 缓存卡死问题。
// 生产构建时 vite-plugin-pwa 会用生成的 sw.js 覆盖本文件，互不影响。
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', async (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      await self.registration.unregister();
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach((c) => {
        try {
          c.navigate(c.url);
        } catch {
          /* ignore */
        }
      });
    })(),
  );
});

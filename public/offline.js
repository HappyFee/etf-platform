// Never cache accounts, tokens, prices or last-known signals on this device.
self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate" || event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname !== new URL(self.registration.scope).pathname) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ETF 组合</title><h2>当前离线</h2><p>组合与信号不可用。</p><a href="">重新连接</a>',
    { status:503, headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"} }
  )));
});

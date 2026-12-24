// 김비서 서비스워커 — 네트워크 우선, 끊기면 캐시 (오프라인에서도 열림)
const CACHE = 'kbs-v11.2-wispr-default';
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(['./', 'index.html', 'manifest.json', 'icon-192.png'])).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match(req).then(r => r || caches.match('index.html')))
  );
});

// 알림 (아침 브리핑 · v11 비비 알림: 일정 미리 알림·기념일·내일 일정)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || '김비서', {
    body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', tag: d.tag || 'kbs-brief', renotify: true,
    data: { url: d.url || './' },
    actions: [{ action: 'talk', title: '비비에게 묻기' }]
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const talk = e.action === 'talk' || /[?&]talk=1/.test((e.notification.data && e.notification.data.url) || '');
  const url = new URL(talk ? './?talk=1' : ((e.notification.data && e.notification.data.url) || './'), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    for (const w of ws) {
      if (w.url.startsWith(self.registration.scope)) {
        if (talk) w.postMessage({ type: 'kbs-talk' });
        return w.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});

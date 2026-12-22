// Signalscope's background helper. It wakes up when an alert arrives, even if the app is closed.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data.json(); } catch (err) { /* show a plain alert anyway */ }

  const when = data.at ? new Date(data.at) : new Date();

  // iPhones require every alert to be shown, so we always show one
  event.waitUntil(self.registration.showNotification('Beacon lit', {
    body: 'A beacon has been lit',
    tag: data.tag || 'beacon',
    icon: 'icon-192.png',
    timestamp: when.getTime()
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of open) {
      if ('focus' in client) return client.focus();
    }
    return self.clients.openWindow('./');
  })());
});

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch {}
  // Tells an open page that a test got this far, so it can point to the computer's own settings if nothing showed.
  const report = async () => {
    if (m.tag !== "test") return;
    for (const page of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) page.postMessage("test arrived");
  };
  e.waitUntil(self.registration.showNotification(m.title ?? "A class you watch has changed", {
    body: m.body ?? "Open Seat Scout to see your classes.",
    icon: "/icon-192.png",
    badge: "/badge.png",
    tag: m.tag,
    renotify: Boolean(m.tag),
    requireInteraction: true,
    data: { url: m.url ?? "/" },
  }).then(report));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(e.notification.data?.url ?? "/"));
});

self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    const old = e.oldSubscription;
    if (!old) return; // The page repairs this on the next visit.
    const next = e.newSubscription ?? await self.registration.pushManager.subscribe(old.options);
    await fetch("/api/device/moved", { method: "POST", body: JSON.stringify({ from: old.endpoint, to: next.toJSON() }) });
  })());
});

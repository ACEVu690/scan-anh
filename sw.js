// Service worker: lưu sẵn các file của app để dùng khi không có mạng.
// Khi sửa app, đổi số VERSION để điện thoại tải bản mới.
const VERSION = "scan-anh-v3";
const FILES = [
  "./", "index.html", "style.css", "app.js", "manifest.webmanifest",
  "lib/opencv.js", "lib/jspdf.umd.min.js", "lib/pdf-lib.min.js",
  "icons/icon-192.png", "icons/icon-512.png",
];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});

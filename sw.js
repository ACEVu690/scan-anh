// Service worker: lưu sẵn các file của app để dùng khi không có mạng.
// Khi sửa app, đổi số VERSION để điện thoại tải bản mới.
const VERSION = "scan-anh-v12";
const FILES = [
  "./", "index.html", "style.css", "app.js", "camera.js", "camera.css", "home.js", "home.css", "pdfexport.js", "pdfexport.css", "loupe.css", "ocrview.css", "manifest.webmanifest",
  "lib/opencv.js", "lib/jspdf.umd.min.js", "lib/pdf-lib.min.js", "lib/docx.iife.min.js",
  "lib/tess/tesseract.min.js", "lib/tess/worker.min.js",
  "lib/tess/lang/vie.traineddata.gz", "lib/tess/lang/jpn.traineddata.gz",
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
  // Có trong bộ nhớ thì dùng luôn. Chưa có (ví dụ lõi OCR, dữ liệu tiếng Nhật) thì tải rồi lưu lại cho lần sau.
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
    if (res.ok && new URL(e.request.url).origin === location.origin) {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(e.request, copy));
    }
    return res;
  })));
});

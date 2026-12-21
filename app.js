/* Scan Ảnh - bản 1: chụp/chọn ảnh, nhận 4 mép, nắn phối cảnh, làm rõ, xuất PDF.
   Mọi xử lý chạy trong trình duyệt, không gửi ảnh đi đâu. */
"use strict";

const MAX_SIDE = 2400;   // ảnh lớn hơn sẽ được thu nhỏ để điện thoại không bị đơ
const $ = (id) => document.getElementById(id);

/* ---------- Trạng thái ---------- */
const state = {
  cvReady: false,
  src: null,        // canvas ảnh gốc (đã thu nhỏ)
  corners: null,    // [TL, TR, BR, BL], toạ độ theo ảnh gốc
  warped: null,     // canvas sau khi nắn phối cảnh
  filter: "clear",
  result: null,     // canvas sau khi làm rõ
  pages: [],        // [{canvas, thumb}]
  queue: [],        // ảnh chờ xử lý (khi chọn nhiều ảnh)
  rot: 0, editIndex: -1,
};

/* ---------- Điểm nối giữa các phần của app (camera.js, home.js dùng) ---------- */
// nav: các nơi app có thể quay về sau khi xong một bước. camera.js ghi đè camActive/toCamera, home.js ghi đè toDoc.
const nav = {
  camActive: () => false,                       // camera đang mở (phiên chụp còn dở)?
  toCamera: () => {},                           // quay lại màn hình camera
  toDoc: () => { show("home"); renderPages(); },// về màn hình tài liệu đang làm việc
  cameraDone: (purpose) => nav.toDoc(),         // bấm "Xong" trên camera (purpose: "scan" | "text" | "word")
};
function afterEdit() { if (nav.camActive()) nav.toCamera(); else nav.toDoc(); }
// Thêm một trang vào tài liệu hiện tại (state.pages). Mọi nơi thêm trang phải gọi hàm này.
function addPage(page) { state.pages.push(page); renderPages(); }
// Sự kiện "pageschanged" bắn ra mỗi khi danh sách trang thay đổi (thêm, xoá, đổi chỗ, xoay, sửa), để lưu vào máy.

/* ---------- Tiện ích giao diện ---------- */
function show(name) {
  if (nav.onShow) nav.onShow(name);               // camera.js dùng để tắt camera khi rời màn hình camera
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $("screen-" + name).classList.add("active");
}
function busy(on, text) { $("busy").hidden = !on; $("busy").textContent = text || "Đang xử lý…"; }
const tick = () => new Promise((r) => setTimeout(r, 30)); // cho trình duyệt kịp vẽ "Đang xử lý"

/* ---------- OpenCV ---------- */
function waitForCv() {
  const ok = () => { state.cvReady = true; $("status").textContent = "Sẵn sàng"; };
  if (typeof cv !== "undefined" && cv.Mat) return ok();
  if (typeof cv === "undefined") { setTimeout(waitForCv, 200); return; }
  cv.onRuntimeInitialized = ok;
}

/* ---------- Nạp ảnh ---------- */
async function loadImage(file) {
  const bmp = await createImageBitmap(file); // tự xoay đúng chiều theo EXIF
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  return c;
}

/* ---------- Nhận 4 mép giấy ---------- */
function orderCorners(pts) { // trả về [TL, TR, BR, BL]
  const sum = (p) => p.x + p.y, diff = (p) => p.x - p.y;
  const tl = pts.reduce((a, b) => (sum(b) < sum(a) ? b : a));
  const br = pts.reduce((a, b) => (sum(b) > sum(a) ? b : a));
  const tr = pts.reduce((a, b) => (diff(b) > diff(a) ? b : a));
  const bl = pts.reduce((a, b) => (diff(b) < diff(a) ? b : a));
  return [tl, tr, br, bl];
}

function bestQuad(binary, minArea) {
  const contours = new cv.MatVector(), hier = new cv.Mat();
  cv.findContours(binary, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
  const list = [];
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    list.push({ c, area: cv.contourArea(c) });
  }
  list.sort((a, b) => b.area - a.area);
  let found = null, foundArea = 0;
  for (const { c, area } of list.slice(0, 6)) {
    if (area < minArea) break;
    const hull = new cv.Mat();
    foundArea = area;
    cv.convexHull(c, hull);
    const approx = new cv.Mat();
    cv.approxPolyDP(hull, approx, 0.02 * cv.arcLength(hull, true), true);
    const pts = [];
    for (let i = 0; i < approx.rows; i++) pts.push({ x: approx.data32S[i * 2], y: approx.data32S[i * 2 + 1] });
    found = quadFromPolygon(pts);
    hull.delete(); approx.delete();
    if (found) break;
  }
  for (const { c } of list) c.delete();
  contours.delete(); hier.delete();
  if (found) found.area = foundArea;
  return found;
}

/* Từ đa giác bất kỳ (>4 điểm) dựng lại 4 cạnh giấy: chọn cạnh dài nhất của mỗi phía rồi tìm giao điểm */
function quadFromPolygon(pts) {
  if (pts.length === 4) { // 4 điểm: nhận luôn nếu 4 góc gần vuông (giấy chụp xiên vẫn nằm trong 65-115 độ)
    const o = orderCorners(pts);
    const ok = o.every((p, i) => {
      const a = o[(i + 3) % 4], b = o[(i + 1) % 4];
      const v1 = { x: a.x - p.x, y: a.y - p.y }, v2 = { x: b.x - p.x, y: b.y - p.y };
      const ang = (Math.acos((v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1)) * 180) / Math.PI;
      return ang > 65 && ang < 115;
    });
    if (ok) return o;
  }
  const mat = cv.matFromArray(pts.length, 1, cv.CV_32SC2, pts.flatMap((p) => [Math.round(p.x), Math.round(p.y)]));
  const rect = cv.minAreaRect(mat); mat.delete();
  const th = (rect.angle * Math.PI) / 180, u = { x: Math.cos(th), y: Math.sin(th) }, v = { x: -u.y, y: u.x };
  const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length, cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  const g = { hTop: null, hBot: null, vLeft: null, vRight: null };
  const best = (cur, e) => (!cur || e.len > cur.len ? e : cur);
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy); if (!len) continue;
    const cu = Math.abs((dx * u.x + dy * u.y) / len), cv_ = Math.abs((dx * v.x + dy * v.y) / len);
    const mx = (p.x + q.x) / 2 - cx, my = (p.y + q.y) / 2 - cy;
    const e = { p, q, len };
    if (cu > 0.93) { if (mx * v.x + my * v.y < 0) g.hTop = best(g.hTop, e); else g.hBot = best(g.hBot, e); }
    else if (cv_ > 0.93) { if (mx * u.x + my * u.y < 0) g.vLeft = best(g.vLeft, e); else g.vRight = best(g.vRight, e); }
  }
  const inter = (a, b) => { // giao điểm của hai đường thẳng đi qua cạnh a và cạnh b
    const x1 = a.p.x, y1 = a.p.y, x2 = a.q.x, y2 = a.q.y, x3 = b.p.x, y3 = b.p.y, x4 = b.q.x, y4 = b.q.y;
    const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4); if (Math.abs(d) < 1e-6) return null;
    const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d;
    return { x: x1 + t * (x2 - x1), y: y1 + t * (y2 - y1) };
  };
  if (g.hTop && g.hBot && g.vLeft && g.vRight) {
    const c = [inter(g.hTop, g.vLeft), inter(g.hTop, g.vRight), inter(g.hBot, g.vRight), inter(g.hBot, g.vLeft)];
    if (c.every(Boolean)) return orderCorners(c);
  }
  return orderCorners(cv.RotatedRect.points(rect).map((p) => ({ x: p.x, y: p.y })));
}

/* Cách 3: GrabCut (tách vật thể khỏi nền theo màu). Dùng khi hai cách đầu ra khung ôm cả ảnh,
   ví dụ giấy trắng đặt trên nền sáng màu. Giả định tờ giấy nằm giữa khung hình. */
function grabCutQuad(canvas) {
  const k = 400 / Math.max(canvas.width, canvas.height);
  const small = document.createElement("canvas");
  small.width = Math.round(canvas.width * k); small.height = Math.round(canvas.height * k);
  small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
  const W = small.width, H = small.height, m = 0.04;
  const src = cv.imread(small), rgb = new cv.Mat();
  cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
  const mask = new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(cv.GC_BGD)), bg = new cv.Mat(), fg = new cv.Mat();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = cv.GC_BGD;                                           // viền ngoài: chắc chắn là nền
    if (x >= W * m && x < W * (1 - m) && y >= H * m && y < H * (1 - m)) v = cv.GC_PR_FGD;
    if (x >= W * 0.3 && x < W * 0.7 && y >= H * 0.3 && y < H * 0.7) v = cv.GC_FGD; // giữa: chắc chắn là giấy
    mask.data[y * W + x] = v;
  }
  let quad = null;
  try {
    cv.grabCut(rgb, mask, new cv.Rect(0, 0, W, H), bg, fg, 4, cv.GC_INIT_WITH_MASK);
    const out = new cv.Mat(H, W, cv.CV_8U);
    for (let i = 0; i < mask.data.length; i++) out.data[i] = mask.data[i] === 1 || mask.data[i] === 3 ? 255 : 0;
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(out, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let big = null, area = 0;
    for (let i = 0; i < contours.size(); i++) { const a = cv.contourArea(contours.get(i)); if (a > area) { area = a; big = contours.get(i); } }
    if (big && area > W * H * 0.25) {
      const hull = new cv.Mat(), ap = new cv.Mat();
      cv.convexHull(big, hull);
      cv.approxPolyDP(hull, ap, 0.02 * cv.arcLength(hull, true), true);
      const pts = [];
      for (let i = 0; i < ap.rows; i++) pts.push({ x: ap.data32S[i * 2], y: ap.data32S[i * 2 + 1] });
      if (pts.length >= 4) quad = quadFromPolygon(pts).map((p) => ({ x: p.x / k, y: p.y / k }));
      hull.delete(); ap.delete();
    }
    out.delete(); contours.delete(); hier.delete();
  } finally { src.delete(); rgb.delete(); mask.delete(); bg.delete(); fg.delete(); }
  return quad;
}

/* Ngưỡng Otsu 3 lớp: chia độ sáng thành tối / trung bình / sáng, trả về ngưỡng thấp (tách nền khỏi giấy cả khi giấy bị bóng đổ) */
function lowThreshold3(gray) {
  const hist = new Array(256).fill(0), d = gray.data, n = d.length;
  for (let i = 0; i < n; i++) hist[d[i]]++;
  const P = [0], S = [0];
  for (let i = 0; i < 256; i++) { P.push(P[i] + hist[i]); S.push(S[i] + hist[i] * i); }
  const cls = (a, b) => { const w = P[b] - P[a]; return w ? (S[b] - S[a]) ** 2 / w : 0; }; // [a,b)
  let best = -1, t1 = 100;
  for (let a = 1; a < 255; a++) for (let b = a + 1; b < 256; b++) {
    const v = cls(0, a) + cls(a, b) + cls(b, 256);
    if (v > best) { best = v; t1 = a; }
  }
  return t1;
}

/* opts.live = true: dùng cho camera trực tiếp (không chạy GrabCut cho nhẹ, dò trên ảnh nhỏ opts.maxSide).
   Kết quả có thêm `reliable`: true khi khung qua được kiểm tra biên (không phải đoán mò hay khung dự phòng). */
function detectCorners(canvas, opts = {}) {
  try { return detectCornersRaw(canvas, opts); }
  catch (e) { // OpenCV lỗi: trả khung mặc định để người dùng tự kéo 4 góc, không bị kẹt
    const W = canvas.width, H = canvas.height, m = 0.05;
    return { corners: [{ x: W * m, y: H * m }, { x: W * (1 - m), y: H * m }, { x: W * (1 - m), y: H * (1 - m) }, { x: W * m, y: H * (1 - m) }], found: false, reliable: false };
  }
}
function detectCornersRaw(canvas, opts) {
  const W = canvas.width, H = canvas.height;
  const k = (opts.maxSide || 700) / Math.max(W, H);   // dò trên ảnh nhỏ cho nhanh
  const small = document.createElement("canvas");
  small.width = Math.round(W * k); small.height = Math.round(H * k);
  small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);

  const src = cv.imread(small), gray = new cv.Mat(), blur = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  const minArea = small.width * small.height * 0.2;
  const kernel = cv.Mat.ones(3, 3, cv.CV_8U);
  const cands = [];

  // Cách 1: tìm đường viền (Canny). Đệm viền đen quanh ảnh để tờ giấy bị cắt ở mép ảnh vẫn ra hình khép kín.
  const pad = 8, padded = new cv.Mat(), edges = new cv.Mat();
  cv.copyMakeBorder(blur, padded, pad, pad, pad, pad, cv.BORDER_CONSTANT, new cv.Scalar(0));
  cv.Canny(padded, edges, 50, 150);
  cv.dilate(edges, edges, kernel, new cv.Point(-1, -1), 2);
  const cannyQ = bestQuad(edges, minArea);
  if (cannyQ) { cannyQ.forEach((p) => { p.x -= pad; p.y -= pad; }); cands.push(cannyQ); }
  padded.delete(); edges.delete();

  // Cách 2 và 3: tách vùng sáng (giấy) khỏi nền tối bằng ngưỡng Otsu 2 lớp và 3 lớp.
  // Chỉ lấy đường bao ngoài nên bảng, hình in trên giấy không làm đứt vùng giấy.
  const otsu = new cv.Mat(), low = new cv.Mat();
  cv.threshold(blur, otsu, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  cv.morphologyEx(otsu, otsu, cv.MORPH_CLOSE, kernel);
  const q2 = bestQuad(otsu, minArea); if (q2) cands.push(q2);
  cv.threshold(blur, low, lowThreshold3(blur), 255, cv.THRESH_BINARY);
  cv.morphologyEx(low, low, cv.MORPH_CLOSE, kernel);
  const q3 = bestQuad(low, minArea); if (q3) cands.push(q3);
  otsu.delete(); low.delete();

  // Một khung "đáng tin" khi: không có từ 3 góc sát mép ảnh, và ở ít nhất 3 trong 4 cạnh, dải ngay bên ngoài cạnh tối hơn hẳn bên trong.
  // Dải ngoài sáng gần bằng bên trong nghĩa là cạnh đó không nằm trên biên giấy (cắt ngang giấy, hoặc ôm cả nền).
  // Cạnh nằm sát mép ảnh (giấy tràn ra ngoài khung hình) thì bỏ qua, không tính.
  const near = (p) => p.x < small.width * 0.025 || p.x > small.width * 0.975 || p.y < small.height * 0.025 || p.y > small.height * 0.975;
  const trustworthy = (q) => {
    const o = orderCorners(q);
    if (o.filter(near).length >= 3) return false;
    const cx = o.reduce((a, p) => a + p.x, 0) / 4, cy = o.reduce((a, p) => a + p.y, 0) / 4;
    const inside = cv.Mat.zeros(gray.rows, gray.cols, cv.CV_8U);
    const polyOf = (pts) => cv.matFromArray(4, 1, cv.CV_32SC2, pts.flatMap((p) => [Math.round(p.x), Math.round(p.y)]));
    const fill = (pts, m) => { const pm = polyOf(pts), pv = new cv.MatVector(); pv.push_back(pm); cv.fillPoly(m, pv, new cv.Scalar(255)); pm.delete(); pv.delete(); };
    fill(o, inside);
    const mIn = cv.mean(gray, inside)[0];
    const r = Math.max(6, Math.round(Math.max(gray.cols, gray.rows) * 0.03));
    let fail = 0;
    for (let i = 0; i < 4; i++) {
      const p = o[i], n = o[(i + 1) % 4], len = Math.hypot(n.x - p.x, n.y - p.y) || 1;
      let nx = -(n.y - p.y) / len, ny = (n.x - p.x) / len;
      if (nx * ((p.x + n.x) / 2 - cx) + ny * ((p.y + n.y) / 2 - cy) < 0) { nx = -nx; ny = -ny; } // pháp tuyến hướng ra ngoài
      const band = cv.Mat.zeros(gray.rows, gray.cols, cv.CV_8U);
      fill([{ x: p.x + nx * 2, y: p.y + ny * 2 }, { x: n.x + nx * 2, y: n.y + ny * 2 }, { x: n.x + nx * r, y: n.y + ny * r }, { x: p.x + nx * r, y: p.y + ny * r }], band);
      const cover = cv.countNonZero(band) / (len * (r - 2));
      if (cover > 0.3 && cv.mean(gray, band)[0] > mIn * 0.75) fail++;
      band.delete();
    }
    inside.delete();
    return fail < 2;
  };
  const good = cands.filter(trustworthy).sort((a, b) => b.area - a.area);
  src.delete(); gray.delete(); blur.delete(); kernel.delete();

  let ordered = null, reliable = false;
  if (good.length) { ordered = orderCorners(good[0].map((p) => ({ x: p.x / k, y: p.y / k }))); reliable = true; }
  else if (opts.live) {
    // camera trực tiếp: không đoán, báo chưa thấy giấy
  } else {                                           // cả ba cách đều không đáng tin: dùng GrabCut (tách theo màu)
    const gq = grabCutQuad(canvas);
    if (gq) ordered = orderCorners(gq);
    else if (cands.length) ordered = orderCorners(cands.sort((a, b) => b.area - a.area)[0].map((p) => ({ x: p.x / k, y: p.y / k })));
  }

  if (ordered) return { corners: ordered.map(clampPt), found: true, reliable };
  const m = 0.05; // không nhận ra: đặt khung lùi vào 5% để người dùng tự kéo
  return {
    corners: [
      { x: W * m, y: H * m }, { x: W * (1 - m), y: H * m },
      { x: W * (1 - m), y: H * (1 - m) }, { x: W * m, y: H * (1 - m) },
    ],
    found: false, reliable: false,
  };
  function clampPt(p) { return { x: Math.min(W, Math.max(0, p.x)), y: Math.min(H, Math.max(0, p.y)) }; }
}

/* ---------- Nắn phối cảnh ---------- */
function warp(canvas, c) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const w = Math.max(16, Math.round(Math.max(d(c[0], c[1]), d(c[3], c[2]))));
  const h = Math.max(16, Math.round(Math.max(d(c[0], c[3]), d(c[1], c[2]))));
  const src = cv.imread(canvas), dst = new cv.Mat();
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [c[0].x, c[0].y, c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(src, dst, M, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
  const out = document.createElement("canvas");
  cv.imshow(out, dst);
  src.delete(); dst.delete(); from.delete(); to.delete(); M.delete();
  return out;
}

/* ---------- Làm rõ ---------- */
function applyFilter(canvas, kind) {
  if (kind === "original") return canvas;
  const src = cv.imread(canvas), out = document.createElement("canvas");
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);

  if (kind === "bw") {
    const bin = new cv.Mat();
    const block = (Math.round(Math.min(canvas.width, canvas.height) / 40) | 1) + 0;
    cv.adaptiveThreshold(gray, bin, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, Math.max(15, block | 1), 12);
    cv.imshow(out, bin);
    bin.delete();
  } else {
    // "Làm rõ": chia ảnh cho nền đã làm mờ để xoá bóng đổ, rồi tăng tương phản
    const kSize = (Math.round(Math.min(canvas.width, canvas.height) / 12) | 1);
    const rgb = new cv.Mat(), bg = new cv.Mat(), norm = new cv.Mat();
    const base = kind === "gray" ? gray : (cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB), rgb);
    cv.GaussianBlur(base, bg, new cv.Size(kSize, kSize), 0);
    cv.divide(base, bg, norm, 255, -1);
    cv.imshow(out, norm);
    levels(out, 110, 245);
    rgb.delete(); bg.delete(); norm.delete();
  }
  src.delete(); gray.delete();
  return out;
}

function levels(canvas, lo, hi) { // kéo giãn độ sáng: dưới lo thành đen, trên hi thành trắng
  const ctx = canvas.getContext("2d");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height), d = img.data;
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.max(0, Math.min(255, ((i - lo) * 255) / (hi - lo)));
  for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
  ctx.putImageData(img, 0, 0);
}

function rotate90(canvas) {
  const c = document.createElement("canvas");
  c.width = canvas.height; c.height = canvas.width;
  const x = c.getContext("2d");
  x.translate(c.width, 0); x.rotate(Math.PI / 2); x.drawImage(canvas, 0, 0);
  return c;
}

/* ---------- Kính lúp khi kéo góc ---------- */
const LOUPE_SIZE = 130, LOUPE_ZOOM = 3, LOUPE_GAP = 90;
let loupeBox = null, loupeRaf = 0, loupeArgs = null;
function ensureLoupe() {
  if (loupeBox) return loupeBox;
  loupeBox = document.createElement("div");
  loupeBox.id = "loupe"; loupeBox.hidden = true;
  const c = document.createElement("canvas");
  loupeBox.appendChild(c);
  document.body.appendChild(loupeBox);
  return loupeBox;
}
function showLoupe(p, svg, s) {
  loupeArgs = { p, svg, s };
  if (!loupeRaf) loupeRaf = requestAnimationFrame(paintLoupe); // gộp nhiều lần cập nhật thành 1 lần vẽ mỗi khung hình
}
function hideLoupe() {
  loupeArgs = null;
  if (loupeRaf) { cancelAnimationFrame(loupeRaf); loupeRaf = 0; }
  if (loupeBox) loupeBox.hidden = true;
}
function paintLoupe() {
  loupeRaf = 0;
  if (!loupeArgs) return;
  const { p, svg, s } = loupeArgs;
  const box = ensureLoupe(), cvs = box.firstChild;
  const b = svg.getBoundingClientRect();
  const k = b.width / s.width;            // 1 điểm ảnh gốc = k px trên màn hình
  const px = b.left + p.x * k, py = b.top + p.y * k; // vị trí chấm trên màn hình
  // Vị trí kính lúp: mặc định phía trên chấm, gần mép trên thì xuống dưới, luôn nằm trong màn hình
  const half = LOUPE_SIZE / 2, vw = window.innerWidth, vh = window.innerHeight;
  let cy = py - LOUPE_GAP - half;
  if (cy - half < 8) cy = py + LOUPE_GAP + half;
  cy = Math.min(vh - half - 8, Math.max(half + 8, cy));
  const cx = Math.min(vw - half - 8, Math.max(half + 8, px));
  box.style.left = (cx - half) + "px"; box.style.top = (cy - half) + "px";
  box.hidden = false;
  // Vẽ vùng ảnh gốc (độ phân giải đầy đủ) quanh chấm, phóng to LOUPE_ZOOM lần
  const dpr = window.devicePixelRatio || 1, px2 = Math.round(LOUPE_SIZE * dpr);
  if (cvs.width !== px2) { cvs.width = px2; cvs.height = px2; }
  const ctx = cvs.getContext("2d");
  const w = LOUPE_SIZE / (k * LOUPE_ZOOM);   // bề rộng vùng lấy từ ảnh gốc (điểm ảnh gốc)
  const sx = p.x - w / 2, sy = p.y - w / 2, f = px2 / w; // f = số px canvas kính lúp / 1 điểm ảnh gốc
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, px2, px2); // nền đen cho phần ngoài ảnh
  const x0 = Math.max(0, sx), y0 = Math.max(0, sy), x1 = Math.min(s.width, sx + w), y1 = Math.min(s.height, sy + w);
  if (x1 > x0 && y1 > y0) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(s, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * f, (y0 - sy) * f, (x1 - x0) * f, (y1 - y0) * f);
  }
  // Viền khung xanh
  ctx.beginPath();
  state.corners.forEach((c, i) => { const X = (c.x - sx) * f, Y = (c.y - sy) * f; i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
  ctx.closePath();
  ctx.strokeStyle = "#3b82f6"; ctx.lineWidth = 2 * dpr; ctx.stroke();
  // Chữ thập ở tâm (chính là vị trí chấm)
  const m = px2 / 2, L = 9 * dpr;
  ctx.lineWidth = 1.5 * dpr;
  for (const [col, extra] of [["#000", dpr], ["#fff", 0]]) {
    ctx.strokeStyle = col; ctx.lineWidth = 1.5 * dpr + extra;
    ctx.beginPath(); ctx.moveTo(m - L, m); ctx.lineTo(m + L, m); ctx.moveTo(m, m - L); ctx.lineTo(m, m + L); ctx.stroke();
  }
}

/* ---------- Màn hình chỉnh 4 góc ---------- */
const NS = "http://www.w3.org/2000/svg";
function drawEditor() {
  const cvs = $("edit-canvas"), svg = $("edit-svg"), s = state.src;
  cvs.width = s.width; cvs.height = s.height;
  cvs.getContext("2d").drawImage(s, 0, 0);
  svg.setAttribute("viewBox", `0 0 ${s.width} ${s.height}`);
  svg.innerHTML = "";
  const poly = document.createElementNS(NS, "polygon");
  poly.setAttribute("fill", "rgba(37,99,235,.18)");
  poly.setAttribute("stroke", "#3b82f6");
  poly.setAttribute("stroke-width", Math.max(2, s.width / 300));
  svg.appendChild(poly);
  const r = Math.max(10, s.width / 45);
  const handles = state.corners.map((p, i) => {
    const g = document.createElementNS(NS, "g");
    const hit = document.createElementNS(NS, "circle"); // vòng trong suốt to để dễ chạm bằng ngón tay
    hit.setAttribute("r", r * 2.2); hit.setAttribute("fill", "transparent");
    const dot = document.createElementNS(NS, "circle");
    dot.setAttribute("r", r); dot.setAttribute("fill", "#2563eb");
    dot.setAttribute("stroke", "#fff"); dot.setAttribute("stroke-width", r / 5);
    g.append(hit, dot); svg.appendChild(g);
    g.addEventListener("pointerdown", (e) => {
      g.setPointerCapture(e.pointerId);
      showLoupe(p, svg, s); // hiện kính lúp khi bắt đầu kéo
      const move = (ev) => {
        const b = svg.getBoundingClientRect();
        p.x = Math.min(s.width, Math.max(0, ((ev.clientX - b.left) / b.width) * s.width));
        p.y = Math.min(s.height, Math.max(0, ((ev.clientY - b.top) / b.height) * s.height));
        update();
        showLoupe(p, svg, s);
      };
      const up = () => {
        g.removeEventListener("pointermove", move); g.removeEventListener("pointerup", up);
        g.removeEventListener("pointercancel", up); hideLoupe();
      };
      g.addEventListener("pointermove", move); g.addEventListener("pointerup", up);
      g.addEventListener("pointercancel", up);
    });
    return g;
  });
  function update() {
    poly.setAttribute("points", state.corners.map((p) => `${p.x},${p.y}`).join(" "));
    handles.forEach((g, i) => g.setAttribute("transform", `translate(${state.corners[i].x} ${state.corners[i].y})`));
  }
  update();
}

/* ---------- Tiện ích ảnh <-> Blob (Blob = file ảnh JPEG nén, nhẹ RAM hơn canvas nhiều) ---------- */
const toBlob = (c, q = 0.9) => new Promise((r) => c.toBlob(r, "image/jpeg", q));
async function blobToCanvas(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = bmp.width; c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  return c;
}
function rotN(c, n) { for (let i = 0; i < (n % 4); i++) c = rotate90(c); return c; }
const fullCorners = (c) => [{ x: 0, y: 0 }, { x: c.width, y: 0 }, { x: c.width, y: c.height }, { x: 0, y: c.height }];

/* Biến ảnh gốc thành trang hoàn chỉnh: nắn phối cảnh -> làm rõ -> xoay */
function render(srcCanvas, corners, filter, rot) {
  const w = warp(srcCanvas, corners);
  return rotN(applyFilter(w, filter), rot);
}
async function makePage(srcCanvas, corners, filter, rot) {
  const result = render(srcCanvas, corners, filter, rot);
  return {
    orig: await toBlob(srcCanvas, 0.92), corners, filter, rot,
    blob: await toBlob(result, 0.88), thumb: makeThumb(result),
  };
}

/* ---------- Màn hình chỉnh 4 góc ---------- */
// state.editIndex: -1 = trang mới, >=0 = đang sửa lại trang đã có
async function startEdit(canvas, corners, rot) {
  state.src = canvas; state.rot = rot || 0;
  show("edit"); busy(true); await tick();
  try {
    if (corners) { state.corners = corners.map((p) => ({ ...p })); $("edit-msg").textContent = ""; }
    else {
      const r = detectCorners(canvas);
      state.corners = r.corners;
      $("edit-msg").textContent = r.found ? "Đã nhận 4 mép." : "Không nhận được mép.";
    }
    drawEditor();
  } finally { busy(false); }
}

/* ---------- Màn hình làm rõ ---------- */
async function startFilter() {
  busy(true); await tick();
  try { state.warped = warp(state.src, state.corners); showFilter(); show("filter"); }
  catch (e) { alert("Không cắt được với 4 góc này. Hãy kéo 4 góc thành một hình tứ giác rõ ràng rồi bấm Tiếp."); }
  finally { busy(false); }
}
function showFilter() {
  state.result = rotN(applyFilter(state.warped, state.filter), state.rot);
  const out = $("filter-canvas");
  out.width = state.result.width; out.height = state.result.height;
  out.getContext("2d").drawImage(state.result, 0, 0);
  document.querySelectorAll("#chips button").forEach((b) => b.classList.toggle("on", b.dataset.f === state.filter));
}

/* ---------- Danh sách trang ---------- */
function makeThumb(c) {
  const k = 360 / Math.max(c.width, c.height), t = document.createElement("canvas");
  t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
  t.getContext("2d").drawImage(c, 0, 0, t.width, t.height);
  return t.toDataURL("image/jpeg", 0.8);
}
function renderPages() {
  const box = $("pages"); box.innerHTML = "";
  const n = state.pages.length;
  state.pages.forEach((p, i) => {
    const d = document.createElement("div"); d.className = "page";
    d.innerHTML = `<img alt="Sửa trang ${i + 1}"><span class="num">${i + 1}</span>
      <div class="acts"><button data-a="left" ${i === 0 ? "disabled" : ""}>◀</button><button data-a="right" ${i === n - 1 ? "disabled" : ""}>▶</button><button data-a="rot">⟳</button><button data-a="del">Xoá</button></div>`;
    d.querySelector("img").src = p.thumb;
    d.querySelector("img").onclick = () => editPage(i);
    d.querySelector('[data-a="del"]').onclick = () => { state.pages.splice(i, 1); renderPages(); };
    d.querySelector('[data-a="left"]').onclick = () => { swapPages(i, i - 1); };
    d.querySelector('[data-a="right"]').onclick = () => { swapPages(i, i + 1); };
    d.querySelector('[data-a="rot"]').onclick = async () => {
      busy(true); await tick();
      try {
        const c = rotate90(await blobToCanvas(p.blob));
        p.rot = (p.rot + 1) % 4; p.blob = await toBlob(c, 0.88); p.thumb = makeThumb(c); renderPages();
      } finally { busy(false); }
    };
    box.appendChild(d);
  });
  $("empty").hidden = n > 0;
  $("btn-pdf").disabled = n === 0; $("btn-ocr").disabled = n === 0;
  document.dispatchEvent(new Event("pageschanged"));
}
function swapPages(a, b) {
  [state.pages[a], state.pages[b]] = [state.pages[b], state.pages[a]]; renderPages();
}
async function editPage(i) {
  if (!state.cvReady) return;
  const p = state.pages[i];
  busy(true); await tick();
  try {
    const orig = await blobToCanvas(p.orig);
    state.editIndex = i; state.filter = p.filter;
    await startEdit(orig, p.corners, p.rot);
  } catch (e) { busy(false); alert("Không mở được trang này."); }
}

/* ---------- Xuất PDF ---------- */
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
async function saveFile(blob, name, type = "application/pdf") { // trên điện thoại mở bảng chia sẻ, trên máy tính thì tải về
  const file = new File([blob], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const blobToDataUrl = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
async function exportPdf() {
  const searchable = getSearchable(); // getSearchable, getPaper, buildPdf nằm trong pdfexport.js
  busy(true, searchable ? "Đang chuẩn bị bộ nhận chữ…" : "Đang xử lý…"); await tick();
  try {
    const blob = await buildPdf(state.pages, {
      paper: getPaper(), searchable,
      onProgress: (i, total, t) => { if (searchable) busy(true, `Đang tạo PDF tìm kiếm được: trang ${i}/${total}… ${t}`); },
    });
    await saveFile(blob, "scan-" + stamp() + ".pdf");
    const f = buildPdf.lastFailed;
    if (searchable && f.length) alert("Đã xuất PDF. Không nhận được chữ ở trang: " + f.join(", ") + " (các trang này không tìm kiếm được).");
  } catch (e) {
    alert("Không tạo được PDF. " + (e.message || e));
  } finally { busy(false); }
}

/* ---------- Hàng đợi ảnh ---------- */
// mode: "manual" (qua màn chỉnh góc), "quick" (tự động hết), "raw" (giữ nguyên ảnh, không cắt/làm rõ)
async function runQueue(files, mode) {
  if (!state.cvReady) { alert("Bộ xử lý ảnh chưa tải xong, đợi vài giây rồi thử lại."); return; }
  state.queue = files.map((f) => ({ f, mode })); state.editIndex = -1;
  nextInQueue();
}
async function nextInQueue() {
  const item = state.queue.shift();
  if (!item) { afterEdit(); return; }
  try {
    const canvas = await loadImage(item.f);
    if (item.mode === "manual") { state.editIndex = -1; await startEdit(canvas); return; }
    busy(true, `Đang xử lý ảnh còn lại: ${state.queue.length + 1}`); await tick();
    const corners = item.mode === "quick" ? detectCorners(canvas).corners : fullCorners(canvas);
    addPage(await makePage(canvas, corners, item.mode === "quick" ? state.filter : "original", 0));
    busy(false); nextInQueue();
  } catch (e) { busy(false); alert("Không đọc được một ảnh, đã bỏ qua."); nextInQueue(); }
}
function onFiles(mode) {
  return (e) => {
    const files = [...e.target.files]; e.target.value = "";
    runQueue(files, mode === "camera" ? ($("quick").checked ? "quick" : "manual") : mode === "gallery" ? ($("quick").checked ? "quick" : "manual") : "raw");
  };
}

/* ---------- Gắn sự kiện ---------- */
$("in-camera").addEventListener("change", onFiles("camera"));
$("in-gallery").addEventListener("change", onFiles("gallery"));
$("in-raw").addEventListener("change", onFiles("raw"));
$("quick").checked = localStorage.getItem("quick") === "1";
$("quick").addEventListener("change", () => localStorage.setItem("quick", $("quick").checked ? "1" : "0"));
$("btn-pdf").addEventListener("click", exportPdf);
$("edit-back").addEventListener("click", () => { state.queue = []; state.editIndex = -1; afterEdit(); });
$("edit-auto").addEventListener("click", async () => {
  busy(true); await tick();
  try { const r = detectCorners(state.src); state.corners = r.corners; drawEditor(); } finally { busy(false); }
});
$("edit-full").addEventListener("click", () => { state.corners = fullCorners(state.src); drawEditor(); });
$("edit-next").addEventListener("click", startFilter);
$("filter-back").addEventListener("click", () => show("edit"));
$("chips").addEventListener("click", async (e) => {
  const f = e.target.dataset.f; if (!f) return;
  state.filter = f; busy(true); await tick(); try { showFilter(); } finally { busy(false); }
});
$("filter-rotate").addEventListener("click", async () => {
  state.rot = (state.rot + 1) % 4; busy(true); await tick(); try { showFilter(); } finally { busy(false); }
});
$("filter-done").addEventListener("click", async () => {
  busy(true); await tick();
  try {
    const orig = await toBlob(state.src, 0.92), blob = await toBlob(state.result, 0.88);
    if (!orig || !blob) throw new Error("Không tạo được ảnh trang (có thể hết bộ nhớ).");
    const page = { orig, corners: state.corners.map((p) => ({ ...p })), filter: state.filter, rot: state.rot, blob, thumb: makeThumb(state.result) };
    if (state.editIndex >= 0) { state.pages[state.editIndex] = page; renderPages(); } else addPage(page);
    state.editIndex = -1;
  } catch (e) { busy(false); alert("Lỗi khi lưu trang: " + e.message + "\nHãy thử lại."); return; }
  finally { busy(false); }
  nextInQueue();
});

/* ---------- Công cụ PDF: ghép, tách, xoá trang (dùng pdf-lib) ---------- */
const tools = { mode: "merge", files: [] }; // files: [{name, bytes, pages}]
const HELP = {
  merge: "Chọn nhiều file PDF, sắp thứ tự bằng ▲ ▼, rồi lưu thành một file.",
  split: "Chọn một file PDF, gõ các trang muốn giữ lại, app lưu thành file mới (file gốc không đổi).",
  delete: "Chọn một file PDF, gõ các trang muốn xoá, app lưu file mới không còn các trang đó.",
};
function parseRange(text, max) { // "1-3, 5, 8-" -> [1,2,3,5,8,...,max]; lỗi thì ném Error có lời nhắn
  const set = new Set();
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d*))?$/);
    if (!m) throw new Error(`"${part}" chưa đúng. Hãy gõ kiểu 1-3, 5, 8-10.`);
    const a = +m[1], b = m[2] === undefined ? a : m[2] === "" ? max : +m[2];
    if (a < 1 || b > max || a > b) throw new Error(`"${part}" nằm ngoài khoảng 1-${max} của file.`);
    for (let i = a; i <= b; i++) set.add(i);
  }
  if (!set.size) throw new Error("Bạn chưa nhập trang nào.");
  return [...set].sort((x, y) => x - y);
}
function toolMsg(t, ok) { const m = $("tool-msg"); m.textContent = t || ""; m.classList.toggle("ok", !!ok); }
function setToolMode(mode) {
  tools.mode = mode; tools.files = []; toolMsg("");
  document.querySelectorAll("#tool-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === mode));
  $("tool-help").textContent = HELP[mode];
  $("in-pdf").multiple = mode === "merge";
  $("tool-range").value = "";
  $("tool-range-label").textContent = mode === "split" ? "Trang muốn giữ lại:" : "Trang muốn xoá:";
  renderToolFiles();
}
function renderToolFiles() {
  const box = $("tool-files"); box.innerHTML = "";
  const n = tools.files.length;
  tools.files.forEach((f, i) => {
    const d = document.createElement("div"); d.className = "file";
    d.innerHTML = `<span class="nm"></span><small>${f.pages} trang</small>` +
      (tools.mode === "merge" ? `<button data-a="up" ${i === 0 ? "disabled" : ""}>▲</button><button data-a="down" ${i === n - 1 ? "disabled" : ""}>▼</button>` : "") +
      `<button data-a="del">✕</button>`;
    d.querySelector(".nm").textContent = f.name;
    const sw = (j) => { [tools.files[i], tools.files[j]] = [tools.files[j], tools.files[i]]; renderToolFiles(); };
    d.querySelector('[data-a="del"]').onclick = () => { tools.files.splice(i, 1); renderToolFiles(); };
    const up = d.querySelector('[data-a="up"]'); if (up) up.onclick = () => sw(i - 1);
    const dn = d.querySelector('[data-a="down"]'); if (dn) dn.onclick = () => sw(i + 1);
    box.appendChild(d);
  });
  $("tool-range-box").hidden = tools.mode === "merge" || n === 0;
  $("tool-go").disabled = tools.mode === "merge" ? n < 2 : n === 0;
  $("tool-go").textContent = { merge: "Ghép và lưu PDF", split: "Tách và lưu PDF", delete: "Xoá trang và lưu PDF" }[tools.mode];
}
async function onPdfPicked(e) {
  const picked = [...e.target.files]; e.target.value = ""; toolMsg("");
  if (tools.mode !== "merge") tools.files = [];
  busy(true); await tick();
  try {
    for (const f of picked) {
      try {
        const bytes = await f.arrayBuffer();
        const doc = await PDFLib.PDFDocument.load(bytes);
        tools.files.push({ name: f.name, bytes, pages: doc.getPageCount() });
      } catch (err) {
        toolMsg(/encrypt/i.test(err.message) ? `"${f.name}" có mật khẩu, app chưa mở được.` : `Không đọc được "${f.name}". Có thể file bị lỗi.`);
      }
    }
  } finally { busy(false); }
  renderToolFiles();
}
async function runTool() {
  toolMsg(""); busy(true); await tick();
  try {
    const out = await PDFLib.PDFDocument.create();
    let name;
    if (tools.mode === "merge") {
      for (const f of tools.files) {
        const src = await PDFLib.PDFDocument.load(f.bytes);
        (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
      }
      name = "ghep-" + stamp() + ".pdf";
    } else {
      const f = tools.files[0], src = await PDFLib.PDFDocument.load(f.bytes);
      const chosen = parseRange($("tool-range").value, f.pages);
      let keep = chosen;
      if (tools.mode === "delete") {
        keep = src.getPageIndices().map((i) => i + 1).filter((p) => !chosen.includes(p));
        if (!keep.length) throw new Error("Không thể xoá hết mọi trang.");
      }
      (await out.copyPages(src, keep.map((p) => p - 1))).forEach((p) => out.addPage(p));
      name = (tools.mode === "split" ? "tach-" : "xoa-trang-") + f.name.replace(/\.pdf$/i, "") + ".pdf";
    }
    const bytes = await out.save();
    toolMsg(`Xong, file mới có ${out.getPageCount()} trang.`, true);
    await saveFile(new Blob([bytes], { type: "application/pdf" }), name);
  } catch (err) { toolMsg(err.message); }
  finally { busy(false); }
}
// Nút mở công cụ và nút quay lại của màn công cụ do home.js xử lý (biết quay về màn nào)
$("tool-tabs").addEventListener("click", (e) => { if (e.target.dataset.t) setToolMode(e.target.dataset.t); });
$("in-pdf").addEventListener("change", onPdfPicked);
$("tool-go").addEventListener("click", runTool);

/* ---------- OCR (Tesseract.js) và xuất Word (docx) ---------- */
const ocr = { lang: "vie+jpn", ran: null, running: false, urls: [], cards: [], progress: null };

/* Ngưỡng đánh giá chất lượng một trang sau khi nhận chữ (số liệu lưu trong trang: p.ocrConf, p.ocrChars):
   - ít hơn OCR_MIN_CHARS ký tự (không tính khoảng trắng): coi như "Chưa đọc được chữ" (ảnh trắng, nhiễu, hoặc bị xoay);
   - độ tin cậy trung bình dưới OCR_LOW_CONF (thang 0-100 của Tesseract): "Có thể sai nhiều, hãy kiểm tra";
   - còn lại: "Đã đọc tốt". Ngưỡng 60 chọn vì chữ in rõ thường đạt 80-95, ảnh mờ hoặc bị nghiêng thường dưới 60. */
const OCR_MIN_CHARS = 5, OCR_LOW_CONF = 60;
function ocrStatus(p) {
  if (p.ocrConf === undefined || p.ocrChars === undefined) return null; // chưa nhận chữ lần nào
  if (p.ocrChars < OCR_MIN_CHARS) return { key: "none", rank: 0, label: "Chưa đọc được chữ" };
  if (p.ocrConf < OCR_LOW_CONF) return { key: "low", rank: 1, label: "Có thể sai nhiều, hãy kiểm tra" };
  return { key: "good", rank: 2, label: "Đã đọc tốt" };
}
const ocrBad = (p) => { const s = ocrStatus(p); return !!s && s.rank < 2; };
// Điểm để so sánh hai lần đọc của cùng một trang (cao hơn là tốt hơn)
const ocrScore = (conf, chars) => conf * Math.sqrt(Math.min(chars, 300));

function ocrMsg(t, ok) { const m = $("ocr-msg"); m.textContent = t || ""; m.classList.toggle("ok", !!ok); }
function cleanText(text, lang) {
  let t = text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").trim();
  if (lang.includes("jpn")) // tiếng Nhật không dùng dấu cách giữa các chữ, Tesseract hay chèn thừa
    t = t.replace(/([\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]) +(?=[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef])/g, "$1");
  return t;
}

// Xem ảnh trang lớn: chạm vào ảnh để mở, chạm lần nữa để đóng
function ocrZoom(url) {
  const z = $("ocr-zoom"); z.querySelector("img").src = url; z.hidden = false;
}
$("ocr-zoom").addEventListener("click", () => { $("ocr-zoom").hidden = true; });

// Khoá/mở các nút nhận chữ khi đang chạy (mỗi lúc chỉ chạy một lượt, vì dùng chung bộ nhận chữ)
function ocrLock(on) {
  ocr.running = on;
  document.querySelectorAll("#screen-ocr .ocr-act, #ocr-start").forEach((b) => { b.disabled = on; });
}

// Cập nhật dòng trạng thái + nút của một thẻ trang
function updateCard(i, working, note) {
  const c = ocr.cards[i], p = state.pages[i]; if (!c || !p) return;
  const s = ocrStatus(p);
  c.badge.className = "ocr-badge " + (working ? "work" : s ? s.key : "idle");
  c.badge.textContent = working || (s ? s.label : "Chưa nhận chữ");
  c.note.textContent = note || "";
  c.rot.hidden = !(s && s.rank < 2);
  c.ta.disabled = !!working;
}
function updateSummary() {
  const el = $("ocr-sum"); if (!el) return;
  const cnt = { good: 0, low: 0, none: 0 };
  state.pages.forEach((p) => { const s = ocrStatus(p); if (s) cnt[s.key]++; });
  const parts = [];
  if (cnt.good) parts.push(`${cnt.good} tốt`);
  if (cnt.low) parts.push(`${cnt.low} cần kiểm tra`);
  if (cnt.none) parts.push(`${cnt.none} chưa đọc được`);
  el.textContent = parts.length ? `${state.pages.length} trang: ${parts.join(", ")}` : "";
  const bad = state.pages.some(ocrBad);
  $("ocr-redo-bad").hidden = !bad;
}

function renderOcrResults() {
  ocr.urls.forEach((u) => URL.revokeObjectURL(u)); ocr.urls = []; ocr.cards = [];
  const box = $("ocr-results"); box.innerHTML = "";
  const any = state.pages.some((p) => p.text);
  if (any) {
    const top = document.createElement("div"); top.className = "ocr-top";
    top.innerHTML = '<p id="ocr-sum" class="ocr-sum"></p>' +
      '<button id="ocr-redo-bad" class="btn ocr-act" hidden>Đọc lại các trang chưa tốt</button>' +
      '<label class="opt"><input type="checkbox" id="keep-lines" checked> Giữ nguyên ngắt dòng khi lưu Word (bỏ tích để nối thành đoạn văn)</label>';
    box.appendChild(top);
    $("ocr-redo-bad").addEventListener("click", () => {
      const idx = []; state.pages.forEach((p, i) => { if (ocrBad(p)) idx.push(i); });
      if (idx.length) runOcr(idx);
    });
  }
  state.pages.forEach((p, i) => {
    const url = URL.createObjectURL(p.blob); ocr.urls.push(url);
    const d = document.createElement("div"); d.className = "ocr-card";
    d.innerHTML = `<div class="ocr-img"><img alt="Trang ${i + 1}" title="Chạm để xem lớn"></div>
      <div class="ocr-txt">
        <div class="ocr-head"><b>Trang ${i + 1}</b><span class="ocr-badge idle"></span></div>
        <textarea spellcheck="false"></textarea>
        <p class="ocr-note"></p>
        <div class="ocr-btns">
          <button class="btn ocr-act" data-a="redo">Đọc lại trang này</button>
          <button class="btn ocr-act" data-a="rot" hidden>Xoay rồi đọc lại</button>
        </div>
      </div>`;
    const img = d.querySelector("img"); img.src = url; img.addEventListener("click", () => ocrZoom(url));
    const ta = d.querySelector("textarea"); ta.value = p.text || "";
    ta.addEventListener("input", () => { p.text = ta.value; document.dispatchEvent(new Event("pageschanged")); });
    d.querySelector('[data-a="redo"]').addEventListener("click", () => runOcr([i]));
    d.querySelector('[data-a="rot"]').addEventListener("click", () => rotateAndRedo(i));
    ocr.cards[i] = { badge: d.querySelector(".ocr-badge"), note: d.querySelector(".ocr-note"), rot: d.querySelector('[data-a="rot"]'), ta, img };
    box.appendChild(d);
    updateCard(i);
  });
  updateSummary();
  $("ocr-actions").hidden = !any;
  ocrLock(ocr.running);
}

// Tạo bộ nhận chữ (dùng chung cho cả lượt đọc). ocr.progress(pct) được gọi khi đang đọc
async function makeOcrWorker() {
  const base = new URL("lib/tess/", location.href).href;
  return Tesseract.createWorker(ocr.lang, 1, {
    workerPath: base + "worker.min.js", corePath: base, langPath: base + "lang", workerBlobURL: false, cacheMethod: "none",
    logger: (m) => {
      if (!ocr.progress) return;
      if (m.status === "recognizing text") ocr.progress(Math.round((m.progress || 0) * 100));
      else if (/loading|initializ/.test(m.status)) ocr.progress(-1);
    },
  });
}
// Đọc chữ một ảnh, trả về {text, conf, chars}
async function readBlob(worker, blob) {
  const r = await worker.recognize(blob);
  const text = cleanText(r.data.text, ocr.lang);
  return { text, conf: r.data.confidence || 0, chars: text.replace(/\s/g, "").length };
}
function applyRead(p, r) { p.text = r.text; p.ocrConf = Math.round(r.conf); p.ocrChars = r.chars; }

// indexes: danh sách chỉ số trang cần đọc; bỏ trống = đọc tất cả (như cũ, có màn che "đang xử lý")
async function runOcr(indexes) {
  if (ocr.running) return;
  const all = !Array.isArray(indexes);
  const list = all ? state.pages.map((_, i) => i) : indexes.filter((i) => state.pages[i]);
  if (!list.length) return;
  ocrMsg(""); ocrLock(true);
  if (all) busy(true, "Đang chuẩn bị bộ nhận chữ…");
  else list.forEach((i) => updateCard(i, "Đang chờ…"));
  let worker, cur = 0;
  const say = (i, text) => { if (all) busy(true, text); else updateCard(i, text); };
  try {
    ocr.progress = (pct) => {
      const i = list[Math.max(cur - 1, 0)];
      say(i, pct < 0 ? "Đang chuẩn bị bộ nhận chữ…" : `Đang nhận chữ trang ${cur}/${list.length}… ${pct}%`);
    };
    if (!all) list.forEach((i) => updateCard(i, "Đang chuẩn bị bộ nhận chữ…"));
    worker = await makeOcrWorker();
    for (const i of list) {
      cur++; say(i, `Đang nhận chữ trang ${cur}/${list.length}…`);
      const p = state.pages[i];
      if (!all) updateCard(i, "Đang đọc…");
      applyRead(p, await readBlob(worker, p.blob));
      if (!all) { ocr.cards[i].ta.value = p.text; updateCard(i); }
    }
    ocr.ran = ocr.lang;
    document.dispatchEvent(new Event("pageschanged")); // lưu chữ vừa nhận vào máy
    ocrMsg("Xong. Bạn có thể sửa chữ ngay trong ô bên dưới.", true);
  } catch (err) {
    list.forEach((i) => updateCard(i));
    ocrMsg("Không nhận chữ được. Lần đầu cần có mạng để tải bộ nhận chữ. Chi tiết: " + (err.message || err));
  } finally {
    ocr.progress = null;
    if (worker) { try { await worker.terminate(); } catch (e) {} }
    if (all) busy(false);
    ocrLock(false); renderOcrResults();
  }
}

// Xoay ảnh trang 90° rồi đọc lại. Thử xoay phải; nếu chưa tốt hơn thì thử xoay trái (ảnh có thể bị nghiêng ngược lại).
// Chỉ giữ ảnh xoay nếu kết quả tốt hơn, nếu không thì giữ nguyên ảnh và chữ cũ.
async function rotateAndRedo(i) {
  if (ocr.running) return;
  const p = state.pages[i]; if (!p) return;
  ocrMsg(""); ocrLock(true);
  let worker;
  try {
    ocr.progress = (pct) => updateCard(i, pct < 0 ? "Đang chuẩn bị bộ nhận chữ…" : `Đang thử xoay… ${pct}%`);
    updateCard(i, "Đang chuẩn bị bộ nhận chữ…");
    worker = await makeOcrWorker();
    const base = await blobToCanvas(p.blob);
    let best = null, bestScore = ocrScore(p.ocrConf || 0, p.ocrChars || 0);
    const oldRank = ocrStatus(p) ? ocrStatus(p).rank : -1;
    for (const turns of [1, 3]) { // 1 = xoay phải 90°, 3 = xoay trái 90°
      const c = rotN(base, turns), blob = await toBlob(c, 0.88);
      const r = await readBlob(worker, blob);
      const rank = r.chars < OCR_MIN_CHARS ? 0 : r.conf < OCR_LOW_CONF ? 1 : 2;
      const sc = ocrScore(r.conf, r.chars);
      if ((rank > oldRank || (rank === oldRank && sc > bestScore)) && (!best || sc > bestScore)) { best = { c, blob, r, turns }; bestScore = sc; }
      if (rank === 2) break; // đã tốt thì khỏi thử hướng còn lại
    }
    if (best) {
      p.blob = best.blob; p.thumb = makeThumb(best.c); p.rot = (p.rot + best.turns) % 4;
      applyRead(p, best.r);
      document.dispatchEvent(new Event("pageschanged"));
      ocrMsg(`Trang ${i + 1}: đã xoay ảnh và đọc tốt hơn.`, true);
    } else ocrMsg(`Trang ${i + 1}: xoay ảnh không đọc tốt hơn nên giữ nguyên như cũ. Bạn thử "Đọc lại trang này" hoặc chỉnh lại góc/bộ lọc ở màn Tài liệu.`);
  } catch (err) {
    ocrMsg("Không nhận chữ được. Chi tiết: " + (err.message || err));
  } finally {
    ocr.progress = null;
    if (worker) { try { await worker.terminate(); } catch (e) {} }
    ocrLock(false); renderOcrResults();
  }
}
const allText = () => state.pages.map((p, i) => (p.text || "").trim()).filter(Boolean).join("\n\n");
async function saveDocx() {
  const keep = $("keep-lines") && $("keep-lines").checked, ja = ocr.lang.includes("jpn");
  const { Document, Packer, Paragraph, TextRun, PageBreak } = docx;
  const children = [];
  state.pages.forEach((p, i) => {
    const text = (p.text || "").trim(); if (!text) return;
    if (children.length) children.push(new Paragraph({ children: [new PageBreak()] }));
    for (const para of text.split(/\n\s*\n/)) {
      const lines = para.split("\n").map((l) => l.trim()).filter(Boolean);
      if (keep) children.push(new Paragraph({ children: lines.map((l, k) => new TextRun({ text: l, break: k ? 1 : 0 })), spacing: { after: 160 } }));
      else children.push(new Paragraph({ children: [new TextRun(lines.join(ja ? "" : " "))], spacing: { after: 160 } }));
    }
  });
  const blob = await Packer.toBlob(new Document({ sections: [{ children }] }));
  await saveFile(blob, "van-ban-" + stamp() + ".docx", blob.type);
}
// auto: undefined = chỉ mở màn hình; "text" = mở rồi tự nhận chữ; "word" = tự nhận chữ rồi tự lưu file Word
async function openOcr(auto) {
  ocrMsg(""); renderOcrResults(); show("ocr");
  if (!auto) return;
  await runOcr();
  if (auto === "word" && state.pages.some((p) => p.text)) { busy(true); await tick(); try { await saveDocx(); } finally { busy(false); } }
}
$("btn-ocr").addEventListener("click", () => openOcr());
// Bấm "Xong" trên camera: tuỳ mục đích đã chọn (Quét / Trích xuất văn bản / Thành Word)
nav.cameraDone = (purpose) => { if (purpose === "text" || purpose === "word") openOcr(purpose); else nav.toDoc(); };
// Nút quay lại của màn nhận chữ do home.js xử lý (về màn tài liệu)
$("ocr-langs").addEventListener("click", (e) => {
  if (!e.target.dataset.l) return; ocr.lang = e.target.dataset.l;
  document.querySelectorAll("#ocr-langs button").forEach((b) => b.classList.toggle("on", b === e.target));
});
$("ocr-start").addEventListener("click", () => runOcr());
$("ocr-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(allText()); ocrMsg("Đã sao chép.", true); } catch (e) { ocrMsg("Máy không cho sao chép tự động, hãy bôi đen chữ và sao chép tay."); }
});
$("ocr-txt").addEventListener("click", () => saveFile(new Blob([allText()], { type: "text/plain" }), "van-ban-" + stamp() + ".txt", "text/plain"));
$("ocr-docx").addEventListener("click", async () => { busy(true); await tick(); try { await saveDocx(); } finally { busy(false); } });

/* ---------- Khởi động ---------- */
renderPages();
waitForCv();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
window.ScanCore = { ocr, tools, parseRange, detectCorners, warp, applyFilter, render, state }; // dùng khi kiểm thử

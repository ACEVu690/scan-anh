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
};

/* ---------- Tiện ích giao diện ---------- */
function show(name) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $("screen-" + name).classList.add("active");
}
function busy(on) { $("busy").hidden = !on; }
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
  let found = null;
  for (const { c, area } of list.slice(0, 6)) {
    if (area < minArea) break;
    const hull = new cv.Mat();
    cv.convexHull(c, hull);
    const approx = new cv.Mat();
    cv.approxPolyDP(hull, approx, 0.02 * cv.arcLength(hull, true), true);
    if (approx.rows === 4) {
      const pts = [];
      for (let i = 0; i < 4; i++) pts.push({ x: approx.data32S[i * 2], y: approx.data32S[i * 2 + 1] });
      found = pts;
    } else if (!found && area > minArea * 1.5) {
      // không ra đúng 4 điểm: lấy hình chữ nhật xoay nhỏ nhất bao quanh
      const r = cv.minAreaRect(hull);
      found = cv.RotatedRect.points(r).map((p) => ({ x: p.x, y: p.y }));
    }
    hull.delete(); approx.delete();
    if (found) break;
  }
  for (const { c } of list) c.delete();
  contours.delete(); hier.delete();
  return found;
}

function detectCorners(canvas) {
  const W = canvas.width, H = canvas.height;
  const k = 700 / Math.max(W, H);                 // dò trên ảnh nhỏ cho nhanh
  const small = document.createElement("canvas");
  small.width = Math.round(W * k); small.height = Math.round(H * k);
  small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);

  const src = cv.imread(small), gray = new cv.Mat(), blur = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  const minArea = small.width * small.height * 0.2;
  let quad = null;

  // Cách 1: tìm đường viền (Canny)
  const edges = new cv.Mat(), kernel = cv.Mat.ones(3, 3, cv.CV_8U);
  cv.Canny(blur, edges, 50, 150);
  cv.dilate(edges, edges, kernel, new cv.Point(-1, -1), 2);
  quad = bestQuad(edges, minArea);

  // Cách 2: tách giấy sáng khỏi nền tối (Otsu)
  if (!quad) {
    const th = new cv.Mat();
    cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(th, th, cv.MORPH_CLOSE, kernel);
    quad = bestQuad(th, minArea);
    th.delete();
  }
  src.delete(); gray.delete(); blur.delete(); edges.delete(); kernel.delete();

  if (quad) {
    const ordered = orderCorners(quad.map((p) => ({ x: p.x / k, y: p.y / k })));
    return { corners: ordered.map(clampPt), found: true };
  }
  const m = 0.05; // không nhận ra: đặt khung lùi vào 5% để người dùng tự kéo
  return {
    corners: [
      { x: W * m, y: H * m }, { x: W * (1 - m), y: H * m },
      { x: W * (1 - m), y: H * (1 - m) }, { x: W * m, y: H * (1 - m) },
    ],
    found: false,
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
      const move = (ev) => {
        const b = svg.getBoundingClientRect();
        p.x = Math.min(s.width, Math.max(0, ((ev.clientX - b.left) / b.width) * s.width));
        p.y = Math.min(s.height, Math.max(0, ((ev.clientY - b.top) / b.height) * s.height));
        update();
      };
      const up = () => { g.removeEventListener("pointermove", move); g.removeEventListener("pointerup", up); };
      g.addEventListener("pointermove", move); g.addEventListener("pointerup", up);
    });
    return g;
  });
  function update() {
    poly.setAttribute("points", state.corners.map((p) => `${p.x},${p.y}`).join(" "));
    handles.forEach((g, i) => g.setAttribute("transform", `translate(${state.corners[i].x} ${state.corners[i].y})`));
  }
  update();
}

async function startEdit(canvas) {
  state.src = canvas;
  show("edit"); busy(true); await tick();
  try {
    const r = detectCorners(canvas);
    state.corners = r.corners;
    $("status").textContent = r.found ? "Đã nhận 4 mép" : "Không nhận được mép, hãy kéo 4 góc";
    drawEditor();
    $("edit-svg").dataset.found = r.found;
  } finally { busy(false); }
}

/* ---------- Màn hình làm rõ ---------- */
async function startFilter() {
  busy(true); await tick();
  try { state.warped = warp(state.src, state.corners); showFilter(); show("filter"); }
  finally { busy(false); }
}
function showFilter() {
  state.result = applyFilter(state.warped, state.filter);
  const out = $("filter-canvas");
  out.width = state.result.width; out.height = state.result.height;
  out.getContext("2d").drawImage(state.result, 0, 0);
  document.querySelectorAll("#chips button").forEach((b) => b.classList.toggle("on", b.dataset.f === state.filter));
}

/* ---------- Danh sách trang & PDF ---------- */
function renderPages() {
  const box = $("pages"); box.innerHTML = "";
  state.pages.forEach((p, i) => {
    const d = document.createElement("div"); d.className = "page";
    d.innerHTML = `<img alt=""><span class="num">${i + 1}</span><div class="acts"><button data-a="rot">Xoay</button><button data-a="del">Xoá</button></div>`;
    d.querySelector("img").src = p.thumb;
    d.querySelector('[data-a="del"]').onclick = () => { state.pages.splice(i, 1); renderPages(); };
    d.querySelector('[data-a="rot"]').onclick = () => { p.canvas = rotate90(p.canvas); p.thumb = makeThumb(p.canvas); renderPages(); };
    box.appendChild(d);
  });
  $("empty").hidden = state.pages.length > 0;
  $("btn-pdf").disabled = state.pages.length === 0;
}
function makeThumb(c) {
  const k = 360 / Math.max(c.width, c.height), t = document.createElement("canvas");
  t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
  t.getContext("2d").drawImage(c, 0, 0, t.width, t.height);
  return t.toDataURL("image/jpeg", 0.8);
}

async function exportPdf() {
  busy(true); await tick();
  try {
    const { jsPDF } = window.jspdf;
    let doc = null;
    for (const p of state.pages) {
      const c = p.canvas, wmm = 210, hmm = (210 * c.height) / c.width; // khổ rộng 210mm (A4), cao theo tỉ lệ ảnh
      const o = wmm > hmm ? "l" : "p";
      if (!doc) doc = new jsPDF({ orientation: o, unit: "mm", format: [wmm, hmm] });
      else doc.addPage([wmm, hmm], o);
      doc.addImage(c.toDataURL("image/jpeg", 0.88), "JPEG", 0, 0, wmm, hmm, undefined, "FAST");
    }
    const blob = doc.output("blob");
    const name = "scan-" + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "") + ".pdf";
    const file = new File([blob], name, { type: "application/pdf" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === "AbortError") return; }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } finally { busy(false); }
}

/* ---------- Hàng đợi ảnh ---------- */
async function nextInQueue() {
  const f = state.queue.shift();
  if (!f) { show("home"); renderPages(); return; }
  if (!state.cvReady) { alert("Bộ xử lý ảnh chưa tải xong, đợi vài giây rồi thử lại."); state.queue = []; return; }
  try { await startEdit(await loadImage(f)); }
  catch (e) { alert("Không đọc được ảnh này."); busy(false); nextInQueue(); }
}
function onFiles(e) {
  state.queue = [...e.target.files]; e.target.value = "";
  nextInQueue();
}

/* ---------- Gắn sự kiện ---------- */
$("in-camera").addEventListener("change", onFiles);
$("in-gallery").addEventListener("change", onFiles);
$("btn-pdf").addEventListener("click", exportPdf);
$("edit-back").addEventListener("click", () => { state.queue = []; show("home"); });
$("edit-auto").addEventListener("click", async () => {
  busy(true); await tick();
  try { const r = detectCorners(state.src); state.corners = r.corners; drawEditor(); } finally { busy(false); }
});
$("edit-full").addEventListener("click", () => {
  const { width: W, height: H } = state.src;
  state.corners = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }]; drawEditor();
});
$("edit-next").addEventListener("click", startFilter);
$("filter-back").addEventListener("click", () => show("edit"));
$("chips").addEventListener("click", async (e) => {
  const f = e.target.dataset.f; if (!f) return;
  state.filter = f; busy(true); await tick(); try { showFilter(); } finally { busy(false); }
});
$("filter-rotate").addEventListener("click", async () => {
  state.warped = rotate90(state.warped); busy(true); await tick(); try { showFilter(); } finally { busy(false); }
});
$("filter-done").addEventListener("click", () => {
  state.pages.push({ canvas: state.result, thumb: makeThumb(state.result) });
  nextInQueue();
});

/* ---------- Khởi động ---------- */
renderPages();
waitForCv();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
window.ScanCore = { detectCorners, warp, applyFilter, state }; // dùng khi kiểm thử

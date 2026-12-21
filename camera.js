/* Camera trực tiếp (agent camera sở hữu file này).
   Mở camera ngay trong app, dò 4 mép giấy liên tục, tự chụp khi giữ yên. */
"use strict";

const cam = {
  active: false,        // phiên camera còn mở (kể cả khi đang ở màn chỉnh góc)
  mode: "single",       // "single" | "batch"
  purpose: "scan",      // "scan" | "text" | "word"
  base: 0,              // số trang lúc mở phiên (để đếm "N trang")
  stream: null,
  token: 0,             // đổi mỗi lần bật/tắt, để bỏ qua kết quả cũ
  busy: false,          // đang xử lý ảnh vừa chụp
  loopTimer: null,
  small: document.createElement("canvas"),
  seen: 0,              // số lần liên tiếp reliable
  shown: null,          // khung đang hiển thị (đã làm mượt, toạ độ 0..1)
  lastSeenAt: 0,
  anchor: null, holdStart: 0,   // để tính "giữ yên"
  armed: true,          // false = vừa chụp xong, chờ khung mất/dịch chuyển mới chụp lại
  shotAt: null,         // khung lúc vừa chụp
};
const CAM = { DETECT_MS: 250, KEEP_MS: 500, STILL: 0.025, MOVE: 0.08, HOLD_MS: 1200 };

/* ---------- Mở / tắt camera ---------- */
function openCamera() {
  cam.active = true;
  cam.base = state.pages.length;
  show("camera");
  startCamera();
}

async function startCamera() {
  const my = ++cam.token;
  stopStream();
  resetTracking();
  $("cam-fail").hidden = true;
  setMsg("Đang mở camera…");
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("nosupport");
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    if (my !== cam.token) { stream.getTracks().forEach((t) => t.stop()); return; } // đã rời màn hình
    cam.stream = stream;
    const v = $("cam-video");
    v.srcObject = stream;
    v.muted = true;
    await v.play().catch(() => {});
    layoutCamera();
    setMsg("Đưa tờ giấy vào khung");
    scheduleLoop();
  } catch (e) {
    if (my !== cam.token) return;
    const denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
    $("cam-fail-text").textContent = denied
      ? "Chưa được cấp quyền camera. Hãy cho phép camera trong cài đặt trình duyệt, hoặc chụp bằng camera máy."
      : "Không mở được camera trên thiết bị này. Bạn có thể chụp bằng camera máy.";
    $("cam-fail").hidden = false;
    setMsg("");
  }
}

function stopStream() {
  clearTimeout(cam.loopTimer); cam.loopTimer = null;
  if (cam.stream) { cam.stream.getTracks().forEach((t) => t.stop()); cam.stream = null; }
  const v = $("cam-video");
  if (v.srcObject) v.srcObject = null;
}
function stopCamera() { cam.token++; stopStream(); resetTracking(); }

function cameraScreenOn() { return $("screen-camera").classList.contains("active"); }

nav.camActive = () => cam.active;
nav.toCamera = () => { show("camera"); startCamera(); };
nav.onShow = (name) => { if (name !== "camera") stopCamera(); };

document.addEventListener("visibilitychange", () => {
  if (!cam.active || !cameraScreenOn()) return;
  if (document.hidden) stopCamera(); else startCamera();
});

/* ---------- Bố cục: đặt video + SVG đúng vùng hiển thị ---------- */
function layoutCamera() {
  const v = $("cam-video"), st = $("cam-stage"), svg = $("cam-svg");
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return;
  const W = st.clientWidth, H = st.clientHeight;
  const k = Math.min(W / vw, H / vh);
  const w = Math.round(vw * k), h = Math.round(vh * k);
  const l = Math.round((W - w) / 2), t = Math.round((H - h) / 2);
  for (const el of [v, svg]) { el.style.left = l + "px"; el.style.top = t + "px"; el.style.width = w + "px"; el.style.height = h + "px"; }
  svg.setAttribute("viewBox", `0 0 ${vw} ${vh}`);
}
window.addEventListener("resize", layoutCamera);
window.addEventListener("orientationchange", () => setTimeout(layoutCamera, 200));
$("cam-video").addEventListener("loadedmetadata", layoutCamera);

function setMsg(t) { $("cam-msg").textContent = t; }
function updateCount() {
  const n = state.pages.length - cam.base;
  $("cam-count").textContent = n + " trang";
  $("cam-done").disabled = n < 1;
}
let toastTimer = null;
function toast(t) {
  const el = $("cam-toast"); el.textContent = t; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 1500);
}

/* ---------- Dò mép trực tiếp ---------- */
function resetTracking() {
  cam.seen = 0; cam.shown = null; cam.anchor = null; cam.holdStart = 0; cam.armed = true; cam.shotAt = null;
  $("cam-poly").setAttribute("points", "");
  $("cam-state").textContent = "";
}
function scheduleLoop() {
  clearTimeout(cam.loopTimer);
  cam.loopTimer = setTimeout(loopOnce, CAM.DETECT_MS);
}
function loopOnce() {
  const my = cam.token;
  const v = $("cam-video");
  if (!cam.stream) return;
  try {
    if (!cam.busy && !document.hidden && state.cvReady && v.videoWidth && v.readyState >= 2) detectStep(v);
  } catch (e) { console.warn("dò mép lỗi", e); }
  if (my === cam.token) scheduleLoop();   // nối tiếp sau khi lượt này xong (không chồng lượt)
}
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
// khoảng dịch chuyển lớn nhất giữa 2 bộ góc (toạ độ chuẩn hoá theo đường chéo = sqrt(2)... dùng toạ độ 0..1 nên chia sqrt(2))
function shift(a, b) { let m = 0; for (let i = 0; i < 4; i++) m = Math.max(m, dist(a[i], b[i])); return m / Math.SQRT2; }

function detectStep(v) {
  const k = 320 / Math.max(v.videoWidth, v.videoHeight);
  const s = cam.small;
  s.width = Math.round(v.videoWidth * k); s.height = Math.round(v.videoHeight * k);
  s.getContext("2d").drawImage(v, 0, 0, s.width, s.height);
  const r = detectCorners(s, { live: true, maxSide: 320 });
  const now = performance.now();
  if (r && r.reliable === true) {
    const pts = r.corners.map((p) => ({ x: p.x / s.width, y: p.y / s.height }));
    cam.seen++;
    cam.lastSeenAt = now;
    if (cam.seen >= 2) {
      cam.shown = cam.shown ? cam.shown.map((p, i) => ({ x: p.x * 0.5 + pts[i].x * 0.5, y: p.y * 0.5 + pts[i].y * 0.5 })) : pts;
    }
  } else {
    cam.seen = 0;
    if (cam.shown && now - cam.lastSeenAt > CAM.KEEP_MS) cam.shown = null;
  }
  drawFrame();
  updateHold(now);
}

function drawFrame() {
  const poly = $("cam-poly"), v = $("cam-video");
  if (!cam.shown) { poly.setAttribute("points", ""); setMsg("Đưa tờ giấy vào khung"); return; }
  poly.setAttribute("points", cam.shown.map((p) => `${p.x * v.videoWidth},${p.y * v.videoHeight}`).join(" "));
  setMsg("Đã bắt 4 mép giấy" + ($("cam-auto").checked ? " - Giữ yên để tự chụp" : ""));
}

function updateHold(now) {
  const poly = $("cam-poly"), st = $("cam-state");
  const f = cam.shown;
  if (!f) { cam.anchor = null; cam.armed = true; cam.shotAt = null; poly.classList.remove("hold"); st.textContent = $("cam-auto").checked ? "Tự chụp: chờ giấy" : "Tự chụp: tắt"; return; }
  // tháo ngòi lại khi dịch chuyển đủ lớn sau lần chụp
  if (!cam.armed && cam.shotAt && shift(f, cam.shotAt) > CAM.MOVE) cam.armed = true;
  if (!$("cam-auto").checked) { poly.classList.remove("hold"); st.textContent = "Tự chụp: tắt"; cam.anchor = null; return; }
  if (!cam.armed) { poly.classList.remove("hold"); st.textContent = "Đã chụp, dời giấy để chụp tiếp"; cam.anchor = null; return; }
  if (!cam.anchor || shift(f, cam.anchor) > CAM.STILL) { cam.anchor = f.map((p) => ({ ...p })); cam.holdStart = now; }
  const held = now - cam.holdStart;
  poly.classList.toggle("hold", held > 200);
  st.textContent = held > 200 ? "Giữ yên… " + Math.max(0.1, (CAM.HOLD_MS - held) / 1000).toFixed(1) + "s" : "Tự chụp: bật";
  if (held >= CAM.HOLD_MS && !cam.busy) { cam.armed = false; cam.shotAt = f.map((p) => ({ ...p })); capture(); }
}

/* ---------- Chụp ---------- */
function grabFrame() {
  const v = $("cam-video");
  const k = Math.min(1, MAX_SIDE / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  return c;
}
async function capture() {
  if (cam.busy || !cam.stream || !$("cam-video").videoWidth) return;
  if (!state.cvReady) { toast("Bộ xử lý ảnh chưa sẵn sàng"); return; }
  cam.busy = true;
  try {
    const canvas = grabFrame();
    cam.armed = false; cam.shotAt = cam.shown ? cam.shown.map((p) => ({ ...p })) : null;
    if (cam.mode === "single") {
      state.queue = []; state.editIndex = -1;
      await startEdit(canvas);      // show("edit") sẽ tự tắt camera
    } else {
      $("cam-poly").classList.remove("hold");
      const corners = detectCorners(canvas).corners;
      addPage(await makePage(canvas, corners, state.filter, 0));
      updateCount();
      toast("Đã lưu trang " + (state.pages.length - cam.base));
    }
  } catch (e) {
    console.error(e); toast("Chụp không được, thử lại");
  } finally { cam.busy = false; busy(false); }
}

/* ---------- Gắn sự kiện ---------- */
function setMode(m) {
  cam.mode = m;
  $("cam-mode-single").classList.toggle("on", m === "single");
  $("cam-mode-batch").classList.toggle("on", m === "batch");
}
$("cam-mode-single").addEventListener("click", () => setMode("single"));
$("cam-mode-batch").addEventListener("click", () => setMode("batch"));
document.querySelectorAll(".cam-tab").forEach((b) => b.addEventListener("click", () => {
  cam.purpose = b.dataset.p;
  document.querySelectorAll(".cam-tab").forEach((x) => x.classList.toggle("on", x === b));
}));
$("cam-auto").checked = localStorage.getItem("camAuto") !== "0";
$("cam-auto").addEventListener("change", () => {
  localStorage.setItem("camAuto", $("cam-auto").checked ? "1" : "0");
  cam.anchor = null;
});
$("cam-shot").addEventListener("click", capture);
$("cam-close").addEventListener("click", () => { cam.active = false; nav.toDoc(); });
$("cam-done").addEventListener("click", () => { cam.active = false; nav.cameraDone(cam.purpose); });
$("cam-in-gallery").addEventListener("change", (e) => {
  const files = [...e.target.files]; e.target.value = "";
  if (files.length) runQueue(files, cam.mode === "batch" ? "quick" : "manual");
});
$("cam-in-fallback").addEventListener("change", (e) => {
  const files = [...e.target.files]; e.target.value = "";
  if (files.length) runQueue(files, "manual");
});
// cập nhật nhãn mỗi khi quay lại màn hình camera
const _oldOnShow = nav.onShow;
nav.onShow = (name) => { _oldOnShow(name); if (name === "camera") updateCount(); };

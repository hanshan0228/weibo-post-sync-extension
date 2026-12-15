/**
 * ocr_boot.js - Lightweight Offscreen host for Dedicated Web Worker OCR.
 * Keeps the extension renderer main thread 100% responsive (popup never freezes).
 */
window.__ocrBootError = "";
window.__ocrReady = true;
window.__ocrStage = "idle";
window.__ocrStageAt = Date.now();

let ocrWorker = null;
let workerInitPromise = null;
let workerInitReject = null;
let reqSeq = 0;
const pendingRequests = new Map();

function setStage(stage) {
  window.__ocrStage = String(stage || "unknown");
  window.__ocrStageAt = Date.now();
}

function rejectAllPending(reason) {
  const errMsg = String(reason || "本地 OCR Worker 已重置");
  for (const [id, entry] of pendingRequests.entries()) {
    pendingRequests.delete(id);
    try {
      entry.resolve({ ok: false, error: errMsg });
    } catch (_) {}
  }
}

function terminateWorker(reason = "本地 OCR Worker 已重置") {
  if (ocrWorker) {
    try {
      ocrWorker.terminate();
    } catch (_) {}
    ocrWorker = null;
  }
  const rejectInit = workerInitReject;
  workerInitReject = null;
  workerInitPromise = null;
  if (typeof rejectInit === "function") {
    try {
      rejectInit(new Error(String(reason || "本地 OCR Worker 已重置")));
    } catch (_) {}
  }
  rejectAllPending(reason);
  setStage("idle");
}

function ensureWorker() {
  if (ocrWorker && workerInitPromise) return workerInitPromise;

  const baseUrl = chrome.runtime.getURL("");
  const workerUrl = chrome.runtime.getURL("offscreen/ocr_worker.js");
  const w = new Worker(workerUrl, { type: "module" });
  ocrWorker = w;
  window.__ocrBootError = "";
  setStage("worker_boot");

  workerInitPromise = new Promise((resolve, reject) => {
    let initSettled = false;
    workerInitReject = (err) => {
      if (!initSettled) {
        initSettled = true;
        reject(err);
      }
    };

    w.onmessage = (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "STAGE") {
        setStage(msg.stage);
        return;
      }
      if (msg.type === "INIT_DONE") {
        if (!initSettled) {
          initSettled = true;
          workerInitReject = null;
          if (msg.ok) {
            setStage(msg.stage || "idle");
            resolve(w);
          } else {
            const errMsg = msg.error || "OCR Worker 初始化失败";
            window.__ocrBootError = errMsg;
            terminateWorker(errMsg);
            reject(new Error(errMsg));
          }
        }
        return;
      }
      if (msg.type === "OCR_RESULT") {
        const entry = pendingRequests.get(msg.id);
        if (entry) {
          pendingRequests.delete(msg.id);
          entry.resolve(msg.res || { ok: false, error: "OCR Worker 返回空结果" });
        }
      }
    };

    w.onerror = (e) => {
      const errMsg = e?.message || "OCR Worker 运行崩溃";
      window.__ocrBootError = errMsg;
      if (!initSettled) {
        initSettled = true;
        reject(new Error(errMsg));
      }
      terminateWorker(errMsg);
    };

    w.postMessage({ type: "INIT", baseUrl });
  });

  return workerInitPromise;
}

window.addEventListener("error", (e) => {
  window.__ocrBootError = e?.error?.message || e?.message || "未知脚本加载错误";
});
window.addEventListener("unhandledrejection", (e) => {
  window.__ocrBootError = e?.reason?.message || String(e?.reason || "未捕获异步错误");
});

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (!request) return false;

  if (request.action === "OFFSCREEN_PING") {
    sendResponse({
      ok: true,
      stage: window.__ocrStage || "idle",
      workerAlive: Boolean(ocrWorker),
    });
    return false;
  }

  if (request.action === "OFFSCREEN_STATUS") {
    sendResponse({
      ok: true,
      ready: Boolean(window.__ocrReady),
      stage: window.__ocrStage || "unknown",
      stageMs: Math.max(0, Date.now() - Number(window.__ocrStageAt || Date.now())),
      bootError: window.__ocrBootError || "",
      workerAlive: Boolean(ocrWorker),
    });
    return false;
  }

  if (request.action === "OFFSCREEN_RESET_WORKER") {
    terminateWorker(request.reason || "OCR 超时自动重置");
    sendResponse({ ok: true });
    return false;
  }

  if (request.action === "OFFSCREEN_RUN_LOCAL_OCR") {
    const imageDataUrl = String(request.imageDataUrl || "").trim();
    if (!imageDataUrl) {
      sendResponse({ ok: false, error: "缺少待识别图片数据" });
      return false;
    }
    const id = ++reqSeq;
    const baseUrl = chrome.runtime.getURL("");
    ensureWorker()
      .then((w) => new Promise((resolve) => {
        pendingRequests.set(id, { resolve });
        w.postMessage({ type: "RUN_OCR", id, imageDataUrl, baseUrl });
      }))
      .then((res) => sendResponse(res))
      .catch((err) => {
        const errMsg = err?.message || String(err);
        setStage("error:" + errMsg);
        sendResponse({ ok: false, error: errMsg });
      });
    return true;
  }

  return false;
});

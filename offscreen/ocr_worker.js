/**
 * ocr_worker.js - Dedicated Web Worker runner for local PaddleOCR (OpenCV + ONNX Runtime Web).
 * Runs the entire 10MB ocr_offscreen.js bundle + 40MB WASM/ONNX models off the extension main thread
 * so popup.html never freezes during model boot, image decode, or OCR inference.
 */

let extBaseUrl = "";
let bundleLoaded = false;
const ocrMessageListeners = [];

function postStage(stage) {
  try {
    self.postMessage({ type: "STAGE", stage: String(stage || "unknown") });
  } catch (_) {}
}

function initWorkerShims(baseUrl) {
  extBaseUrl = String(baseUrl || new URL("../", self.location.href).href);
  if (!extBaseUrl.endsWith("/")) extBaseUrl += "/";

  // Expose window alias and intercept stage updates from ocr_offscreen.js
  self.window = self;
  let internalStage = "worker_boot";
  Object.defineProperty(self, "__ocrStage", {
    configurable: true,
    enumerable: true,
    get() {
      return internalStage;
    },
    set(val) {
      internalStage = String(val || "unknown");
      self.__ocrStageAt = Date.now();
      postStage(internalStage);
    },
  });
  self.__ocrStageAt = Date.now();
  self.__ocrReady = false;
  self.__ocrBootError = "";

  if (typeof self.OffscreenCanvas === "function") {
    self.HTMLCanvasElement = self.OffscreenCanvas;
  }
  if (typeof self.HTMLImageElement === "undefined") {
    self.HTMLImageElement = function HTMLImageElement() {};
  }
  if (typeof self.Image === "undefined") {
    self.Image = class WorkerImageFallback {
      set src(_val) {
        queueMicrotask(() => {
          if (typeof this.onerror === "function") this.onerror(new Error("图片解码失败"));
        });
      }
    };
  }
  if (typeof self.HTMLVideoElement === "undefined") {
    self.HTMLVideoElement = function HTMLVideoElement() {};
  }

  const makeDummyEl = () => ({
    style: {},
    append: () => {},
    appendChild: () => {},
    removeChild: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    parentNode: { insertBefore: () => {} },
  });

  self.document = {
    title: "",
    currentScript: { src: new URL("offscreen/ocr_offscreen.js", extBaseUrl).href },
    body: makeDummyEl(),
    createElement(tag) {
      if (String(tag || "").toLowerCase() === "canvas" && typeof OffscreenCanvas === "function") {
        return new OffscreenCanvas(1, 1);
      }
      return makeDummyEl();
    },
    getElementById() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  self.chrome = {
    runtime: {
      getURL(relPath) {
        return new URL(String(relPath || "").replace(/^\/+/, ""), extBaseUrl).href;
      },
      onMessage: {
        addListener(fn) {
          if (typeof fn === "function") ocrMessageListeners.push(fn);
        },
      },
    },
  };
}

function dispatchToBundle(request) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sendResponse = (resp) => {
      if (settled) return;
      settled = true;
      resolve(resp);
    };
    let handled = false;
    for (const listener of ocrMessageListeners) {
      try {
        const ret = listener(request, {}, sendResponse);
        if (ret === true) {
          handled = true;
          break;
        }
        if (settled) {
          handled = true;
          break;
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(err);
        }
        return;
      }
    }
    if (!handled && !settled) {
      settled = true;
      reject(new Error("OCR Worker 未注册消息处理器"));
    }
  });
}

self.addEventListener("error", (e) => {
  const msg = e?.error?.message || e?.message || "OCR Worker 未知错误";
  self.__ocrBootError = msg;
  postStage("error:" + msg);
});

self.addEventListener("unhandledrejection", (e) => {
  const msg = e?.reason?.message || String(e?.reason || "OCR Worker 未捕获异步错误");
  self.__ocrBootError = msg;
  postStage("error:" + msg);
});

self.onmessage = async (event) => {
  const msg = event?.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "INIT") {
    try {
      if (!bundleLoaded) {
        initWorkerShims(msg.baseUrl);
        postStage("worker_loading_bundle");
        await import(new URL("offscreen/ocr_offscreen.js", extBaseUrl).href);
        bundleLoaded = true;
      }
      self.postMessage({ type: "INIT_DONE", ok: true, stage: self.__ocrStage || "idle" });
    } catch (err) {
      const errMsg = err?.message || String(err);
      self.postMessage({ type: "INIT_DONE", ok: false, error: errMsg });
    }
    return;
  }

  if (msg.type === "RUN_OCR") {
    const { id, imageDataUrl } = msg;
    try {
      if (!bundleLoaded) {
        initWorkerShims(msg.baseUrl);
        postStage("worker_loading_bundle");
        await import(new URL("offscreen/ocr_offscreen.js", extBaseUrl).href);
        bundleLoaded = true;
      }
      const res = await dispatchToBundle({
        action: "OFFSCREEN_RUN_LOCAL_OCR",
        imageDataUrl,
      });
      self.postMessage({ type: "OCR_RESULT", id, res });
    } catch (err) {
      self.postMessage({
        type: "OCR_RESULT",
        id,
        res: { ok: false, error: err?.message || String(err) },
      });
    }
  }
};

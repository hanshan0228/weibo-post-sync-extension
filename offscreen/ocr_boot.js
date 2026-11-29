window.__ocrBootError = "";
window.__ocrReady = false;
window.__ocrStage = "boot";
window.__ocrStageAt = Date.now();
window.addEventListener("error", (e) => {
  window.__ocrBootError = e?.error?.message || e?.message || "未知脚本加载错误";
});
window.addEventListener("unhandledrejection", (e) => {
  window.__ocrBootError = e?.reason?.message || String(e?.reason || "未捕获异步错误");
});
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (!request) return false;
  if (request.action === "OFFSCREEN_PING" && !window.__ocrReady) {
    sendResponse({
      ok: false,
      initializing: !window.__ocrBootError,
      error: window.__ocrBootError || "",
      stage: window.__ocrStage,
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
    });
    return false;
  }
  return false;
});

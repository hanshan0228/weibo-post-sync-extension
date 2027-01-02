/**
 * service_worker.js - 稳健直通版后台调度引擎 (Manifest V3)
 * 彻底解决：
 * 1. "Could not establish connection. Receiving end does not exist"
 * 2. "Cannot access contents of the page" (针对 Tab Wrangler / Chrome 内存节省程序导致的 discarded/unloaded 休眠标签页自动唤醒重载，以及 CAS 登录重定向精确识别)
 */

if (typeof importScripts === "function") {
  importScripts("core/receipt_store.js", "core/diagnostics.js", "topic_pinner.js", "hotsearch_writer.js");
}

let state = {
  isRunning: false,
  stage: "准备就绪",
  percentage: 0,
  logs: [],
  lastSummary: null,
};

let activeJob = null;
let pipelineReservation = null;
const pipelineQueue = [];
let pipelineQueueDraining = false;

function syncPipelineQueueProgress() {
  if (pipelineQueue.length > 0) {
    const totalTasks = pipelineQueue.reduce((sum, item) => {
      if (item.kind === "schedule_fire") return sum + (Array.isArray(item.taskIds) ? item.taskIds.length : 1);
      const sel = item.config?.selectedTasks;
      return sum + (Array.isArray(sel) && sel.length > 0 ? sel.length : 1);
    }, 0);
    reportGlobalJobProgress("pipelineQueue", {
      label: "发布排队队列",
      stage: `排队等待中 (${pipelineQueue.length} 批 · 约 ${totalTasks} 条)`,
      percentage: 0,
      isRunning: true,
      status: "running",
    });
  } else if (activeJobsMap.pipelineQueue) {
    delete activeJobsMap.pipelineQueue;
    chrome.runtime.sendMessage({
      action: "PIPELINE_PROGRESS",
      payload: {
        stage: state.stage,
        percentage: state.percentage,
        isRunning: state.isRunning,
        activeJobs: Object.values(activeJobsMap),
        queueLength: 0,
      },
    }).catch(() => {});
  }
}

function isScheduleTaskQueued(taskId) {
  if (!taskId) return false;
  return pipelineQueue.some(
    (entry) => entry && entry.kind === "schedule_fire" && Array.isArray(entry.taskIds) && entry.taskIds.includes(taskId)
  );
}

function removeScheduleTasksFromQueue(taskIds) {
  if (!Array.isArray(taskIds) || !taskIds.length || pipelineQueue.length === 0) return 0;
  const rmSet = new Set(taskIds);
  let removed = 0;
  for (let idx = pipelineQueue.length - 1; idx >= 0; idx--) {
    const entry = pipelineQueue[idx];
    if (!entry || entry.kind !== "schedule_fire" || !Array.isArray(entry.taskIds)) continue;
    const nextIds = entry.taskIds.filter((id) => !rmSet.has(id));
    removed += entry.taskIds.length - nextIds.length;
    if (nextIds.length === 0) {
      pipelineQueue.splice(idx, 1);
    } else {
      entry.taskIds = nextIds;
    }
  }
  if (removed > 0) syncPipelineQueueProgress();
  return removed;
}

async function clearPipelineQueue() {
  if (pipelineQueue.length === 0) return 0;
  const clearedEntries = pipelineQueue.splice(0, pipelineQueue.length);
  const queuedSchedIds = new Set();
  for (const entry of clearedEntries) {
    if (entry?.kind === "schedule_fire" && Array.isArray(entry.taskIds)) {
      entry.taskIds.forEach((id) => queuedSchedIds.add(id));
    }
  }
  if (queuedSchedIds.size > 0) {
    await withScheduleMutation(async () => {
      const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
      let changed = false;
      const nextTasks = scheduledTasks.map((t) => {
        if (t && queuedSchedIds.has(t.id) && t.queuedImmediate) {
          changed = true;
          return { ...t, queuedImmediate: false };
        }
        return t;
      });
      if (changed) {
        await chrome.storage.local.set({ scheduledTasks: nextTasks });
        await Promise.all(
          nextTasks
            .filter((t) => t && queuedSchedIds.has(t.id) && t.status === "pending" && Number.isFinite(t.fireAtTimestamp))
            .map((t) => armSchedule(t).catch(() => {}))
        );
      }
    }).catch(() => {});
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  }
  syncPipelineQueueProgress();
  return clearedEntries.length;
}

function scheduleNextPipelineDrain() {
  if (pipelineQueue.length > 0) {
    Promise.resolve().then(() => drainPipelineQueue().catch((err) => appendLog(`排队队列推进异常: ${err.message}`, "error")));
    return;
  }
  setTimeout(() => sweepAndRunDueSchedules("post_finish").catch(() => {}), 50);
}

async function drainPipelineQueue() {
  await stateReady;
  if (pipelineQueueDraining || state.isRunning || pipelineReservation) return;
  if (pipelineQueue.length === 0) {
    syncPipelineQueueProgress();
    return;
  }
  pipelineQueueDraining = true;
  try {
    while (pipelineQueue.length > 0) {
      if (state.isRunning || pipelineReservation) break;
      const entry = pipelineQueue.shift();
      syncPipelineQueueProgress();
      if (!entry) continue;

      if (entry.kind === "manual") {
        const resv = {};
        pipelineReservation = resv;
        try {
          appendLog(`开始执行排队中的手动发布任务（剩余排队 ${pipelineQueue.length} 批）...`, "info");
          const summary = await startPipeline({ ...(entry.config || {}), asyncWriteBack: entry.config?.asyncWriteBack !== false }, resv);
          if (entry.clearParserCacheOnSuccess && summary && !summary.dryRun) {
            await chrome.storage.local.set({
              cachedParsedTasks: [],
              cachedParsedSharedImages: [],
              cachedParsedInput: "",
              cachedParsedAt: 0,
            }).catch(() => {});
          }
        } catch (queueErr) {
          appendLog(`排队手动发布执行异常: ${queueErr?.message || queueErr}`, "error");
        } finally {
          if (pipelineReservation === resv) pipelineReservation = null;
        }
      } else if (entry.kind === "schedule_fire") {
        const taskIds = Array.isArray(entry.taskIds) ? entry.taskIds : [];
        if (!taskIds.length) continue;
        const { dryRun: globalDryRun, silentMode, schedulePaused = false } = await chrome.storage.local.get(["dryRun", "silentMode", "schedulePaused"]);
        if (schedulePaused) {
          await withScheduleMutation(async () => {
            const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
            const nextTasks = scheduledTasks.map((t) =>
              t && taskIds.includes(t.id) && t.queuedImmediate ? { ...t, queuedImmediate: false } : t
            );
            await chrome.storage.local.set({ scheduledTasks: nextTasks });
          }).catch(() => {});
          chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
          appendLog("定时队列当前已暂停，已跳过排队的定时立即发布任务", "warn");
          continue;
        }
        const resv = {};
        pipelineReservation = resv;
        let targets = [];
        try {
          targets = await withScheduleMutation(async () => {
            const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
            const selected = scheduledTasks.filter((t) => t && taskIds.includes(t.id) && ["pending", "error"].includes(t.status));
            if (!selected.length) return [];
            const claimed = selected.map((task) => ({
              ...task,
              status: "firing",
              queuedImmediate: false,
              firingAt: Date.now(),
              fromSchedule: true,
              dryRun: typeof task.dryRun === "boolean" ? task.dryRun : globalDryRun !== false,
            }));
            await chrome.storage.local.set({
              scheduledTasks: scheduledTasks.map((task) => claimed.find((item) => item.id === task.id) || task),
            });
            await Promise.all(claimed.map((task) => chrome.alarms.clear(task.id)));
            return claimed;
          });
          if (!targets.length) continue;
          chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
          appendLog(`开始执行排队中的立即发布任务（${targets.length} 条，剩余排队 ${pipelineQueue.length} 批）...`, "info");
          let error = "任务未完成，请核对运行日志";
          const startedScheduleIds = new Set();
          try {
            await startPipeline(
              {
                dryRun: globalDryRun !== false,
                useTaskDryRun: true,
                silentMode: silentMode !== false,
                asyncWriteBack: true,
                selectedTasks: targets,
                __startedScheduleIds: startedScheduleIds,
              },
              resv
            );
          } catch (pipelineError) {
            error = pipelineError.message;
            appendLog(`排队立即发布异常: ${error}`, "error");
          } finally {
            await finalizeScheduledBatch(targets.map((task) => task.id), error, startedScheduleIds);
          }
        } catch (schedQueueErr) {
          appendLog(`排队定时批次调度异常: ${schedQueueErr?.message || schedQueueErr}`, "error");
        } finally {
          if (pipelineReservation === resv) pipelineReservation = null;
        }
      }
    }
  } finally {
    pipelineQueueDraining = false;
    syncPipelineQueueProgress();
    if (pipelineQueue.length > 0 && !state.isRunning && !pipelineReservation) {
      Promise.resolve().then(() => drainPipelineQueue().catch(() => {}));
    } else if (!state.isRunning && !pipelineReservation) {
      setTimeout(() => sweepAndRunDueSchedules("post_finish").catch(() => {}), 50);
    }
  }
}

const RUN_LOGS_MAX = 400;
const ERROR_LOGS_MAX = 500;
const ERROR_LOGS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
let errorLogsCache = [];
let errorLogMutationQueue = Promise.resolve();

function formatLogTime(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function pruneErrorLogs(logs, now = Date.now()) {
  const list = Array.isArray(logs) ? logs : [];
  const kept = list.filter((item) => item && item.detail && (!Number.isFinite(item.timestamp) || now - item.timestamp <= ERROR_LOGS_RETENTION_MS));
  return kept.length > ERROR_LOGS_MAX ? kept.slice(kept.length - ERROR_LOGS_MAX) : kept;
}

let stateHydrated = false;
let stateSyncPending = false;
const stateReady = chrome.storage.local.get(["pipelineState", "errorLogs"]).then((res) => {
  const earlyLogs = Array.isArray(state.logs) ? state.logs.slice() : [];
  if (res.pipelineState) {
    state = { ...state, ...res.pipelineState, isRunning: false };
    const restoredLogs = Array.isArray(state.logs) ? state.logs : [];
    const mergedLogs = earlyLogs.length > 0 ? [...restoredLogs, ...earlyLogs] : restoredLogs;
    state.logs = mergedLogs.length > RUN_LOGS_MAX ? mergedLogs.slice(mergedLogs.length - RUN_LOGS_MAX) : mergedLogs;
    if (res.pipelineState.isRunning) state.stage = "上次任务已中断，请核对发布回执";
  }
  if (Array.isArray(res.errorLogs)) {
    const seenErr = new Set(res.errorLogs.map((e) => `${e?.timestamp || ""}|${e?.detail || ""}`));
    const earlyErrs = errorLogsCache.filter((e) => !seenErr.has(`${e?.timestamp || ""}|${e?.detail || ""}`));
    errorLogsCache = pruneErrorLogs([...res.errorLogs, ...earlyErrs]);
  }
  stateHydrated = true;
  if (stateSyncPending || earlyLogs.length > 0) {
    stateSyncPending = false;
    syncState();
  }
}).catch((error) => {
  stateHydrated = true;
  console.error("恢复流水线状态失败:", error);
});

// 仅内存态：标记当前确实在执行提交的待核对记录，防止运行期间被人工补录/解除。
// Service Worker 重启后自动清空，此时流水线已中断，记录转为可人工核对的待确认状态。
const activePendingSubmissionIds = new Set();

let scheduleMutationQueue = Promise.resolve();
function withScheduleMutation(operation) {
  const result = scheduleMutationQueue.then(operation);
  scheduleMutationQueue = result.catch((error) => console.warn("定时队列操作失败:", error.message));
  return result;
}

async function updateScheduledTask(taskId, updates) {
  return withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const updated = scheduledTasks.map((task) => task.id === taskId ? { ...task, ...updates } : task);
    await chrome.storage.local.set({ scheduledTasks: updated });
  });
}

// 初始化防盗链请求头修改规则 (docs.qq.com / alidocs.dingtalk.com 防盗链 & 扩展后台直连微博 API Referer/Origin 对齐)
function initRefererRules() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) return;
  const rules = [
    {
      id: 1001,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "Referer", operation: "set", value: "https://docs.qq.com/" }
        ]
      },
      condition: {
        urlFilter: "docs.qq.com",
        resourceTypes: ["xmlhttprequest", "image", "other", "sub_frame"]
      }
    },
    {
      id: 1008,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "Referer", operation: "set", value: "https://alidocs.dingtalk.com/" }
        ]
      },
      condition: {
        urlFilter: "||alidocs.dingtalk.com/",
        resourceTypes: ["xmlhttprequest", "image", "other", "sub_frame"]
      }
    },
    {
      id: 1009,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "Referer", operation: "set", value: "https://weibo.com/" }
        ]
      },
      condition: {
        urlFilter: "||sinaimg.cn/",
        resourceTypes: ["xmlhttprequest", "image", "other"]
      }
    }
  ];

  const extId = chrome?.runtime?.id;
  if (extId) {
    const weiboSites = [
      { idBase: 1002, originIdBase: 1005, urlFilter: "||weibo.com/", excludedRequestDomains: ["s.weibo.com", "m.s.weibo.com"], referer: "https://weibo.com/", origin: "https://weibo.com", prio: 1 },
      { idBase: 1003, originIdBase: 1006, urlFilter: "||s.weibo.com/", excludedRequestDomains: ["m.s.weibo.com"], referer: "https://s.weibo.com/", origin: "https://s.weibo.com", prio: 2 },
      { idBase: 1004, originIdBase: 1007, urlFilter: "||m.s.weibo.com/", excludedRequestDomains: undefined, referer: "https://m.s.weibo.com/", origin: "https://m.s.weibo.com", prio: 3 }
    ];
    for (const site of weiboSites) {
      const baseCond = {
        urlFilter: site.urlFilter,
        initiatorDomains: [extId],
        resourceTypes: ["xmlhttprequest"],
        ...(site.excludedRequestDomains ? { excludedRequestDomains: site.excludedRequestDomains } : {})
      };
      rules.push({
        id: site.idBase,
        priority: site.prio,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "Referer", operation: "set", value: site.referer }] },
        condition: baseCond
      });
      rules.push({
        id: site.originIdBase,
        priority: site.prio + 3,
        action: { type: "modifyHeaders", requestHeaders: [{ header: "Origin", operation: "set", value: site.origin }] },
        condition: { ...baseCond, requestMethods: ["post"] }
      });
    }
  }

  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009],
    addRules: rules
  }).catch((e) => console.warn("DeclarativeNetRequest init:", e));
}
async function injectWeiboCopyBridgeIntoOpenTabs() {
  if (!chrome?.tabs?.query || !chrome?.scripting?.executeScript) return 0;
  try {
    const tabs = await chrome.tabs.query({
      url: ["https://weibo.com/*", "https://*.weibo.com/*", "https://m.weibo.cn/*"],
    });
    let injected = 0;
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      if (!tab?.id || tab.discarded || tab.status === "unloaded") continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content_scripts/weibo_copy_bridge.js"],
        });
        injected += 1;
      } catch (_) {}
    }
    return injected;
  } catch (_) {
    return 0;
  }
}

if (chrome.storage?.session?.get) {
  chrome.storage.session.get(["__refererRulesReady_v2", "__weiboCopyBridgeInjected"]).then((res) => {
    if (!res?.__refererRulesReady_v2) {
      initRefererRules();
      chrome.storage.session.set({ __refererRulesReady_v2: true }).catch(() => {});
    }
    if (!res?.__weiboCopyBridgeInjected) {
      injectWeiboCopyBridgeIntoOpenTabs().catch(() => {});
      chrome.storage.session.set({ __weiboCopyBridgeInjected: true }).catch(() => {});
    }
  }).catch(() => {
    initRefererRules();
    injectWeiboCopyBridgeIntoOpenTabs().catch(() => {});
  });
} else {
  initRefererRules();
}
if (chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    initRefererRules();
    chrome.storage?.local?.remove?.([WEIBO_COPY_BRIDGE_KEY]).catch?.(() => {});
    injectWeiboCopyBridgeIntoOpenTabs().catch(() => {});
  });
}
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    initRefererRules();
    injectWeiboCopyBridgeIntoOpenTabs().catch(() => {});
  });
}

function syncState() {
  if (!stateHydrated) {
    stateSyncPending = true;
    return;
  }
  chrome.storage.local.set({ pipelineState: state }).catch((error) => console.error("保存流水线状态失败:", error));
}

function persistErrorLogEntry(entry) {
  errorLogsCache = pruneErrorLogs([...errorLogsCache, entry]);
  errorLogMutationQueue = errorLogMutationQueue.then(async () => {
    await stateReady.catch(() => {});
    const stored = await chrome.storage.local.get(["errorLogs"]).catch(() => ({}));
    const existing = Array.isArray(stored?.errorLogs) ? stored.errorLogs : [];
    const seen = new Set(existing.map((e) => `${e?.timestamp || ""}|${e?.detail || ""}`));
    const key = `${entry?.timestamp || ""}|${entry?.detail || ""}`;
    const merged = seen.has(key) ? pruneErrorLogs(existing) : pruneErrorLogs([...existing, entry]);
    errorLogsCache = merged;
    await chrome.storage.local.set({ errorLogs: merged });
  }).catch((error) => console.warn("保存异常日志失败:", error?.message || error));
}

const DESKTOP_NOTIFY_COOLDOWN_MS = 5 * 60 * 1000;
const desktopNotifyCooldownMap = new Map();

function classifyCriticalErrorForDesktopNotify(detail) {
  const text = String(detail || "").trim();
  if (!text) return null;
  if (/登录态失效|登录已失效|请先登录|CAS\s*登录|未登录.*发稿中台/i.test(text)) {
    return { key: "login_expired", title: "微博助手 · 登录态失效" };
  }
  if (/定时.*(?:失败|异常|中断)|调度.*失败|排程.*失败/i.test(text)) {
    return { key: "schedule_error", title: "微博助手 · 定时发布异常" };
  }
  if (/未获取到真实博文链接|未拿到回执|核对失败|未确认提交/i.test(text)) {
    return { key: "receipt_missing", title: "微博助手 · 发博回执异常" };
  }
  if (/写回失败|回写失败|补写失败/i.test(text)) {
    return { key: "writeback_error", title: "微博助手 · 云文档写回异常" };
  }
  if (/发博失败|发布失败|阻断发送|流水线异常|自动散列.*异常/i.test(text)) {
    return { key: "publish_error", title: "微博助手 · 发布异常" };
  }
  return null;
}

function notifyCriticalDesktopAlert(detail, now = Date.now()) {
  try {
    if (typeof chrome === "undefined" || typeof chrome.notifications?.create !== "function") return false;
    const matched = classifyCriticalErrorForDesktopNotify(detail);
    if (!matched) return false;
    for (const [k, ts] of desktopNotifyCooldownMap.entries()) {
      if (now - ts >= DESKTOP_NOTIFY_COOLDOWN_MS) desktopNotifyCooldownMap.delete(k);
    }
    const lastAt = desktopNotifyCooldownMap.get(matched.key) || 0;
    if (now - lastAt < DESKTOP_NOTIFY_COOLDOWN_MS) return false;
    desktopNotifyCooldownMap.set(matched.key, now);
    if (desktopNotifyCooldownMap.size > 100) {
      const oldestKey = desktopNotifyCooldownMap.keys().next().value;
      if (oldestKey) desktopNotifyCooldownMap.delete(oldestKey);
    }
    const cleanMsg = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 140);
    const notifId = `wb_err_${matched.key}_${now}`;
    const iconUrl = typeof chrome.runtime?.getURL === "function" ? chrome.runtime.getURL("icons/icon128.png") : "icons/icon128.png";
    Promise.resolve(
      chrome.notifications.create(notifId, {
        type: "basic",
        iconUrl,
        title: matched.title,
        message: cleanMsg,
        priority: 2,
      })
    ).catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

function appendLog(detail, level = "info") {
  const now = Date.now();
  const time = formatLogTime(now);
  const entry = { time, timestamp: now, detail, level };
  state.logs.push(entry);
  if (state.logs.length > RUN_LOGS_MAX) state.logs.shift();
  syncState();
  if (level === "error") {
    persistErrorLogEntry(entry);
    notifyCriticalDesktopAlert(detail, now);
  }

  chrome.runtime.sendMessage({
    action: "PIPELINE_LOG",
    payload: entry,
  }).catch(() => {});
}

const activeJobsMap = {};

function reportGlobalJobProgress(jobId, info = {}) {
  const id = String(jobId || "").trim();
  if (!id) return;
  const pct = Math.max(0, Math.min(100, Number(info.percentage ?? 0) || 0));
  const isRunning = Boolean(info.isRunning);
  const status = info.status || (isRunning ? "running" : (pct >= 100 ? "done" : "idle"));
  activeJobsMap[id] = {
    id,
    label: String(info.label || id),
    stage: String(info.stage || "准备就绪"),
    percentage: pct,
    isRunning,
    status,
    updatedAt: Date.now(),
  };
  chrome.runtime.sendMessage({
    action: "PIPELINE_PROGRESS",
    payload: {
      stage: state.stage,
      percentage: state.percentage,
      isRunning: state.isRunning,
      activeJobs: Object.values(activeJobsMap),
    },
  }).catch(() => {});
}
globalThis.reportGlobalJobProgress = reportGlobalJobProgress;

function updateProgress(stage, percentage) {
  state.stage = stage;
  state.percentage = percentage;
  syncState();
  const isError = /^中断[:：]|失败/.test(String(stage || ""));
  activeJobsMap.pipeline = {
    id: "pipeline",
    label: "主发博流水线",
    stage: String(stage || "准备就绪"),
    percentage: Math.max(0, Math.min(100, Number(percentage) || 0)),
    isRunning: !!state.isRunning,
    status: state.isRunning ? "running" : (isError ? "error" : (Number(percentage) >= 100 ? "done" : "idle")),
    updatedAt: Date.now(),
  };

  chrome.runtime.sendMessage({
    action: "PIPELINE_PROGRESS",
    payload: {
      stage,
      percentage,
      isRunning: state.isRunning,
      activeJobs: Object.values(activeJobsMap),
    },
  }).catch(() => {});
}

function isProtectedBrowserUrl(url) {
  if (!url) return true;
  const u = String(url).trim().toLowerCase();
  return (
    u.startsWith("chrome:") ||
    u.startsWith("edge:") ||
    u.startsWith("about:") ||
    u.startsWith("chrome-extension:") ||
    u.startsWith("chrome-error:") ||
    u.startsWith("devtools:") ||
    u.startsWith("view-source:")
  );
}

// ─────────────────────────────────────────────────────────────
// 等待标签页真正加载完毕（主动唤醒 discarded 休眠页 + 400ms 轮询双保险）
// ─────────────────────────────────────────────────────────────
function isMissingTabError(error) {
  return /No tab with id/i.test(String(error?.message || error || ""));
}

function isTabGoneError(error) {
  return isMissingTabError(error) || /已关闭或不存在|不存在或已被关闭/i.test(String(error?.message || error || ""));
}

function isTransientDocInjectError(error) {
  if (isTabGoneError(error)) return true;
  const msg = String(error?.message || error || "");
  return /Frame with ID \d+ was removed|No frame with id|The frame was removed|The tab was closed|Frame with ID \d+ is showing error page|Cannot access contents of|目标标签页 .* 尚未就绪|加载超时，尚未进入可注入|页面执行函数返回了空结果|页面脚本执行超时/i.test(msg);
}

function isDocLoginRedirectUrl(url) {
  const u = String(url || "").trim().toLowerCase();
  return (
    u.includes("docs.qq.com/desktop/login") ||
    u.includes("graph.qq.com/") ||
    u.includes("xui.ptlogin2.qq.com/") ||
    u.includes("open.weixin.qq.com/") ||
    u.includes("login.dingtalk.com/")
  );
}

const ephemeralDocTabIds = new Set();
const managedBackgroundDocTabs = new Map();
if (typeof chrome !== "undefined" && chrome?.tabs?.onRemoved && typeof chrome.tabs.onRemoved.addListener === "function") {
  chrome.tabs.onRemoved.addListener((closedTabId) => {
    ephemeralDocTabIds.delete(closedTabId);
    for (const [docKey, trackedId] of managedBackgroundDocTabs.entries()) {
      if (trackedId === closedTabId) {
        managedBackgroundDocTabs.delete(docKey);
      }
    }
  });
}
const replacedTabIdMap = new Map();

function resolveLiveTabId(tabId) {
  let cur = tabId;
  const now = Date.now();
  const seen = new Set();
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const entry = replacedTabIdMap.get(cur);
    if (!entry || now - entry.ts > 120000) break;
    cur = entry.nextId;
  }
  return cur;
}

if (typeof chrome !== "undefined" && chrome.tabs?.onReplaced?.addListener) {
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    const now = Date.now();
    replacedTabIdMap.set(removedTabId, { nextId: addedTabId, ts: now });
    if (ephemeralDocTabIds.has(removedTabId)) {
      ephemeralDocTabIds.delete(removedTabId);
      ephemeralDocTabIds.add(addedTabId);
    }
    for (const [docKey, trackedId] of managedBackgroundDocTabs.entries()) {
      if (trackedId === removedTabId) {
        managedBackgroundDocTabs.set(docKey, addedTabId);
      }
    }
    if (replacedTabIdMap.size > 100) {
      for (const [k, v] of replacedTabIdMap.entries()) {
        if (now - v.ts > 120000) replacedTabIdMap.delete(k);
      }
    }
  });
}

async function waitForTabLoaded(tabId, maxWaitMs = 12000, expectNav = false) {
  const startTime = Date.now();
  let activeTabId = resolveLiveTabId(tabId);

  // 若刚刚发起了 update/reload 导航，先短暂停顿等待浏览器广播 loading 状态，杜绝误读旧页面的 complete 状态！
  if (expectNav) {
    await new Promise((r) => setTimeout(r, 450));
  }

  try {
    const initialTab = await chrome.tabs.get(activeTabId);
    if (initialTab && (initialTab.discarded || initialTab.status === "unloaded")) {
      appendLog(`检测到标签页 [${initialTab.title || initialTab.url || activeTabId}] 处于休眠状态，正在后台唤醒重载...`, "info");
      await chrome.tabs.reload(activeTabId).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    } else if (
      !expectNav &&
      initialTab &&
      initialTab.status === "complete" &&
      !initialTab.discarded &&
      !initialTab.pendingUrl &&
      initialTab.url &&
      !isProtectedBrowserUrl(initialTab.url)
    ) {
      return initialTab;
    }
  } catch (error) {
    if (isMissingTabError(error)) {
      const replacedId = resolveLiveTabId(activeTabId);
      if (replacedId !== activeTabId) {
        activeTabId = replacedId;
      } else {
        throw new Error(`标签页 [${activeTabId}] 已关闭或不存在，无法继续注入`);
      }
    }
  }

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const tab = await chrome.tabs.get(activeTabId);
      if (tab) {
        if (tab.discarded || tab.status === "unloaded") {
          await chrome.tabs.reload(activeTabId).catch(() => {});
        } else if (
          tab.status === "complete" &&
          tab.url &&
          !isProtectedBrowserUrl(tab.url)
        ) {
          // 二次确认：停顿 200ms 再次核对仍为 complete，确保主 Frame 0 没有发生瞬时二次重定向
          await new Promise((r) => setTimeout(r, 200));
          const verifyTab = await chrome.tabs.get(activeTabId).catch(() => null);
          if (verifyTab && verifyTab.status === "complete" && !verifyTab.discarded && !verifyTab.pendingUrl && !isProtectedBrowserUrl(verifyTab.url) && verifyTab.url === tab.url) {
            return verifyTab;
          }
        }
      }
    } catch (error) {
      if (isMissingTabError(error)) {
        const replacedId = resolveLiveTabId(activeTabId);
        if (replacedId !== activeTabId) {
          activeTabId = replacedId;
          continue;
        }
        throw new Error(`标签页 [${activeTabId}] 已关闭或不存在，无法继续注入`);
      }
      break;
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  throw new Error(`标签页 [${activeTabId}] 加载超时，尚未进入可注入的就绪状态`);
}

// ─────────────────────────────────────────────────────────────
// 原生直通执行封装 (支持自动唤醒 discarded 标签页 + 注入前稳态防 Frame 0 移除保护)
// ─────────────────────────────────────────────────────────────
async function executeInTabDirect(tabId, func, args = [], world = "MAIN", reloadUrl = "", allowRetry = true, isCancelled = null, timeoutMs = 120000) {
  async function tryInjectOnce(targetWorld) {
    if (isCancelled && isCancelled()) throw new Error("流水线已手动取消，未注入发布操作");
    let injectionResults = null;
    let timerId = null;
    let cancelTimerId = null;
    try {
      const execPromise = chrome.scripting.executeScript({
        target: { tabId },
        world: targetWorld,
        func: func,
        args: args,
      });
      const monotonicNow = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
      const injectStart = monotonicNow();
      const racers = [execPromise];
      if (timeoutMs > 0) {
        racers.push(
          new Promise((_, reject) => {
            let syncGuard = true;
            timerId = setTimeout(() => {
              if (syncGuard) return;
              reject(new Error(`页面脚本执行超时 (${Math.round(timeoutMs / 1000)}秒)`));
            }, timeoutMs);
            syncGuard = false;
          })
        );
      }
      if ((allowRetry || (timeoutMs > 0 && timeoutMs < 120000)) && typeof isCancelled === "function") {
        racers.push(
          new Promise((_, reject) => {
            cancelTimerId = setInterval(() => {
              if (isCancelled()) {
                reject(new Error("流水线已手动取消，未注入发布操作"));
              }
            }, 300);
          })
        );
      }
      if (racers.length > 1) execPromise.catch(() => {});
      injectionResults = racers.length > 1 ? await Promise.race(racers) : await execPromise;
    } catch (e) {
      throw new Error(`executeScript 注入异常: ${e.message || String(e)}`);
    } finally {
      if (timerId) clearTimeout(timerId);
      if (cancelTimerId) clearInterval(cancelTimerId);
    }

    if (!injectionResults || !injectionResults[0]) {
      throw new Error("注入执行未返回结果");
    }

    const first = injectionResults[0];
    if (first.error) {
      throw new Error(`页面执行报错: ${first.error.message || JSON.stringify(first.error)}`);
    }

    if (first.result === undefined || first.result === null) {
      let diagTab = null;
      try {
        diagTab = await chrome.tabs.get(tabId);
      } catch (_) {}
      const curUrl = String(diagTab?.url || "").toLowerCase();
      const isLoginRedirect =
        curUrl.includes("cas.erp.sina.com.cn") ||
        curUrl.includes("passport.weibo.com") ||
        curUrl.includes("login.sina.com.cn") ||
        curUrl.includes("login.php");
      if (isLoginRedirect) {
        throw new Error(
          `发稿中台已自动跳转至登录页（登录态可能已过期或触发SSO重定向）[${diagTab.url}]，执行已中断`
        );
      }
      const diagMsg = diagTab
        ? `[当前URL: ${diagTab.url || "空"}, 标题: ${diagTab.title || "无"}, 状态: ${diagTab.status}, 休眠: ${diagTab.discarded}]`
        : `[tabId: ${tabId}]`;
      throw new Error(`页面执行函数返回了空结果 (undefined/null)，发稿中台页面可能处于刷新跳转或未挂载态 ${diagMsg}`);
    }

    return first.result;
  }

  // 1. 注入前检查标签页是否休眠、空白或正处于 loading/pendingUrl 导航切换态（绝对避免撞在 Frame 0 销毁瞬间注入！）
  let tab = null;
  for (let readyPass = 0; readyPass < 3; readyPass++) {
    if (isCancelled && isCancelled()) throw new Error("流水线已手动取消，未注入发布操作");
    tabId = resolveLiveTabId(tabId);
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (error) {
      if (isMissingTabError(error)) {
        const replacedId = resolveLiveTabId(tabId);
        if (replacedId !== tabId) {
          tabId = replacedId;
          tab = await chrome.tabs.get(tabId).catch((retryErr) => {
            if (isMissingTabError(retryErr)) throw new Error(`标签页 [${tabId}] 已关闭或不存在，无法继续注入`);
            throw retryErr;
          });
        } else {
          throw new Error(`标签页 [${tabId}] 已关闭或不存在，无法继续注入`);
        }
      } else {
        throw error;
      }
    }
    if (!tab) {
      throw new Error(`目标标签页 [${tabId}] 不存在或已被关闭`);
    }
    if (tab.status === "complete" && !tab.discarded && !tab.pendingUrl && tab.url && !isProtectedBrowserUrl(tab.url)) {
      break;
    }
    if (readyPass === 2) {
      throw new Error(
        `目标标签页 [${tabId}] 尚未就绪，已阻断注入 (status=${tab.status || "空"}, discarded=${Boolean(tab.discarded)}, pending=${tab.pendingUrl ? "1" : "0"}, url=${String(tab.url || "").slice(0, 80)})`
      );
    }
    if (tab.discarded || tab.status === "unloaded" || !tab.url || isProtectedBrowserUrl(tab.url)) {
      appendLog(`正在唤醒并加载目标页面...`, "info");
      if (reloadUrl && reloadUrl.startsWith("http")) {
        await chrome.tabs.update(tabId, { url: reloadUrl }).catch(() => {});
        tab = await waitForTabLoaded(tabId, 15000, true);
      } else {
        await chrome.tabs.reload(tabId).catch(() => {});
        tab = await waitForTabLoaded(tabId, 15000, true);
      }
      if (tab?.id) tabId = tab.id;
      await new Promise((r) => setTimeout(r, 800));
    } else {
      tab = await waitForTabLoaded(tabId, 15000, false);
      if (tab?.id) tabId = tab.id;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  try {
    return await tryInjectOnce(world);
  } catch (firstErr) {
    // 注入报错不能证明页面函数未产生副作用，非幂等操作绝不重放。
    if (!allowRetry) throw firstErr;
    const errMsg = String(firstErr?.message || firstErr || "");

    // 3. 若报 Cannot access contents of the page，说明该 Tab 处于假死/错误页/未就绪状态，执行静默刷新自愈 (绝不强行抢占用户前台焦点)
    if (errMsg.includes("Cannot access") || errMsg.includes("permission") || errMsg.includes("Frame")) {
      appendLog(`检测到目标标签页未就绪，正在静默刷新重试...`, "warn");
      const targetUrl = reloadUrl || tab.url;
      if (targetUrl && targetUrl.startsWith("http")) {
        await chrome.tabs.update(tabId, { url: targetUrl }).catch(() => {});
      } else {
        await chrome.tabs.reload(tabId).catch(() => {});
      }
      await waitForTabLoaded(tabId, 12000, true);
      await new Promise((r) => setTimeout(r, 1500));

      try {
        return await tryInjectOnce(world);
      } catch (retryErr) {
        const diagTab = await chrome.tabs.get(tabId).catch(() => null);
        const diagInfo = diagTab
          ? `[当前URL: ${diagTab.url || "空"}, 标题: ${diagTab.title || "无"}, 状态: ${diagTab.status}, 休眠: ${diagTab.discarded}]`
          : `[tabId: ${tabId}]`;
        throw new Error(
          `无法访问目标网页内容 ${diagInfo}。请检查浏览器中该标签页是否显示“无法访问此网站”（代理拦截了内网域名）或跳转到了登录页。原始信息: ${retryErr.message}`
        );
      }
    }

    throw firstErr;
  }
}

// ─────────────────────────────────────────────────────────────
// 直通函数 1：云文档待发内容提取 (直接注入到腾讯文档/钉钉页面运行)
// ─────────────────────────────────────────────────────────────
function directExtractDocTasks(targetSheetId, linkColLetter, filterAccount, strictRead = false, forceLinkCol = false, filterTeam = "") {
  try {
    const app = window.SpreadsheetApp;
    const wb = app && app.workbook;
    const tools = app && app.e2eTools;
    const list = (wb && wb.worksheetManager && wb.worksheetManager.sheetList) || [];

    if (wb && tools && list.length) {
      let target = null;
      if (targetSheetId) {
        target = list.find((s) => s.getSheetId && s.getSheetId() === targetSheetId);
        if (!target) return { ok: false, error: `未找到指定子表 [${targetSheetId}]，已阻断扫描` };
      }
      if (!target) {
        target = list.find((s) => s.getIsInitialized && s.getIsInitialized()) || list[0];
      }

      if (target) {
        const sid = target.getSheetId();
        const rowCount = target.getRowCount();
        const colCount = target.getColCount();

        let headerRow = 1;
        let accountCol = -1;
        let contentCol = -1;
        let linkCol = -1;
        let bestHeaderLinkScore = -10000;
        let timeCol = -1;
        let materialCol = -1;
        let teamCol = -1;

        const _BRIEF_EXCLUDE = [
          "brief", "bf", "方向", "要求", "说明", "分类", "标签",
          "类型", "分组", "大纲", "指南", "提示", "建议", "备注"
        ];

        const normHeader = (t) => String(t || "").replace(/[\s　()（）:：/\\_-]+/g, "").trim().toLowerCase();

        // 账号列打分器 (100% 对齐原系统 tencent_sheet_browser.py:1396-1416)
        const scoreAccountHeader = (raw) => {
          const norm = normHeader(raw);
          if (!norm) return -10000;
          if (["账号类型", "账号类别", "账号属性", "类型", "类别"].includes(norm)) return -10000;
          if (["账号", "账号名", "账号名称", "账号显示", "发布账号", "媒体账号", "账户名", "账户名称"].includes(norm)) return 100;
          if (["名称", "作者", "用户", "博主"].includes(norm)) return 30;
          if (["账号名称", "账号名", "发布账号", "媒体账号", "账户名"].some((k) => norm.startsWith(k) || norm.endsWith(k))) return 60;
          if (norm.includes("账号") || norm.includes("账户")) return 40;
          return -10000;
        };

        // 智能多阶段表头探测评分体系 (支持多表头行与复杂说明列防误判)
        let bestHeaderScore = -1;

        for (let r = 0; r < Math.min(20, rowCount); r++) {
          const rowHeaders = {};
          for (let c = 0; c < Math.min(40, colCount); c++) {
            const cell = target.getCellDataAtPosition(r, c);
            if (!cell) continue;
            let val = "";
            try {
              val = (tools.getCellEditValue(wb, r, c, sid, cell) || "").toString().trim();
            } catch (_) {}
            if (val) rowHeaders[c] = val;
          }

          // 阶段 1：精确全字匹配正文文案列（最高优先级，绝不误判文案BF等需求列）
          let cCol = Object.keys(rowHeaders).find((c) => {
            const n = normHeader(rowHeaders[c]);
            return ["文案", "正文", "微博正文", "微博文案", "文本文案", "博文文案", "博文正文", "博文内容", "发布内容"].includes(n);
          });

          // 阶段 2：模糊包含"文案"或"正文"，但严格排除 brief / bf / 方向 / 要求等辅助词
          if (cCol === undefined) {
            cCol = Object.keys(rowHeaders).find((c) => {
              const n = normHeader(rowHeaders[c]);
              return (n.includes("文案") || n.includes("正文")) && !_BRIEF_EXCLUDE.some((b) => n.includes(b));
            });
          }

          // 阶段 3：模糊包含"内容"或"文本"，排除辅助词
          if (cCol === undefined) {
            cCol = Object.keys(rowHeaders).find((c) => {
              const n = normHeader(rowHeaders[c]);
              return (n.includes("内容") || n.includes("文本")) && !_BRIEF_EXCLUDE.some((b) => n.includes(b));
            });
          }

          // 评估账号列最高得分 (排除"账号类型"一票否决词)
          let bestAcctCol = -1;
          let maxAcctScore = -10000;
          for (const c of Object.keys(rowHeaders)) {
            if (cCol !== undefined && parseInt(c, 10) === parseInt(cCol, 10)) continue;
            const score = scoreAccountHeader(rowHeaders[c]);
            if (score > maxAcctScore) {
              maxAcctScore = score;
              bestAcctCol = parseInt(c, 10);
            }
          }

          // 评估链接/回写列。素材链接、参考链接、原文/视频链接不能压过真正的回写列。
          const scoreLinkHeader = (raw) => {
            const n = normHeader(raw);
            if (!n) return -10000;
            if (["素材", "配图", "物料", "图片", "参考", "账号链接", "账号主页"].some((word) => n.includes(word))) return -10000;
            if (["微博链接", "博文链接", "回写", "回执", "反馈链接", "发布链接", "上线链接", "已发链接"].some((word) => n.includes(word))) return 100;
            if (["原文链接", "跳转链接", "视频链接", "来源链接", "原链接", "首评链接", "评论链接", "分享链接"].some((word) => n.includes(word))) return 20;
            if (["link", "链接", "网址", "url", "反馈", "微博地址", "博文地址", "发布地址"].includes(n)) return 90;
            if (["链接", "网址", "url", "反馈", "微博地址", "博文地址", "发布地址"].some((word) => n.endsWith(word))) return 70;
            if (n.includes("链接") || n.includes("url") || n.includes("反馈")) return 40;
            return -10000;
          };
          let lCol;
          let bestLinkScore = -10000;
          for (const c of Object.keys(rowHeaders)) {
            const score = scoreLinkHeader(rowHeaders[c]);
            if (score > bestLinkScore) {
              bestLinkScore = score;
              lCol = c;
            }
          }
          if (bestLinkScore <= 0) lCol = undefined;

          // 评估物料/素材列
          let mCol = Object.keys(rowHeaders).find((c) => {
            const n = normHeader(rowHeaders[c]);
            return ["素材", "物料", "图片", "配图", "media", "image"].some((k) => n.includes(k));
          });

          // 评估时间列
          let tCol = Object.keys(rowHeaders).find((c) => {
            const n = normHeader(rowHeaders[c]);
            return ["时间", "发布时间", "排期", "日期", "时刻"].some((k) => n.includes(k));
          });

          // 评估分组/团队列（用于大表按团队筛选，如「分组」「团队」「部门」「负责团队」「所属团队」「组别」）
          const reservedForTeam = new Set(
            [cCol, bestAcctCol >= 0 ? String(bestAcctCol) : undefined, lCol, mCol, tCol].filter((x) => x !== undefined)
          );
          let tmCol = Object.keys(rowHeaders).find((c) => {
            if (reservedForTeam.has(c)) return false;
            const n = normHeader(rowHeaders[c]);
            return ["分组", "团队", "所属团队", "负责团队", "执行团队", "部门", "组别", "team", "group"].some((k) => n === k || n.endsWith(k));
          });

          let rowScore = 0;
          if (cCol !== undefined) rowScore += 50;
          if (maxAcctScore > 0) rowScore += 40;
          if (lCol !== undefined) rowScore += 20;
          if (mCol !== undefined) rowScore += 15;
          if (tCol !== undefined) rowScore += 10;

          if (rowScore > bestHeaderScore) {
            bestHeaderScore = rowScore;
            headerRow = r + 1;
            contentCol = cCol !== undefined ? parseInt(cCol, 10) : -1;
            accountCol = bestAcctCol !== -1 && maxAcctScore > 0 ? bestAcctCol : -1;
            linkCol = lCol !== undefined ? parseInt(lCol, 10) : -1;
            bestHeaderLinkScore = bestLinkScore;
            materialCol = mCol !== undefined ? parseInt(mCol, 10) : -1;
            timeCol = tCol !== undefined ? parseInt(tCol, 10) : -1;
            teamCol = tmCol !== undefined ? parseInt(tmCol, 10) : -1;
          }
        }

        const headerLinkCol = linkCol;
        const explicitColIdx = (() => {
          const letter = String(linkColLetter || "").trim().toUpperCase();
          if (!/^[A-Z]+$/.test(letter)) return -1;
          return Array.from(letter).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        })();

        const inferExistingLinkCol = () => {
          const takenCols = new Set([contentCol, accountCol, materialCol, timeCol].filter((c) => c >= 0));
          let inferredCol = -1;
          let bestUrlScore = 0;
          let bestWeiboHits = 0;
          const sampleEndRow = Math.min(rowCount, headerRow + 150);
          for (let c = 0; c < Math.min(40, colCount); c++) {
            if (takenCols.has(c)) continue;
            let headerRaw = "";
            try {
              const hCell = target.getCellDataAtPosition(headerRow - 1, c);
              headerRaw = normHeader(hCell ? tools.getCellEditValue(wb, headerRow - 1, c, sid, hCell) : "");
            } catch (_) {}
            if (["素材", "配图", "物料", "图片", "参考", "账号链接", "账号主页"].some((w) => headerRaw.includes(w))) continue;
            let weiboHits = 0;
            let httpHits = 0;
            for (let r = headerRow; r < sampleEndRow; r++) {
              const cell = target.getCellDataAtPosition(r, c);
              if (!cell) continue;
              let val = "";
              try {
                val = String(tools.getCellEditValue(wb, r, c, sid, cell) || "").trim().toLowerCase();
              } catch (_) {}
              if (!val && cell.getCellHyperlinksInfo) {
                try {
                  const href = cell.getCellHyperlinksInfo()?.hyperlinksInfo?.[0]?.hyperlink?.url || "";
                  val = String(href).trim().toLowerCase();
                } catch (_) {}
              }
              if (!val) continue;
              if (val.includes("weibo.com/") || val.includes("weibo.cn/") || val.includes("m.weibo.cn/")) weiboHits++;
              else if (val.startsWith("http://") || val.startsWith("https://")) httpHits++;
            }
            const score = weiboHits * 10 + (httpHits >= 2 ? httpHits : 0);
            if (score > bestUrlScore) {
              bestUrlScore = score;
              inferredCol = c;
              bestWeiboHits = weiboHits;
            }
          }
          return { inferredCol, bestUrlScore, bestWeiboHits };
        };

        const inferredLinkInfo = inferExistingLinkCol();
        let linkColSource = "";
        linkCol = -1;

        // 优先级：1. 明确回写表头列（含“链接/回写”等字样） -> 2. 实际扫描到的微博链接推断列 -> 3. 其他 HTTP 链接推断列 -> 4. 手动指定列兜底 -> 5. 弱表头/默认 H 列
        if (headerLinkCol >= 0 && bestHeaderLinkScore >= 40) {
          linkCol = headerLinkCol;
          let matchedHeader = "";
          try {
            const hCell = target.getCellDataAtPosition(headerRow - 1, linkCol);
            matchedHeader = String(hCell ? tools.getCellEditValue(wb, headerRow - 1, linkCol, sid, hCell) : "").trim();
          } catch (_) {}
          linkColSource = matchedHeader ? `表头: ${matchedHeader}` : "表头匹配";
        } else if (inferredLinkInfo.inferredCol !== -1 && inferredLinkInfo.bestWeiboHits >= 1) {
          linkCol = inferredLinkInfo.inferredCol;
          linkColSource = "已有链接推断";
        } else if (inferredLinkInfo.inferredCol !== -1) {
          linkCol = inferredLinkInfo.inferredCol;
          linkColSource = "已有链接推断";
        } else if (forceLinkCol && explicitColIdx >= 0 && explicitColIdx !== contentCol && explicitColIdx !== accountCol) {
          linkCol = explicitColIdx;
          linkColSource = "手动指定列";
        } else if (headerLinkCol >= 0) {
          linkCol = headerLinkCol;
          let matchedHeader = "";
          try {
            const hCell = target.getCellDataAtPosition(headerRow - 1, linkCol);
            matchedHeader = String(hCell ? tools.getCellEditValue(wb, headerRow - 1, linkCol, sid, hCell) : "").trim();
          } catch (_) {}
          linkColSource = matchedHeader ? `表头: ${matchedHeader}` : "表头匹配";
        } else {
          const letter = String(linkColLetter || "H").trim().toUpperCase();
          if (!/^[A-Z]+$/.test(letter)) return { ok: false, error: "回写列必须为有效列字母" };
          linkCol = Array.from(letter).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
          linkColSource = "空白表头兜底";
        }
        if (contentCol === -1) {
          return { ok: false, error: "未识别到正文/文案列，已阻断扫描，避免把其他列当成博文发布" };
        }
        // 账号列缺失时不要落到正文列上，否则整段文案会被当成账号名。
        if (accountCol === -1 && contentCol !== 1) accountCol = 1;

        const colLetter = (c) => {
          let letters = "";
          for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) {
            letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
          }
          return letters;
        };
        const tasks = [];
        let carriedAccount = "";
        let carriedTime = "";
        let carriedTeam = "";
        let skippedByLink = 0;
        let skippedByEmptyContent = 0;
        let skippedByTeam = 0;
        const teamFilterTokens = String(filterTeam || "")
          .split(/[,，、/|\s]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);

        // 收集页面已加载的 drive.docs.qq.com 带签名图片资源（用于把单元格 drive://<obj_key>/... 转成可下载的 https 图片）
        const driveSignedUrlMap = new Map();
        try {
          const perfEntries = (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function")
            ? (performance.getEntriesByType("resource") || [])
            : [];
          const domImgs = (typeof document !== "undefined" && typeof document.querySelectorAll === "function")
            ? Array.from(document.querySelectorAll('img[src*="drive.docs.qq.com"]')).map((el) => ({ name: el.src }))
            : [];
          for (const entry of [...perfEntries, ...domImgs]) {
            const u = String(entry?.name || "").trim();
            const dm = u.match(/^https?:\/\/drive\.docs\.qq\.com\/([a-f0-9]{16,})(?:\?|$)/i);
            if (!dm) continue;
            const objKey = dm[1].toLowerCase();
            const existing = driveSignedUrlMap.get(objKey) || "";
            // 优先保留非 thumbnail 原图链接
            if (!existing || (existing.includes("thumbnail/") && !u.includes("thumbnail/"))) {
              driveSignedUrlMap.set(objKey, u);
            }
          }
        } catch (_) {}

        const normalizeDocImageUrl = (raw, allowRelative = false) => {
          const u = String(raw || "").trim().replace(/["'<>)\];,]+$/, "");
          if (!u) return "";
          if (/^tdimg:\/\//i.test(u)) return u;
          if (/^https?:\/\//i.test(u)) return u;
          if (u.startsWith("//")) return "https:" + u;
          if (/^(?:docimg\d*\.docs\.qq\.com\/|img\.)/i.test(u)) return "https://" + u;
          const drv = u.match(/^drive:\/\/([a-f0-9]{16,})(?:\/([^?\s"'<>\\]+))?/i);
          if (drv) {
            const objKey = drv[1].toLowerCase();
            const fileName = drv[2] || "";
            if (fileName && !/\.(?:png|jpe?g|webp|gif|bmp)$/i.test(fileName)) return "";
            return driveSignedUrlMap.get(objKey) || `https://drive.docs.qq.com/${drv[1]}`;
          }
          if (allowRelative) {
            if (u.startsWith("/")) {
              if (!/(?:^\/image\/|\.(?:png|jpe?g|webp|gif|bmp)(?:\?|$))/i.test(u)) return "";
              const origin = (typeof window !== "undefined" && window.location && /^https?:/i.test(window.location.origin || ""))
                ? window.location.origin
                : "https://docs.qq.com";
              return origin + u;
            }
            if (/^img\//i.test(u)) return `tdimg://${u}`;
          }
          return "";
        };

        // 提取单元格中的图片/物料 URL 辅助函数 (全面覆盖 docimg、=IMAGE公式、drive://附件、多层属性与附件)
        const extractImagesFromCell = (cData, cVal, allowRelative = false) => {
          const found = [];
          if (!cData && !cVal) return found;

          const grabUrlsFromText = (raw, allowRelForField = false) => {
            if (!raw || typeof raw !== "string") return;
            // 1. 规范的 http/https 图片直链
            const urls = raw.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
            for (let u of urls) {
              const clean = u.replace(/["'<>)\];,]+$/, "");
              if (
                clean.includes("docimg") ||
                clean.includes("docs.qq.com/image") ||
                clean.includes("drive.docs.qq.com/") ||
                clean.includes("qpic.cn") ||
                clean.includes("myqcloud.com") ||
                clean.includes("sinaimg.cn") ||
                clean.includes("alidocs.dingtalk.com") ||
                /\.(?:png|jpe?g|webp|gif|bmp)(?:\?[^\s"'<>\\]*)?$/i.test(clean)
              ) {
                if (!found.includes(clean)) found.push(clean);
              }
            }
            // 2. 匹配无协议头的 docimg 链接 (如 docimg5.docs.qq.com/image/...)
            const docimgMatches = raw.match(/(?:https?:\/\/)?(docimg\d*\.docs\.qq\.com\/image\/[^\s"'<>\\]+)/g) || [];
            for (let dm of docimgMatches) {
              let full = dm.replace(/["'<>)\];,]+$/, "");
              if (!full.startsWith("http")) full = "https://" + full;
              if (!found.includes(full)) found.push(full);
            }
            // 3. 匹配腾讯文档单元格附件 drive://<obj_key>/<filename>
            const driveMatches = raw.match(/drive:\/\/([a-f0-9]{16,})\/[^\s"'<>\\]+/gi) || [];
            for (const drv of driveMatches) {
              const resolved = normalizeDocImageUrl(drv, false);
              if (resolved && !found.includes(resolved)) found.push(resolved);
            }
            // 4. 仅针对扩展图片对象/专用字段，兼容相对路径 /... 与 img/... 资源键
            if (allowRelForField) {
              const normRel = normalizeDocImageUrl(raw, true);
              if (normRel && !found.includes(normRel)) found.push(normRel);
            }
          };

          // A. 文本与公式值扫描 (包含 =IMAGE("...") 等函数)
          grabUrlsFromText(cVal, false);

          // B. 单元格对象内部属性防循环安全扫描 (避免 cData 存在循环引用导致 JSON.stringify 报错漏图)
          if (cData && typeof cData === "object") {
            const seenObjs = new WeakSet();
            const scanObj = (obj, depth, allowRel) => {
              if (!obj || depth > 5) return;
              if (typeof obj === "string") {
                grabUrlsFromText(obj, allowRel);
                return;
              }
              if (typeof obj !== "object") return;
              if (seenObjs.has(obj)) return;
              seenObjs.add(obj);
              if (Array.isArray(obj)) {
                for (let idx = 0; idx < Math.min(obj.length, 30); idx++) {
                  scanObj(obj[idx], depth + 1, allowRel);
                }
                return;
              }
              for (const k of Object.keys(obj)) {
                if (/^(?:sheet|workbook|parent|_sheet|_workbook|_parent|context|app)$/i.test(k)) continue;
                try {
                  const childRel = allowRel || /^(?:url|src|imageUrl|imgUrl|uri|link|embed|embeddedLink|image|cellImage)$/i.test(k);
                  scanObj(obj[k], depth + 1, childRel);
                } catch (_) {}
              }
            };
            try {
              const candidates = [
                cData.v, cData.val, cData.text, cData.formula, cData.f,
                cData.userEnterValue, cData.displayValue, cData.image, cData.images, cData.cellImage,
                typeof cData.getCellImages === "function" ? cData.getCellImages() : null,
                typeof cData.getCellImagesInfo === "function" ? cData.getCellImagesInfo() : null,
                typeof cData.getCellImage === "function" ? cData.getCellImage() : null,
                typeof cData.getImages === "function" ? cData.getImages() : null,
                typeof cData.getImage === "function" ? cData.getImage() : null,
                typeof cData.getSourceValue === "function" ? cData.getSourceValue() : null,
                typeof cData.getFormulaExtValue === "function" ? cData.getFormulaExtValue() : null,
                typeof cData.getFormattedValue === "function" ? cData.getFormattedValue() : null,
              ];
              for (const cd of candidates) {
                scanObj(cd, 0, allowRelative);
              }
              scanObj(cData, 0, allowRelative);
            } catch (_) {}

            // C. 单元格超链接属性
            if (cData.getCellHyperlinksInfo) {
              try {
                const hl = cData.getCellHyperlinksInfo();
                if (hl && Array.isArray(hl.hyperlinksInfo)) {
                  for (const item of hl.hyperlinksInfo) {
                    const u = item.hyperlink?.url;
                    if (u) grabUrlsFromText(u, false);
                  }
                }
              } catch (_) {}
            }
          }

          return found;
        };

        // 探测工作表浮动图片层 (支持 Tencent SpreadsheetApp.workbook.drawingManager.egAnchorDmlXdr 及传统 OverGridImage / FloatImage)
        const floatingImagesByRow = new Map();
        const addFloatingRowUrl = (rowIdx, rawUrl) => {
          if (!Number.isInteger(rowIdx) || rowIdx < 0) return;
          const fullUrl = normalizeDocImageUrl(rawUrl, true);
          if (!fullUrl) return;
          const arr = floatingImagesByRow.get(rowIdx) || [];
          if (!arr.includes(fullUrl)) arr.push(fullUrl);
          floatingImagesByRow.set(rowIdx, arr);
        };
        const collectSheetImageEntries = (source, out, filterSheetId = "") => {
          if (!source) return;
          if (Array.isArray(source)) {
            for (const item of source) {
              if (item && (!filterSheetId || !item.sheetId || item.sheetId === filterSheetId)) out.push(item);
            }
          } else if (source instanceof Map) {
            for (const item of source.values()) {
              if (item && (!filterSheetId || !item.sheetId || item.sheetId === filterSheetId)) out.push(item);
            }
          } else if (typeof source === "object") {
            const nested = source.pictures || source.items || source.list || source.drawings || source.images || source.drawingMap;
            if (nested && nested !== source) {
              collectSheetImageEntries(nested, out, filterSheetId);
            } else {
              for (const val of Object.values(source)) {
                if (val && typeof val === "object" && (!filterSheetId || !val.sheetId || val.sheetId === filterSheetId)) {
                  out.push(val);
                }
              }
            }
          }
        };
        const extractFirstUrlFromObj = (obj, depth = 0, seen = new WeakSet()) => {
          if (!obj || depth > 9) return "";
          if (typeof obj === "string") {
            const direct = normalizeDocImageUrl(obj, false);
            if (direct) return direct;
            const m = obj.match(/https?:\/\/[^\s"'<>\\]+/i) || obj.match(/(?:https?:\/\/)?(docimg\d*\.docs\.qq\.com\/image\/[^\s"'<>\\]+)/i);
            if (m) {
              return normalizeDocImageUrl(m[0], false);
            }
            return "";
          }
          if (typeof obj !== "object" || seen.has(obj)) return "";
          seen.add(obj);
          if (Array.isArray(obj)) {
            for (const v of obj) {
              const hit = extractFirstUrlFromObj(v, depth + 1, seen);
              if (hit) return hit;
            }
            return "";
          }
          for (const [k, v] of Object.entries(obj)) {
            if (/^(?:sheet|workbook|parent|_sheet|_workbook|_parent|context|app)$/i.test(k)) continue;
            if (typeof v === "string" && /^(?:link|embed|embeddedLink|url|src|imageUrl|imgUrl|uri)$/i.test(k)) {
              const relHit = normalizeDocImageUrl(v, true);
              if (relHit) return relHit;
            }
            const hit = extractFirstUrlFromObj(v, depth + 1, seen);
            if (hit) return hit;
          }
          return "";
        };
        const collectDmlNodeUrls = (node, outUrls, depth = 0, seenNodes = new WeakSet()) => {
          if (!node || typeof node !== "object" || depth > 8 || seenNodes.has(node)) return;
          seenNodes.add(node);
          if (Array.isArray(node)) {
            for (const item of node) collectDmlNodeUrls(item, outUrls, depth + 1, seenNodes);
            return;
          }
          const blip = node.blipFill?.blip || node.spPr?.blipFill?.blip;
          if (blip && typeof blip === "object") {
            for (const cand of [blip.link, blip.embed]) {
              const norm = normalizeDocImageUrl(cand, true);
              if (norm && !outUrls.includes(norm)) outUrls.push(norm);
            }
          }
          const imgFillSrc = node.shapeProperties?.fill?.imageFill?.src || node.spPr?.imageFill?.src;
          if (imgFillSrc) {
            const norm = normalizeDocImageUrl(imgFillSrc, true);
            if (norm && !outUrls.includes(norm)) outUrls.push(norm);
          }
          for (const childKey of ["pic", "sp", "grpSp", "children"]) {
            if (node[childKey]) collectDmlNodeUrls(node[childKey], outUrls, depth + 1, seenNodes);
          }
        };
        try {
          const sheetImgs = [
            ...(typeof target.getImages === "function" ? (target.getImages() || []) : []),
            ...(typeof target.getFloatImages === "function" ? (target.getFloatImages() || []) : []),
            ...(typeof target.getOverGridImages === "function" ? (target.getOverGridImages() || []) : []),
          ];
          collectSheetImageEntries(target.picture, sheetImgs, sid);
          if (wb?.drawingManager) {
            let fetchedFromManager = false;
            if (typeof wb.drawingManager.getDrawingsBySheetId === "function") {
              collectSheetImageEntries(wb.drawingManager.getDrawingsBySheetId(sid), sheetImgs, sid);
              fetchedFromManager = true;
            }
            if (typeof wb.drawingManager.getDrawings === "function") {
              collectSheetImageEntries(wb.drawingManager.getDrawings(sid), sheetImgs, sid);
              fetchedFromManager = true;
            }
            if (typeof wb.drawingManager.getSheetDrawings === "function") {
              collectSheetImageEntries(wb.drawingManager.getSheetDrawings(sid), sheetImgs, sid);
              fetchedFromManager = true;
            }
            if (wb.drawingManager.drawings) {
              collectSheetImageEntries(wb.drawingManager.drawings, sheetImgs, sid);
              fetchedFromManager = true;
            }
            if (!fetchedFromManager && wb.drawingManager.drawingMap) {
              collectSheetImageEntries(wb.drawingManager.drawingMap, sheetImgs, sid);
            }
          }
          for (const imgObj of sheetImgs) {
            if (!imgObj || typeof imgObj !== "object") continue;
            if (imgObj.sheetId && imgObj.sheetId !== sid) continue;
            if (imgObj.drawingType === 3 || imgObj.drawingType === 7) continue; // 跳过图表/切片器

            const dmlAnchors = Array.isArray(imgObj.drawing?.egAnchorDmlXdr)
              ? imgObj.drawing.egAnchorDmlXdr
              : (Array.isArray(imgObj.drawing?.egAnchorDmlCdr) ? imgObj.drawing.egAnchorDmlCdr : null);
            if (dmlAnchors && dmlAnchors.length > 0) {
              let handledDml = false;
              for (const dmlItem of dmlAnchors) {
                const anchorObj = dmlItem?.oneCellAnchor || dmlItem?.twoCellAnchor || dmlItem?.absoluteAnchor;
                if (!anchorObj) continue;
                const fromMarker = anchorObj.from || dmlItem.from;
                const dmlRow = typeof fromMarker?.getRow === "function"
                  ? fromMarker.getRow()
                  : (Number.isInteger(fromMarker?.row) ? fromMarker.row : (Number.isInteger(fromMarker?.rowIndex) ? fromMarker.rowIndex : (Number.isInteger(fromMarker?.r) ? fromMarker.r : -1)));
                if (dmlRow < 0) continue;
                const dmlUrls = [];
                collectDmlNodeUrls(anchorObj, dmlUrls);
                if (dmlUrls.length > 0) {
                  for (const du of dmlUrls) addFloatingRowUrl(dmlRow, du);
                  handledDml = true;
                }
              }
              if (handledDml) continue;
            }

            const rawUrl = String(
              (typeof imgObj.getUrl === "function" ? imgObj.getUrl() : "") ||
              (typeof imgObj.getSrc === "function" ? imgObj.getSrc() : "") ||
              imgObj.url || imgObj.src || imgObj.imageUrl || imgObj.imgUrl || imgObj.uri ||
              imgObj.picture?.url || imgObj.picture?.embeddedLink ||
              extractFirstUrlFromObj(imgObj) || ""
            ).trim();
            if (!rawUrl) continue;
            const anchor = (typeof imgObj.getAnchorCell === "function" ? imgObj.getAnchorCell() : null) ||
              (typeof imgObj.getRange === "function" ? imgObj.getRange() : null) ||
              imgObj.anchor || imgObj.from || imgObj.position || imgObj.range || imgObj;
            const anchorMarker = anchor?.from || anchor;
            const aRow = typeof anchorMarker?.getRow === "function"
              ? anchorMarker.getRow()
              : (Number.isInteger(anchorMarker?.row) ? anchorMarker.row : (Number.isInteger(anchorMarker?.rowIndex) ? anchorMarker.rowIndex : (Number.isInteger(anchorMarker?.startRow) ? anchorMarker.startRow : (Number.isInteger(anchorMarker?.r) ? anchorMarker.r : -1))));
            addFloatingRowUrl(aRow, rawUrl);
          }
        } catch (_) {}

        for (let r = headerRow; r < rowCount; r++) {
          let acctVal = "";
          if (accountCol !== -1) {
            const acctCell = target.getCellDataAtPosition(r, accountCol);
            try {
              acctVal = (tools.getCellEditValue(wb, r, accountCol, sid, acctCell) || "").toString().trim();
            } catch (error) { if (strictRead) throw error; }
          }
          if (acctVal) carriedAccount = acctVal;
          else acctVal = carriedAccount;

          let teamVal = "";
          if (teamCol !== -1) {
            const teamCell = target.getCellDataAtPosition(r, teamCol);
            try {
              teamVal = (tools.getCellEditValue(wb, r, teamCol, sid, teamCell) || "").toString().trim();
            } catch (_) {}
            if (teamVal) carriedTeam = teamVal;
            else teamVal = carriedTeam;
          }

          const formatTimeSerial = (value, forceZero = false, fromFormula = false) => {
            if (!Number.isFinite(value)) return "";
            if (value === 0 && !forceZero) return "";
            const pad = (x) => String(x).padStart(2, "0");
            if (!fromFormula && value >= 1 && value < 20000 && Number.isInteger(value)) {
              return "";
            }
            if (value >= 0 && value < 20000) {
              const frac = ((value % 1) + 1) % 1;
              const totalSeconds = Math.round(frac * 86400) % 86400;
              const h = Math.floor(totalSeconds / 3600);
              const m = Math.floor((totalSeconds % 3600) / 60);
              const s = totalSeconds % 60;
              return s > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(h)}:${pad(m)}`;
            }
            if (value >= 20000 && value < 80000) {
              const ms = Math.round((value - 25569) * 86400 * 1000);
              const d = new Date(ms);
              if (Number.isFinite(d.getTime())) {
                const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
                return d.getUTCSeconds() > 0 ? `${base}:${pad(d.getUTCSeconds())}` : base;
              }
            }
            return "";
          };

          const parseTimeStrToSerial = (str) => {
            const raw = String(str || "").trim();
            if (!raw) return NaN;
            if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) return Number(raw);
            const norm = raw.replace(/：/g, ":").trim();
            const full = norm.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
            if (full) {
              const ms = Date.UTC(+full[1], +full[2] - 1, +full[3], +full[4], +full[5], +(full[6] || 0));
              return (ms - Date.UTC(1899, 11, 30)) / 86400000;
            }
            const dateOnly = norm.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/);
            if (dateOnly) {
              const ms = Date.UTC(+dateOnly[1], +dateOnly[2] - 1, +dateOnly[3], 0, 0, 0);
              return (ms - Date.UTC(1899, 11, 30)) / 86400000;
            }
            const mdTime = norm.match(/^(\d{1,2})[-/月](\d{1,2})[日\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
            if (mdTime) {
              const y = new Date().getFullYear();
              const ms = Date.UTC(y, +mdTime[1] - 1, +mdTime[2], +mdTime[3], +mdTime[4], +(mdTime[5] || 0));
              return (ms - Date.UTC(1899, 11, 30)) / 86400000;
            }
            const hm = norm.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
            if (hm) {
              return (+hm[1] * 3600 + +hm[2] * 60 + +(hm[3] || 0)) / 86400;
            }
            return NaN;
          };

          const readCellRawForTime = (rr, cc) => {
            if (rr < 0 || cc < 0 || rr >= rowCount || cc >= colCount) return { display: "", formula: "", serial: NaN };
            const cell = target.getCellDataAtPosition(rr, cc);
            if (cell === null || cell === undefined) return { display: "", formula: "", serial: NaN };
            const candidates = [];
            const pushStr = (v) => {
              if (typeof v === "string") {
                const s = v.trim();
                if (s) candidates.push(s);
              }
            };
            const pushVal = (v) => {
              if (typeof v === "number" && Number.isFinite(v)) {
                candidates.push(v);
              } else {
                pushStr(v);
              }
            };
            try { if (typeof tools.getCellDisplayValue === "function") pushVal(tools.getCellDisplayValue(wb, rr, cc, sid, cell)); } catch (_) {}
            try { if (typeof tools.getCellFormattedValue === "function") pushVal(tools.getCellFormattedValue(wb, rr, cc, sid, cell)); } catch (_) {}
            try { if (typeof tools.getCellShowValue === "function") pushVal(tools.getCellShowValue(wb, rr, cc, sid, cell)); } catch (_) {}
            if (typeof cell === "object") {
              try { if (typeof cell.getFormattedValue === "function") pushVal(cell.getFormattedValue()); } catch (_) {}
              try { if (typeof cell.getDisplayValue === "function") pushVal(cell.getDisplayValue()); } catch (_) {}
              for (const k of ["formattedValue", "m", "displayValue", "showValue", "calcValue", "result", "text", "v", "value"]) {
                pushVal(cell[k]);
              }
            } else {
              pushVal(cell);
            }
            try { pushVal(tools.getCellEditValue(wb, rr, cc, sid, cell)); } catch (_) {}
            if (typeof cell === "object") {
              pushStr(cell.formula);
              pushStr(cell.f);
            }

            let formula = "";
            let serial = NaN;
            for (const item of candidates) {
              if (typeof item === "number") {
                if (!Number.isFinite(serial)) serial = item;
                const formatted = formatTimeSerial(item, cc === timeCol);
                if (formatted) return { display: formatted, formula: "", serial: item };
                continue;
              }
              if (item.startsWith("=")) {
                if (!formula) formula = item;
                continue;
              }
              if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(item)) {
                const num = Number(item);
                const formatted = formatTimeSerial(num, cc === timeCol);
                if (formatted) return { display: formatted, formula: "", serial: num };
              }
              return { display: item, formula: "", serial: parseTimeStrToSerial(item) };
            }
            return { display: "", formula, serial };
          };

          const evalTimeFormula = (formulaStr, visited = new Set()) => {
            const src = String(formulaStr || "").trim().replace(/^=+/, "");
            if (!src) return NaN;
            let pos = 0;
            const skipWs = () => { while (pos < src.length && /\s/.test(src[pos])) pos++; };
            const parseExpr = () => {
              let left = parseTerm();
              while (true) {
                skipWs();
                const ch = src[pos];
                if (ch === "+" || ch === "-") {
                  pos++;
                  const right = parseTerm();
                  left = ch === "+" ? left + right : left - right;
                } else break;
              }
              return left;
            };
            const parseTerm = () => {
              let left = parseUnary();
              while (true) {
                skipWs();
                const ch = src[pos];
                if (ch === "*" || ch === "/") {
                  pos++;
                  const right = parseUnary();
                  left = ch === "*" ? left * right : (right === 0 ? NaN : left / right);
                } else break;
              }
              return left;
            };
            const parseUnary = () => {
              skipWs();
              if (src[pos] === "+") { pos++; return parseUnary(); }
              if (src[pos] === "-") { pos++; return -parseUnary(); }
              return parsePrimary();
            };
            const parsePrimary = () => {
              skipWs();
              if (src[pos] === "(") {
                pos++;
                const val = parseExpr();
                skipWs();
                if (src[pos] === ")") pos++;
                return val;
              }
              if (src[pos] === '"' || src[pos] === "'") {
                const q = src[pos++];
                let out = "";
                while (pos < src.length && src[pos] !== q) out += src[pos++];
                if (src[pos] === q) pos++;
                return out;
              }
              const numM = src.slice(pos).match(/^(?:\d+\.?\d*|\.\d+)/);
              if (numM) {
                pos += numM[0].length;
                return Number(numM[0]);
              }
              const fnM = src.slice(pos).match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*\(/);
              if (fnM) {
                const fn = fnM[1].toUpperCase();
                pos += fnM[0].length;
                const args = [];
                skipWs();
                if (src[pos] !== ")") {
                  while (pos < src.length) {
                    args.push(parseExpr());
                    skipWs();
                    if (src[pos] === ",") { pos++; continue; }
                    if (src[pos] === ")") break;
                    break;
                  }
                }
                if (src[pos] === ")") pos++;
                const numArg = (i, def = 0) => (args[i] === undefined ? def : Number(args[i]));
                if (fn === "TIME") return (numArg(0) * 3600 + numArg(1) * 60 + numArg(2)) / 86400;
                if (fn === "DATE") return (Date.UTC(numArg(0), numArg(1) - 1, numArg(2)) - Date.UTC(1899, 11, 30)) / 86400000;
                if (fn === "TODAY") {
                  const n = new Date();
                  return (Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - Date.UTC(1899, 11, 30)) / 86400000;
                }
                if (fn === "NOW") {
                  const n = new Date();
                  return (Date.UTC(n.getFullYear(), n.getMonth(), n.getDate(), n.getHours(), n.getMinutes(), n.getSeconds()) - Date.UTC(1899, 11, 30)) / 86400000;
                }
                if (fn === "TIMEVALUE" || fn === "DATEVALUE") return parseTimeStrToSerial(args[0]);
                if (fn === "HOUR") return Math.floor((((numArg(0) % 1) + 1) % 1) * 24 + 1e-9) % 24;
                if (fn === "MINUTE") return Math.floor((((numArg(0) % 1) + 1) % 1) * 1440 + 1e-9) % 60;
                if (fn === "SECOND") return Math.round((((numArg(0) % 1) + 1) % 1) * 86400) % 60;
                if (fn === "TEXT") return numArg(0);
                return NaN;
              }
              const refM = src.slice(pos).match(/^((?:'[^']+'|[A-Za-z0-9_\u4e00-\u9fa5]+)!)?(\$?[A-Za-z]{1,3}\$?\d+)/);
              if (refM) {
                pos += refM[0].length;
                if (refM[1]) return NaN;
                const rc = refM[2].replace(/\$/g, "").match(/^([A-Za-z]+)(\d+)$/);
                if (!rc) return NaN;
                const refCol = Array.from(rc[1].toUpperCase()).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
                const refRow = parseInt(rc[2], 10) - 1;
                const key = `${refRow}:${refCol}`;
                if (visited.has(key)) return NaN;
                const nextVisited = new Set(visited);
                nextVisited.add(key);
                const info = readCellRawForTime(refRow, refCol);
                if (info.display) return Number.isFinite(info.serial) ? info.serial : parseTimeStrToSerial(info.display);
                if (info.formula) return evalTimeFormula(info.formula, nextVisited);
                return info.serial;
              }
              return NaN;
            };
            const val = parseExpr();
            skipWs();
            return pos === src.length && typeof val === "number" && Number.isFinite(val) ? val : NaN;
          };

          let timeVal = "";
          if (timeCol !== -1) {
            const info = readCellRawForTime(r, timeCol);
            if (info.display) {
              timeVal = info.display;
            } else if (info.formula) {
              const serial = evalTimeFormula(info.formula, new Set([`${r}:${timeCol}`]));
              timeVal = Number.isFinite(serial) ? formatTimeSerial(serial, true, true) : info.formula;
            }
            if (timeVal) carriedTime = timeVal;
            else timeVal = carriedTime;
          }

          const contentCell = target.getCellDataAtPosition(r, contentCol);
          let contentVal = "";
          try {
            contentVal = (tools.getCellEditValue(wb, r, contentCol, sid, contentCell) || "").toString().trim();
          } catch (error) { if (strictRead) throw error; }
          if (!contentVal) {
            skippedByEmptyContent++;
            continue;
          }

          const linkCell = target.getCellDataAtPosition(r, linkCol);
          let linkVal = "";
          try {
            linkVal = (tools.getCellEditValue(wb, r, linkCol, sid, linkCell) || "").toString().trim();
          } catch (error) { if (strictRead) throw error; }
          if (!linkVal && linkCell && linkCell.getCellHyperlinksInfo) {
            try {
              const hl = linkCell.getCellHyperlinksInfo();
              if (hl && hl.hyperlinksInfo && hl.hyperlinksInfo[0]) {
                linkVal = hl.hyperlinksInfo[0].hyperlink?.url || "";
              }
            } catch (error) { if (strictRead) throw error; }
          }
          if (!linkVal && linkCell && typeof linkCell === "object") {
            const rawFallback = [linkCell.v, linkCell.val, linkCell.text, linkCell.displayValue, linkCell.formula, linkCell.f]
              .find((x) => typeof x === "string" && x.trim());
            if (rawFallback) linkVal = rawFallback.trim();
          }
          if (linkVal) {
            skippedByLink++;
            continue;
          }

          if (filterAccount) {
            if (!acctVal || (!acctVal.includes(filterAccount) && !filterAccount.includes(acctVal))) continue;
          }
          if (teamCol !== -1 && teamFilterTokens.length > 0) {
            const teamLower = String(teamVal || "").trim().toLowerCase();
            const teamHit = Boolean(teamLower && teamFilterTokens.some((tok) => teamLower.includes(tok) || tok.includes(teamLower)));
            if (!teamHit) {
              skippedByTeam++;
              continue;
            }
          }

          // 提取该行的配图与物料 (多图与全行探测支持)
          const readExtendedCellImages = (rowIdx, colIdx) => {
            if (!wb?.cellExtendedManager) return [];
            try {
              let extVal = null;
              if (typeof wb.cellExtendedManager.getCellExtendedValueGrid === "function") {
                extVal = wb.cellExtendedManager.getCellExtendedValueGrid(sid)?.get?.(rowIdx, colIdx);
              } else if (typeof wb.cellExtendedManager.getCellExtendedValueAtPosition === "function") {
                // 原生 getCellExtendedValueAtPosition(row, col) 仅接收两个参数，仅在当前活动子表时安全使用
                if (!wb.activeSheetId || wb.activeSheetId === sid) {
                  extVal = wb.cellExtendedManager.getCellExtendedValueAtPosition(rowIdx, colIdx);
                }
              }
              return extVal ? extractImagesFromCell(extVal, "", true) : [];
            } catch (_) {
              return [];
            }
          };

          const rowImages = [];
          if (materialCol !== -1) {
            const matCell = target.getCellDataAtPosition(r, materialCol);
            let matVal = "";
            try {
              matVal = (tools.getCellEditValue(wb, r, materialCol, sid, matCell) || "").toString().trim();
            } catch (_) {}
            const imgs = extractImagesFromCell(matCell, matVal, false);
            for (const img of imgs) {
              if (!rowImages.includes(img)) rowImages.push(img);
            }
            for (const img of readExtendedCellImages(r, materialCol)) {
              if (!rowImages.includes(img)) rowImages.push(img);
            }
          }

          // 弹性全行探测：扫描整行除内容/链接/账号/时间列外的其他单元格，收集整行配图 (不提前 break，支持多图)
          // 若已明确存在配图/物料列，则跳过链接列右侧的备注/说明列；未识别出配图列时也跳过显式备注/素材包/参考说明列
          const maxScan = Math.min(colCount, 35);
          for (let c = 0; c < maxScan; c++) {
            if (c === contentCol || c === linkCol || c === accountCol || c === timeCol || c === materialCol) continue;
            if (materialCol !== -1 && linkCol !== -1 && c > linkCol) continue;
            let colHeaderText = "";
            if (headerRow > 0) {
              try {
                const hCell = target.getCellDataAtPosition(headerRow - 1, c);
                colHeaderText = hCell ? String(tools.getCellEditValue(wb, headerRow - 1, c, sid, hCell) || "").trim() : "";
              } catch (_) {}
            }
            if (colHeaderText && /备注|说明|注意|要求|规则|提示|参考|网盘|素材包/i.test(colHeaderText)) continue;
            const otherCell = target.getCellDataAtPosition(r, c);
            let otherVal = "";
            if (otherCell) {
              try {
                otherVal = (tools.getCellEditValue(wb, r, c, sid, otherCell) || "").toString().trim();
              } catch (_) {}
            }
            const imgs = otherCell ? extractImagesFromCell(otherCell, otherVal, false) : [];
            for (const img of imgs) {
              if (!rowImages.includes(img)) rowImages.push(img);
            }
            for (const img of readExtendedCellImages(r, c)) {
              if (!rowImages.includes(img)) rowImages.push(img);
            }
          }

          for (const fImg of floatingImagesByRow.get(r) || []) {
            if (!rowImages.includes(fImg)) rowImages.push(fImg);
          }

          tasks.push({
            row: r + 1,
            account: acctVal,
            team: teamVal,
            content: contentVal,
            time: timeVal,
            targetCell: `${colLetter(linkCol)}${r + 1}`,
            targetSheetId: sid,
            writeSnapshot: { sheetId: sid, row: r + 1, contentCol, accountCol, linkCol, headerRow, content: contentVal, account: acctVal, link: "" },
            link: "",
            imgUrls: rowImages,
            materialCol: materialCol !== -1 ? colLetter(materialCol) : "",
          });
        }

        const titleEl = typeof document !== "undefined"
          ? document.querySelector('input[class*="title"], [class*="doc-title"] input, [data-testid*="title"] input, .title-input, .header-title-text, [class*="title-text"]')
          : null;
        const rawDocTitle = String(
          (titleEl && ("value" in titleEl ? titleEl.value : titleEl.textContent)) ||
          (typeof document !== "undefined" ? document.title : "") ||
          ""
        ).replace(/\s*[-–—|]\s*(?:腾讯在线文档|腾讯文档|钉钉文档|钉钉).*$/i, "").trim();

        const totalScannedRows = Math.max(0, rowCount - headerRow);
        const sheetLabel = target.getSheetName ? target.getSheetName() : sid;
        const scanSummary = `${sheetLabel}(总${totalScannedRows}行/${skippedByTeam > 0 ? `非目标分组跳过${skippedByTeam}/` : ""}已填链接跳过${skippedByLink}/空正文跳过${skippedByEmptyContent}/命中${tasks.length})`;
        let linkColWarning = "";
        if (forceLinkCol && skippedByLink === 0 && inferredLinkInfo.inferredCol !== -1 && inferredLinkInfo.inferredCol !== linkCol) {
          linkColWarning = `当前手动指定回写列 ${colLetter(linkCol)} 为空，但检测到列 ${colLetter(inferredLinkInfo.inferredCol)} 存在已有链接，请确认是否误设了回写列`;
        }

        let imageDiag = "";
        if (tasks.length > 0 && tasks.every((t) => !t.imgUrls || t.imgUrls.length === 0) && materialCol !== -1) {
          try {
            let hasDriveAttachment = false;
            for (let rr = headerRow; rr < Math.min(rowCount, 40); rr++) {
              const mc = target.getCellDataAtPosition(rr, materialCol);
              if (!mc || typeof mc.getCellHyperlinksInfo !== "function") continue;
              const hl = mc.getCellHyperlinksInfo();
              const u = String(hl?.hyperlinksInfo?.[0]?.hyperlink?.url || "");
              if (u.startsWith("drive://")) {
                hasDriveAttachment = true;
                break;
              }
            }
            if (hasDriveAttachment) {
              imageDiag = "检测到配图列包含腾讯文档私有附件链接 (drive://...)，浏览器无法直接拉取，请改用图片直链或 =IMAGE() 公式";
            }
          } catch (_) {}
        }

        return {
          ok: true,
          provider: "SpreadsheetApp",
          sheetName: sheetLabel,
          docTitle: rawDocTitle,
          linkColLetterUsed: colLetter(linkCol),
          linkColSource,
          linkColWarning,
          scanSummary,
          imageDiag,
          tasks,
        };
      }
    }

    // 页面 DOM 的行号和分列都不可靠，猜出来会发错文案或写错单元格。
    if (targetSheetId) return { ok: false, error: `无法验证指定子表 [${targetSheetId}]，请等待表格运行时加载` };
    return { ok: false, error: "腾讯文档表格运行时尚未就绪，已阻断页面文本猜测，请等表格加载完成后再扫描" };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

// ─────────────────────────────────────────────────────────────
// 直通函数 2：微博发稿中台发博操作 (100% 对齐 5000 端口 server.py 与 post.js)
// ─────────────────────────────────────────────────────────────
async function directCheckWeiboPlatformReady() {
  try {
    const currentHref = String(window.location.href || "");
    const lowerHref = currentHref.toLowerCase();
    const bodyText = String(document.body?.innerText || "");
    if (
      lowerHref.includes("cas.erp.sina.com.cn") ||
      lowerHref.includes("passport.weibo.com") ||
      lowerHref.includes("login.sina.com.cn") ||
      lowerHref.includes("login.php") ||
      bodyText.includes("统一登录") ||
      bodyText.includes("暂无权限")
    ) {
      return {
        ok: false,
        needLogin: true,
        url: currentHref,
        error: `发稿中台当前未登录或处于登录跳转页 [${window.location.hostname}]，请先在该标签页完成登录！`,
      };
    }
    const textarea =
      document.querySelector('textarea[placeholder*="微博内容"]') ||
      document.querySelector('textarea[placeholder*="新鲜事"]') ||
      document.querySelector('.n-input textarea') ||
      document.querySelector('textarea');
    const selectorNodes = Array.from(document.querySelectorAll('.account_selector_checkbox'));
    const accountNodes = selectorNodes.length > 0
      ? selectorNodes
      : Array.from(document.querySelectorAll('.n-checkbox__label'));
    const hasAccountCheckboxes = accountNodes.length > 0;
    const isNonAccountOption = (name) => !name || name.length < 2 || name.length > 32
      || /^(全选|全不选|反选|取消|确认|确定|发布|保存并发布|定时发布|仅看已选)$/.test(name)
      || /(?:仅蓝v|仅视频|同时评论|评论给原微博|仅自己可见)/i.test(name);
    const accounts = Array.from(new Set(
      accountNodes
        .map((el) => String(el.textContent || "").trim())
        .filter((name) => !isNonAccountOption(name))
    ));
    return {
      ok: true,
      ready: !!(textarea && hasAccountCheckboxes),
      url: currentHref,
      accounts,
    };
  } catch (e) {
    return { ok: false, ready: false, error: String(e.message || e) };
  }
}

async function directPostToWeiboPlatform(task, isDryRun) {
  let submitted = false;
  const monoNow = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : 0);
  const wallNow = () => Date.now();
  const scriptStart = monoNow();
  const __t = { start: wallNow(), waitEditorMs: 0, selectAcctMs: 0, scannedTabs: 0, fillImgMs: 0, pollLinkMs: 0, pollRounds: 0, closeModalMs: 0 };
  const isJobCancelled = () => Boolean(
    (task?.__submitToken && window.__weiboSyncCancelledTokens?.[task.__submitToken]) ||
    (task?.__syncJobId && window.__weiboSyncCancelledJobs?.[task.__syncJobId])
  );
  const markPostStage = (stage, detail = "") => {
    try {
      window.__weiboSyncPostStage = {
        stage,
        detail: String(detail || "").slice(0, 80),
        ts: Date.now(),
        submitToken: task?.__submitToken || "",
      };
    } catch (_) {}
  };
  try {
    markPostStage("init");
    // 0. 检查当前页面是否处于登录页或无权限页
    const currentHref = String(window.location.href || "").toLowerCase();
    const bodyText = String(document.body?.innerText || "");
    if (
      currentHref.includes("cas.erp.sina.com.cn") ||
      currentHref.includes("passport.weibo.com") ||
      currentHref.includes("login.sina.com.cn") ||
      currentHref.includes("login.php") ||
      bodyText.includes("统一登录") ||
      bodyText.includes("暂无权限")
    ) {
      return {
        ok: false,
        submitted: false,
        needLogin: true,
        error: `发稿中台当前未登录或处于登录跳转页 [${window.location.hostname}]，请先在该标签页完成登录！`,
      };
    }

    const isVisible = (node) => {
      if (!node) return false;
      try {
        const style = window.getComputedStyle(node);
        if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) {
          return false;
        }
        const rect = node.getBoundingClientRect();
        return (rect.width > 0 && rect.height > 0) || node.getClientRects().length > 0 || !!(node.offsetWidth || node.offsetHeight);
      } catch (_) {
        return true;
      }
    };

    // 0.4 前置清理：若页面停留着上一次发布成功的“复制链接”弹窗或二次确认弹窗，温和关闭但不破坏 Vue Teleport 容器
    try {
      const activeModals = Array.from(document.querySelectorAll('.n-dialog, .n-modal, [role="dialog"]')).filter(isVisible);
      if (activeModals.length > 0) {
        for (const m of activeModals) {
          const closeBtn = m.querySelector('.n-dialog__close, .n-base-close, .n-modal-close, [aria-label="close"], [aria-label="Close"]');
          if (!closeBtn) return { ok: false, submitted: false, error: "页面存在未关闭的弹窗，请先手动取消或关闭后重试" };
          closeBtn.click();
        }
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch (_) {}

    // 等待发博页核心组件 (textarea + 账号复选框) 渲染就绪（最多等待 10 秒 / 12秒实际耗时）
    markPostStage("wait_editor");
    let textarea = null;
    const editorWaitStart = monoNow();
    const __tWaitEditorStart = wallNow();
    for (let retry = 0; retry < 20; retry++) {
      if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
      if (retry > 0 && monoNow() - editorWaitStart >= 12000) break;
      textarea =
        document.querySelector('textarea[placeholder*="微博内容"]') ||
        document.querySelector('textarea[placeholder*="新鲜事"]') ||
        document.querySelector('.n-input textarea') ||
        document.querySelector('textarea');
      const hasCheckboxes = document.querySelectorAll('.n-checkbox, input[type="checkbox"]').length > 0;
      if (textarea && hasCheckboxes) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    __t.waitEditorMs = Math.max(0, wallNow() - __tWaitEditorStart);

    if (!textarea) {
      return {
        ok: false,
        submitted: false,
        error: `未找到发稿中台的内容输入框 (当前页面: ${document.title || window.location.href})，请确认已登录并具有发博权限`,
      };
    }

    const rawAccountList = Array.isArray(task.accounts) && task.accounts.length > 0
      ? task.accounts
      : (task.account ? [task.account] : []);
    const targetAccounts = Array.from(new Set(
      rawAccountList
        .flatMap((a) => String(a || "").split(/[、，,\r\n+]+/))
        .map((a) => (String(a || "").split(/[/／]+/).map((s) => s.trim()).filter(Boolean)[0] || ""))
        .filter(Boolean)
    ));
    const targetAccount = targetAccounts[0] || "";
    const content = (task.content || "").trim();
    if (!content) return { ok: false, submitted: false, error: "发博内容为空" };

    const norm = (s) =>
      String(s || "")
        .replace(/\s+/g, "")
        .trim()
        .toLowerCase()
        .replace(/[^0-9a-z一-鿿]/g, "");

    const stripParens = (str) => String(str || "").replace(/[（(].*?[）)]/g, "").trim();
    const hasParens = (str) => /[（(].*?[）)]/.test(String(str || ""));
    const targetSpecs = targetAccounts.map((raw) => {
      const clean = stripParens(raw);
      return {
        raw,
        clean,
        hasParens: hasParens(raw),
        norm: norm(raw),
        baseNorm: norm(clean),
      };
    }).filter((s) => s.norm || s.baseNorm);
    if (targetAccounts.length > 0 && targetSpecs.length === 0) {
      return { ok: false, submitted: false, error: `目标账号名称无效 [${targetAccounts.join("、")}]，已阻断发送` };
    }
    const targetNormSet = new Set();
    for (const s of targetSpecs) {
      if (s.norm) targetNormSet.add(s.norm);
      if (!s.hasParens && s.baseNorm) targetNormSet.add(s.baseNorm);
    }
    const matchesTargetSpec = (acctLabel, spec) => {
      const labelNorm = norm(acctLabel);
      if (!labelNorm || !spec) return false;
      if (labelNorm === spec.norm) return true;
      if (hasParens(acctLabel) && spec.hasParens) return false;
      const labelBaseNorm = norm(stripParens(acctLabel));
      return Boolean(labelBaseNorm && spec.baseNorm && labelBaseNorm === spec.baseNorm);
    };
    const isTargetAccountLabel = (acctLabel) => targetSpecs.some((spec) => matchesTargetSpec(acctLabel, spec));

    const isBoxChecked = (el) => {
      const root = el.closest?.('.n-checkbox, [role="checkbox"], label') || el;
      const input = root.querySelector?.('input[type="checkbox"]');
      return Boolean(
        input?.checked ||
        root.classList?.contains("n-checkbox--checked") ||
        root.classList?.contains("is-checked") ||
        root.getAttribute?.("aria-checked") === "true"
      );
    };

    // 1. 先清理当前页面已勾选的非目标账号复选框（严格仅清除账号列表项，不影响“同时评论”等配置，避免误伤含“评论”二字的真实账号）
    const nonAccountCheckboxRe = /(?:同时评论|评论原微博|评论给原微博|仅蓝v|仅视频|^全选$|^反选$|^全不选$|仅自己可见)/i;
    const extractAccountLabel = (cb) => {
      const labelEl = cb.querySelector?.('.n-checkbox__label');
      const raw = (labelEl ? (labelEl.innerText || labelEl.textContent) : (cb.innerText || cb.textContent)) || "";
      const lines = raw.trim().split(/\n/).map((line) => line.trim()).filter(Boolean);
      if (!labelEl && lines.length !== 1 && !cb.classList?.contains("account_selector_checkbox")) return "";
      return lines[0] || "";
    };
    const isTargetAccountNorm = (acctNorm) => Boolean(acctNorm && targetNormSet.has(acctNorm));
    const clearOtherCheckedAccounts = async () => {
      const checkedBoxes = Array.from(document.querySelectorAll(
        '.account_selector_checkbox.n-checkbox--checked, .account_selector_checkbox[aria-checked="true"], .n-checkbox.n-checkbox--checked, .n-checkbox.is-checked, [role="checkbox"][aria-checked="true"]'
      ));
      const outermostChecked = checkedBoxes.filter((cb) => !checkedBoxes.some((other) => other !== cb && typeof other.contains === "function" && other.contains(cb)));
      let clickedAny = false;
      if (targetNormSet.size > 0) {
        for (const cb of outermostChecked) {
          if (!isVisible(cb)) continue;
          const acctLabel = extractAccountLabel(cb);
          if (!acctLabel || nonAccountCheckboxRe.test(acctLabel)) continue;
          const checkedNorm = norm(acctLabel);
          if (!checkedNorm || isTargetAccountLabel(acctLabel)) continue;
          cb.click();
          clickedAny = true;
        }
      }
      if (clickedAny) await new Promise((r) => setTimeout(r, 150));
    };
    await clearOtherCheckedAccounts();

    // 2. 账号定位与安全勾选系统 (支持单号及多号群发、跨分类Tab勾选与异步渲染等待)
    let accountMatched = targetSpecs.length === 0;
    const resolvedAccountMap = {};

    function findAccountInCurrentDom(spec, includeHidden = false) {
      if (!spec) return null;
      const candidateNodes = Array.from(
        document.querySelectorAll(
          '.n-checkbox__label, .account_selector_checkbox, .account_selector_item, label, [role="checkbox"]'
        )
      );

      const matches = (expected, allowStripDomParens = false) => {
        if (!expected) return [];
        const roots = new Set();
        for (const node of candidateNodes) {
          if (!includeHidden && !isVisible(node)) continue;
          const rawTxt = String(node.innerText || node.textContent || "").trim();
          const firstLine = rawTxt.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
          const exactHit = norm(rawTxt) === expected || norm(firstLine) === expected;
          const strippedHit =
            allowStripDomParens &&
            !(hasParens(firstLine) && spec.hasParens) &&
            norm(stripParens(firstLine)) === expected;
          if (!exactHit && !strippedHit) continue;
          const canonical = node.closest('.n-checkbox, [role="checkbox"], .account_selector_checkbox') || node.closest('label') || node;
          roots.add(canonical);
        }
        return Array.from(roots);
      };
      const exact = matches(spec.norm);
      if (exact.length) return exact.find((el) => !isBoxChecked(el)) || exact[0];
      const base = spec.baseNorm && spec.baseNorm !== spec.norm ? matches(spec.baseNorm) : [];
      if (base.length) return base.find((el) => !isBoxChecked(el)) || base[0];
      const domStripped = matches(spec.baseNorm || spec.norm, true);
      return domStripped.length ? (domStripped.find((el) => !isBoxChecked(el)) || domStripped[0]) : null;
    }

    async function ensureChecked(el) {
      if (!el) return false;
      el.scrollIntoView?.({ block: "center", behavior: "instant" });
      await new Promise((r) => setTimeout(r, 80));

      const triggerClick = (target) => {
        if (!target) return;
        try {
          target.dispatchEvent?.(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
          target.dispatchEvent?.(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        } catch (_) {}
        target.click?.();
      };

      if (!isBoxChecked(el)) {
        triggerClick(el);
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!isBoxChecked(el)) {
        const inner = el.querySelector?.('.n-checkbox-box, .n-checkbox__label, input[type="checkbox"]') || el;
        if (inner !== el) triggerClick(inner);
        await new Promise((r) => setTimeout(r, 120));
      }
      return isBoxChecked(el);
    }

    if (targetSpecs.length > 0) {
      const __tSelectStart = wallNow();
      markPostStage("select_accounts", targetSpecs.map((s) => s.raw).join(","));
      // 前置等待：确保中台账号列表已完成异步挂载（防止刚刷新/重定向后误报“可见账号示例: 未加载”）
      const accWaitStart = monoNow();
      for (let waitAcc = 0; waitAcc < 20; waitAcc++) {
        if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
        if (document.querySelectorAll('.account_selector_checkbox, .n-checkbox__label').length > 0) break;
        if (waitAcc > 0 && monoNow() - accWaitStart >= 8000) break;
        await new Promise((r) => setTimeout(r, 250));
      }

      const checkedSet = new Set();
      const foundUncheckedDiag = new Map();
      const recordUncheckable = (spec, el) => {
        if (!el) return;
        const root = el.closest?.('.n-checkbox, [role="checkbox"], label') || el;
        const inp = root.querySelector?.('input[type="checkbox"]');
        const disReasons = [];
        if (root.classList?.contains("n-checkbox--disabled")) disReasons.push("clsDisabled");
        if (root.getAttribute?.("aria-disabled") === "true") disReasons.push("ariaDisabled");
        if (inp?.disabled) disReasons.push("inpDisabled");
        foundUncheckedDiag.set(
          spec.raw,
          disReasons.length
            ? `禁用(${disReasons.join("+")},checked=${isBoxChecked(el)})`
            : `点击未生效(hasInput=${!!inp},cls=${String(root.className || "").slice(0, 40)})`
        );
      };
      const tryCheckPendingInCurrentDom = async () => {
        let hitAny = false;
        for (const spec of targetSpecs) {
          if (checkedSet.has(spec.raw)) continue;
          const found = findAccountInCurrentDom(spec);
          if (found) {
            if (await ensureChecked(found)) {
              checkedSet.add(spec.raw);
              foundUncheckedDiag.delete(spec.raw);
              hitAny = true;
            } else {
              recordUncheckable(spec, found);
            }
          }
        }
        return hitAny;
      };

      // 第一阶段：先探测当前已激活的分类 Tab (0次切换，即时命中)
      const seenAccountLabels = new Set();
      const collectVisibleLabels = () => {
        for (const n of document.querySelectorAll('.n-checkbox__label')) {
          if (!isVisible(n)) continue;
          const lbl = (n.innerText || n.textContent || "").trim();
          if (lbl) seenAccountLabels.add(lbl);
        }
      };
      collectVisibleLabels();
      await tryCheckPendingInCurrentDom();

      // 第二阶段：若仍有未勾选账号，依次遍历所有可用分类 Tab（热点、军事、垂类、填充、游戏）
      const scannedTabNames = [];
      if (checkedSet.size < targetSpecs.length) {
        const tabNodes = Array.from(
          document.querySelectorAll('.n-tabs-tab[data-name], .n-tabs-tab, [role="tab"]')
        ).filter((el) => {
          const name = String(el.getAttribute("data-name") || el.innerText || el.textContent || "").trim();
          return name && !el.classList.contains("ai_match_tab_item") && !name.includes("hot") && !name.includes("time");
        });

        const phase2Start = monoNow();
        for (const tabBtn of tabNodes) {
          if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
          if (checkedSet.size >= targetSpecs.length) break;
          if (monoNow() - phase2Start >= 25000) break;
          const tName = String(tabBtn.getAttribute("data-name") || tabBtn.innerText || tabBtn.textContent || "").trim();
          if (tName) scannedTabNames.push(tName);
          tabBtn.scrollIntoView?.({ block: "nearest", behavior: "instant" });
          const clickTarget = tabBtn.querySelector?.(".n-tabs-tab__label") || tabBtn;
          try {
            clickTarget.dispatchEvent?.(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
            clickTarget.dispatchEvent?.(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
          } catch (_) {}
          clickTarget.click?.();
          if (clickTarget !== tabBtn) tabBtn.click?.();

          // 弹性等待 Naive UI 异步挂载该分类下的所有账号 (最多轮询 12 次，每 100ms 探测一次)
          const tabPollStart = monoNow();
          for (let poll = 0; poll < 12; poll++) {
            if (poll > 0 && monoNow() - tabPollStart >= 2200) break;
            await new Promise((r) => setTimeout(r, 100));
            const anyPending = targetSpecs.some((s) => !checkedSet.has(s.raw) && findAccountInCurrentDom(s));
            if (anyPending) break;
          }

          collectVisibleLabels();
          await tryCheckPendingInCurrentDom();
          await clearOtherCheckedAccounts();
        }
      }

      // 第三阶段：兜底重试核心分类 Tab ("热点", "垂类", "军事", "填充", "游戏")
      if (checkedSet.size < targetSpecs.length) {
        const primaryCatNames = ["热点", "垂类", "军事", "填充", "游戏"];
        for (const catName of primaryCatNames) {
          if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
          if (checkedSet.size >= targetSpecs.length) break;
          if (scannedTabNames.some((n) => n.includes(catName))) continue;
          const allTabs = Array.from(document.querySelectorAll('.n-tabs-tab'));
          const targetTab = allTabs.find((t) => {
            const tText = (t.getAttribute("data-name") || t.innerText || t.textContent || "").trim();
            return tText.includes(catName);
          });
          if (targetTab) {
            const clickTarget = targetTab.querySelector?.(".n-tabs-tab__label") || targetTab;
            clickTarget.click?.();
            if (clickTarget !== targetTab) targetTab.click?.();
            const catPollStart = monoNow();
            for (let poll = 0; poll < 10; poll++) {
              if (poll > 0 && monoNow() - catPollStart >= 1800) break;
              await new Promise((r) => setTimeout(r, 100));
              const anyPending = targetSpecs.some((s) => !checkedSet.has(s.raw) && findAccountInCurrentDom(s));
              if (anyPending) break;
            }
            collectVisibleLabels();
            await tryCheckPendingInCurrentDom();
            await clearOtherCheckedAccounts();
          }
        }
      }

      // 第四阶段：若中台提供了账号搜索框，逐个尝试对未命中的账号过滤后匹配
      if (checkedSet.size < targetSpecs.length) {
        const phase4Start = monoNow();
        const searchInputs = Array.from(document.querySelectorAll('input[placeholder*="搜索"], input[placeholder*="账号"]')).filter(isVisible);
        for (const sInp of searchInputs) {
          if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
          if (monoNow() - phase4Start >= 12000) break;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
          const setVal = (v) => {
            if (setter) setter.call(sInp, v);
            else sInp.value = v;
            sInp.dispatchEvent(new Event("input", { bubbles: true }));
            sInp.dispatchEvent(new Event("change", { bubbles: true }));
          };
          const prevVal = sInp.value || "";
          for (const spec of targetSpecs) {
            if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
            if (monoNow() - phase4Start >= 12000) break;
            if (checkedSet.has(spec.raw)) continue;
            setVal(spec.clean || spec.raw);
            const searchPollStart = monoNow();
            for (let poll = 0; poll < 8; poll++) {
              if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
              if (poll > 0 && monoNow() - searchPollStart >= 1800) break;
              await new Promise((r) => setTimeout(r, 120));
              if (findAccountInCurrentDom(spec)) break;
            }
            const found = findAccountInCurrentDom(spec);
            if (found && await ensureChecked(found)) {
              checkedSet.add(spec.raw);
            }
          }
          setVal(prevVal);
          await new Promise((r) => setTimeout(r, 100));
          if (checkedSet.size >= targetSpecs.length) break;
        }
      }

      // 第五阶段：若所有可见 Tab 与搜索均未命中，兜底匹配 DOM 中已挂载但处于隐藏/折叠分类面板的账号节点
      if (checkedSet.size < targetSpecs.length) {
        for (const spec of targetSpecs) {
          if (checkedSet.has(spec.raw)) continue;
          const hiddenMatch = findAccountInCurrentDom(spec, true);
          if (hiddenMatch && await ensureChecked(hiddenMatch)) {
            checkedSet.add(spec.raw);
          }
        }
      }

      // 第六阶段：安全唯一英文后缀兜底（如文档简称“时刻”/“对焦”对应中台“时刻TIMEVIDEO”/“对焦Focus”）
      // 仅当目标为>=2字中文简称、全部可见账号中仅有唯一一个以该简称开头、且去掉末尾ASCII字母/数字后与目标完全相等时才允许命中
      if (checkedSet.size < targetSpecs.length) {
        collectVisibleLabels();
        const visiblePool = Array.from(seenAccountLabels).filter((lbl) => lbl && !nonAccountCheckboxRe.test(lbl));
        for (const spec of targetSpecs) {
          if (checkedSet.has(spec.raw)) continue;
          const targetKey = spec.baseNorm || spec.norm;
          if (!targetKey || targetKey.length < 2 || !/[\u4e00-\u9fff]/.test(targetKey)) continue;
          const prefixCandidates = visiblePool.filter((lbl) => norm(stripParens(lbl)).startsWith(targetKey));
          if (prefixCandidates.length !== 1) continue;
          const candLabel = prefixCandidates[0];
          const candBaseNorm = norm(stripParens(candLabel));
          if (candBaseNorm === targetKey) continue;
          if (candBaseNorm.replace(/[a-z0-9]+$/i, "") !== targetKey) continue;
          const fallbackSpec = {
            raw: candLabel,
            clean: stripParens(candLabel),
            hasParens: hasParens(candLabel),
            norm: norm(candLabel),
            baseNorm: candBaseNorm,
          };
          let fbEl = findAccountInCurrentDom(fallbackSpec) || findAccountInCurrentDom(fallbackSpec, true);
          if (!fbEl) {
            const tabNodes = Array.from(
              document.querySelectorAll('.n-tabs-tab[data-name], .n-tabs-tab, [role="tab"]')
            ).filter((el) => {
              const name = String(el.getAttribute("data-name") || el.innerText || el.textContent || "").trim();
              return name && !el.classList.contains("ai_match_tab_item") && !name.includes("hot") && !name.includes("time");
            });
            for (const tabBtn of tabNodes) {
              if (isJobCancelled()) return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
              const clickTarget = tabBtn.querySelector?.(".n-tabs-tab__label") || tabBtn;
              clickTarget.click?.();
              if (clickTarget !== tabBtn) tabBtn.click?.();
              for (let poll = 0; poll < 8; poll++) {
                await new Promise((r) => setTimeout(r, 100));
                fbEl = findAccountInCurrentDom(fallbackSpec);
                if (fbEl) break;
              }
              if (fbEl) break;
            }
          }
          if (fbEl && await ensureChecked(fbEl)) {
            spec.clean = fallbackSpec.clean;
            spec.hasParens = fallbackSpec.hasParens;
            spec.norm = fallbackSpec.norm;
            spec.baseNorm = fallbackSpec.baseNorm;
            resolvedAccountMap[spec.raw] = candLabel;
            if (spec.norm) targetNormSet.add(spec.norm);
            if (!spec.hasParens && spec.baseNorm) targetNormSet.add(spec.baseNorm);
            checkedSet.add(spec.raw);
            foundUncheckedDiag.delete(spec.raw);
          } else if (fbEl) {
            recordUncheckable(spec, fbEl);
          }
        }
      }

      const missingSpecs = targetSpecs.filter((s) => !checkedSet.has(s.raw));
      accountMatched = missingSpecs.length === 0;

      if (!accountMatched) {
        collectVisibleLabels();
        const allVisibleLabels = Array.from(seenAccountLabels);
        const availableAccounts = allVisibleLabels
          .slice(0, 20)
          .join("、");
        const tabDiag = scannedTabNames.length ? `；已扫描分类Tab(${scannedTabNames.length}): ${scannedTabNames.slice(0, 12).join("、")}` : "";
        const uncheckDiag = foundUncheckedDiag.size
          ? `；已定位但未能勾选(${Array.from(foundUncheckedDiag.entries()).map(([k, v]) => `${k}:${v}`).join("、")})`
          : "";
        const missingLabel = missingSpecs.map((s) => s.raw).join("、");

        return {
          ok: false,
          submitted: false,
          error: `未在发稿中台各分类下找到目标账号 [${missingLabel}]（当前可见账号共${allVisibleLabels.length}个，示例: ${availableAccounts || "未加载"}${tabDiag}${uncheckDiag}），已阻断发送以防发错账号`,
        };
      }

      // 切 Tab 后可能暴露出该分类下原本已勾选的其他账号，再清一次后做最终安全核验
      await clearOtherCheckedAccounts();

      const extraChecked = [];
      const checkedNow = Array.from(document.querySelectorAll(
        '.account_selector_checkbox.n-checkbox--checked, .account_selector_checkbox[aria-checked="true"], .n-checkbox.n-checkbox--checked, .n-checkbox.is-checked, [role="checkbox"][aria-checked="true"]'
      ));
      const outermostCheckedNow = checkedNow.filter((cb) => !checkedNow.some((other) => other !== cb && typeof other.contains === "function" && other.contains(cb)));
      for (const node of outermostCheckedNow) {
        if (!isVisible(node)) continue;
        const acctLabel = extractAccountLabel(node);
        if (!acctLabel || nonAccountCheckboxRe.test(acctLabel)) continue;
        const checkedNorm = norm(acctLabel);
        if (!checkedNorm || isTargetAccountLabel(acctLabel)) continue;
        extraChecked.push(acctLabel);
      }
      if (extraChecked.length) {
        return {
          ok: false,
          submitted: false,
          error: `检测到除目标账号外仍勾选了 [${extraChecked.slice(0, 5).join("、")}]，已阻断以防多号误发`,
        };
      }
      __t.selectAcctMs = Math.max(0, wallNow() - __tSelectStart);
      __t.scannedTabs = scannedTabNames.length;
    }

    const __tFillStart = wallNow();
    // 3. 重新确认并填充正文内容（切换 Tab 后重新获取最新 textarea 引用）
    textarea =
      document.querySelector('textarea[placeholder*="微博内容"]') ||
      document.querySelector('textarea[placeholder*="新鲜事"]') ||
      document.querySelector('.n-input textarea') ||
      textarea;

    textarea.focus();
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    markPostStage("fill_content");
    if (nativeSetter) {
      nativeSetter.call(textarea, content);
    } else {
      textarea.value = content;
    }
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));

    const repostUrl = String(task.repostUrl || "").trim();
    const findRepostInput = () =>
      document.querySelector('input[placeholder*="转发链接"]') ||
      document.querySelector('textarea[placeholder*="转发链接"]');
    const findCommentOriginalBox = () =>
      Array.from(document.querySelectorAll('.n-checkbox, label, [role="checkbox"]'))
        .find((el) => /同时评论|评论原微博|评论给原微博/.test(String(el.innerText || el.textContent || "")));
    const setInputReactValue = (el, val) => {
      const valueProto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement : window.HTMLInputElement;
      const valueSetter = valueProto && Object.getOwnPropertyDescriptor(valueProto.prototype, "value")?.set;
      if (valueSetter) valueSetter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    if (repostUrl) {
      const repostInput = findRepostInput();
      if (!repostInput) {
        return { ok: false, submitted: false, error: `未找到发稿页的转发链接输入框，已阻断以免发成原创 (${repostUrl})` };
      }
      repostInput.focus?.();
      setInputReactValue(repostInput, repostUrl);
      if (String(repostInput.value || "").trim() !== repostUrl) {
        return { ok: false, submitted: false, error: "转发链接未能写入输入框，已阻断发布" };
      }
      const commentBox = findCommentOriginalBox();
      if (task.commentOriginal) {
        if (!commentBox) {
          return { ok: false, submitted: false, error: "未找到“同时评论原微博”选项，已阻断发布" };
        }
        if (!isBoxChecked(commentBox)) {
          commentBox.click?.();
          await new Promise((r) => setTimeout(r, 120));
        }
        if (!isBoxChecked(commentBox)) {
          return { ok: false, submitted: false, error: "未能勾选“同时评论原微博”，已阻断发布" };
        }
      } else if (commentBox && isBoxChecked(commentBox)) {
        commentBox.click?.();
        await new Promise((r) => setTimeout(r, 120));
      }
    } else {
      // 复用标签页发原创时，必须清理上一条可能残留的转发链接与“同时评论原微博”勾选
      const staleRepostInput = findRepostInput();
      if (staleRepostInput && String(staleRepostInput.value || "").trim()) {
        setInputReactValue(staleRepostInput, "");
        await new Promise((r) => setTimeout(r, 100));
      }
      const staleCommentBox = findCommentOriginalBox();
      if (staleCommentBox && isBoxChecked(staleCommentBox)) {
        staleCommentBox.click?.();
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    // 3.4 无论本次是否有配图，复用标签页前都必须清理上次可能残留的缩略图（如演练/前序有图任务遗留）
    try {
      const container = document.querySelector('.n-upload, .weibo-editor-upload, [class*="upload"], .weibo_editor');
      if (container) {
        const delBtns = container.querySelectorAll('.n-upload-file-info__action button, .n-upload-file-info__action, [class*="delete"], [class*="remove"], [title*="删除"]');
        for (const btn of delBtns) {
          if (!isVisible(btn)) continue;
          btn.click?.();
          await new Promise((r) => setTimeout(r, 60));
        }
      }
    } catch (_) {}

    // 3.5 上传配图物料 (完全对齐 5000 端口 server.py:4930-4989 注入与弹性轮询校验)
    let uploadedImageCount = 0;
    if (Array.isArray(task.imgUrls) && task.imgUrls.length > 0 && (!task.imagesData || task.imagesData.length < Math.min(task.imgUrls.length, 9))) {
      return { ok: false, submitted: false, error: `配图准备不完整（预期 ${Math.min(task.imgUrls.length, 9)} 张，实际 ${task.imagesData?.length || 0} 张），已阻断发布` };
    }
    if (task.imagesData && task.imagesData.length > 0) {
      markPostStage("upload_images");
      try {
        const files = [];
        for (let idx = 0; idx < Math.min(task.imagesData.length, 9); idx++) {
          const item = task.imagesData[idx];
          if (!item || !item.dataUrl) continue;
          const arr = item.dataUrl.split(",");
          const mime = arr[0].match(/:(.*?);/)?.[1] || item.mime || "";
          if (!/^image\/[a-z0-9.+-]+$/i.test(mime)) {
            throw new Error(`配图数据类型无效 (${mime || "未知"})，仅允许图片文件`);
          }
          const bstr = atob(arr[1]);
          let n = bstr.length;
          const u8arr = new Uint8Array(n);
          while (n--) {
            u8arr[n] = bstr.charCodeAt(n);
          }
          files.push(new File([u8arr], item.filename || `material_${idx + 1}.png`, { type: mime }));
        }

        if (files.length > 0) {
          let fileInput =
            document.querySelector('input[type="file"][accept*="image"]') ||
            document.querySelector('.n-upload input[type="file"]') ||
            document.querySelector('input[type="file"]');

          if (!fileInput) {
            const icon = document.querySelector(
              '.n-upload-trigger, .n-upload, [class*="upload-trigger"], [class*="img"], [title*="图片"], label[for*="img"]'
            );
            if (icon) {
              icon.click();
              await new Promise((r) => setTimeout(r, 400));
            }
            fileInput =
              document.querySelector('input[type="file"][accept*="image"]') ||
              document.querySelector('.n-upload input[type="file"]') ||
              document.querySelector('input[type="file"]');
          }

          if (fileInput) {
            fileInput.multiple = true;
            const dt = new DataTransfer();
            for (const file of files) {
              dt.items.add(file);
            }
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            fileInput.dispatchEvent(new Event("change", { bubbles: true, cancelable: true, composed: true }));

            // 弹性小步长轮询等待缩略图渲染完成（对齐 server.py:4954-4984）
            const expectedCount = files.length;
            let uploadErrorMsg = "";
            const imgWaitStart = monoNow();
            for (let waitI = 0; waitI < 60; waitI++) {
              if (isJobCancelled()) throw new Error("用户已停止任务");
              if (waitI > 0 && monoNow() - imgWaitStart >= 45000) break;
              await new Promise((r) => setTimeout(r, 250));
              try {
                const container =
                  document.querySelector('.n-upload, .weibo-editor-upload, [class*="upload"], .weibo_editor') ||
                  document.body;
                const errorEls = container.querySelectorAll(
                  '.n-upload-file-info--error, .n-upload-file-info--rejected, .is-error, [class*="upload"][class*="error"]'
                );
                const hasErrorEl = Array.from(errorEls).some((el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                const fileItems = container.querySelectorAll('.n-upload-file-info');
                const imgs = fileItems.length ? fileItems : container.querySelectorAll('img');
                let count = 0;
                for (const img of imgs) {
                  const cls = String(img.className || "").toLowerCase();
                  const src = String(img.src || "").toLowerCase();
                  const statusAttr = String(img.getAttribute?.("data-status") || "").toLowerCase();
                  if (
                    cls.includes("error") ||
                    cls.includes("rejected") ||
                    cls.includes("fail") ||
                    statusAttr === "error" ||
                    statusAttr === "rejected"
                  ) {
                    uploadErrorMsg = "检测到配图上传失败或被拒绝状态，已阻断发布";
                    break;
                  }
                  if (
                    cls.includes("avatar") ||
                    cls.includes("logo") ||
                    cls.includes("icon") ||
                    cls.includes("loading") ||
                    src.includes("avatar")
                  )
                    continue;
                  const r = img.getBoundingClientRect();
                  if (r.width >= 35 && r.height >= 35) count += 1;
                }
                if (hasErrorEl && !uploadErrorMsg) {
                  uploadErrorMsg = "检测到配图上传失败状态项，已阻断发布";
                }
                if (uploadErrorMsg) break;

                const loadingEls = container.querySelectorAll(
                  '.n-upload-file-info--loading, [class*="loading"], .is-loading, .n-progress'
                );
                const hasLoading = Array.from(loadingEls).some((el) => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
                if (count >= expectedCount && !hasLoading) {
                  uploadedImageCount = count;
                  break;
                }
              } catch (_) {}
            }
            if (uploadErrorMsg) {
              throw new Error(uploadErrorMsg);
            }
          }
        }
      } catch (imgErr) {
        return { ok: false, submitted: false, error: `配图装配失败，未提交发布: ${imgErr.message || imgErr}` };
      }
      if (uploadedImageCount < Math.min(task.imagesData.length, 9)) {
        return { ok: false, submitted: false, error: "配图上传未完成，已阻断漏图发布" };
      }
    }
    if (task.imgUrls && task.imgUrls.length && (!task.imagesData || task.imagesData.length < Math.min(task.imgUrls.length, 9))) {
      return { ok: false, submitted: false, error: "配图下载不完整，已阻断漏图发布" };
    }

    // 3.5 投票活动装配 (对齐原系统 poll_options)
    let pollAttached = false;
    if (task.poll && Array.isArray(task.poll.options) && task.poll.options.filter(Boolean).length >= 2) {
      try {
        const toolbarBtns = Array.from(document.querySelectorAll('button, .n-button, [role="button"], span, div, i'));
        for (const b of toolbarBtns) {
          const t = (b.innerText || b.textContent || b.title || b.getAttribute("aria-label") || "").trim();
          if (t === "投票" || t.includes("发起投票") || b.classList.contains("icon-vote")) {
            b.click();
            await new Promise((r) => setTimeout(r, 350));
            pollAttached = true;
            break;
          }
        }
        if (pollAttached) {
          const pollInputs = Array.from(document.querySelectorAll('input[placeholder*="选项"], input[placeholder*="投票"], .vote-input, .poll-input'));
          const validOpts = task.poll.options.filter(Boolean);
          for (let oIdx = 0; oIdx < validOpts.length; oIdx++) {
            if (pollInputs[oIdx]) {
              pollInputs[oIdx].value = String(validOpts[oIdx]).trim();
              pollInputs[oIdx].dispatchEvent(new Event("input", { bubbles: true }));
              pollInputs[oIdx].dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
        }
      } catch (pollErr) {
        console.warn("投票组件装配异常:", pollErr);
      }
    }

    // 3.8 选择发布类型模式（“散列发布”或默认“立即发布”）
    const wantScatter = Boolean(task.scatterPublish);
    const selectPublishMode = async () => {
      const targetMode = wantScatter ? "散列发布" : "立即发布";
      const modeCandidates = Array.from(
        document.querySelectorAll('.n-radio, [role="radio"], [role="tab"], .n-tabs-tab, label')
      ).filter((el) => !el.closest?.(".post_footer, footer, .weibo-editor-footer") && isVisible(el));
      const isModeNodeSelected = (mb) => (
        mb.classList.contains("n-radio--checked") ||
        mb.classList.contains("is-active") ||
        mb.getAttribute("aria-checked") === "true" ||
        Boolean(mb.querySelector?.('input[type="radio"]:checked'))
      );
      for (const mb of modeCandidates) {
        const t = (mb.innerText || mb.textContent || "").trim();
        const matched = wantScatter ? (t === "散列发布" || t === "散列" || t.includes("散列发布")) : (t === "立即发布");
        if (!matched) continue;
        if (!isModeNodeSelected(mb)) {
          mb.click();
          await new Promise((r) => setTimeout(r, 200));
        }
        return true;
      }
      return false;
    };
    markPostStage("select_mode");
    const modeSelected = await selectPublishMode();
    if (wantScatter && !modeSelected) {
      return { ok: false, submitted: false, error: "未在发稿页找到【散列发布】模式选项，已阻断以免按立即发布发出" };
    }

    // 4. 安全演练判断 (Dry-Run Gate)
    if (isDryRun) {
      let banner = document.getElementById("__dryrun_banner__");
      if (!banner) {
        banner = document.createElement("div");
        banner.id = "__dryrun_banner__";
        banner.style.cssText =
          "position:fixed;top:20px;right:20px;z-index:999999;padding:12px 20px;background:#ECFDF5;color:#065F46;border:1.5px solid #10B981;border-radius:8px;font-size:14px;font-weight:600;box-shadow:0 4px 16px rgba(0,0,0,0.2);";
        document.body.appendChild(banner);
      }
      const acctLabel = targetAccounts.length > 1
        ? `${targetAccounts[0]} 等 ${targetAccounts.length} 个账号`
        : (targetAccount || "当前选中");
      banner.innerText = `🛡️【安全演练】账号 [${acctLabel}] 已勾选，${wantScatter ? "已选【散列发布】，" : ""}正文已填入${repostUrl ? "，转发链接已填入" : ""}${uploadedImageCount > 0 ? `，配图 (${uploadedImageCount}张) 已装配预览` : ""}${pollAttached ? "，投票已挂载" : ""}，安全阻断未实际点击发布！`;
      setTimeout(() => banner.remove(), 5000);

      const nowTs = Date.now();
      const mockUrl = `https://weibo.com/detail/mock_dryrun_${nowTs}`;
      const postUrlsByAccount = {};
      targetAccounts.forEach((acct, idx) => {
        postUrlsByAccount[acct] = `https://weibo.com/detail/mock_dryrun_${nowTs}_${idx + 1}`;
      });
      return { ok: true, postUrl: mockUrl, postUrlsByAccount, dryRun: true, accountMatched, imageCount: uploadedImageCount, pollAttached };
    }

    // 5. 真实发布模式（对齐 server.py 两阶段确认 + 剪贴板拦截提取）
    window.__clipCaptured = "";

    // 5.0 精准博文直链解析器：严格限定为真实已发博文 URL，彻底杜绝匹配到用户主页 (/u/、/profile 等)、ajax 或系统杂乱链接！
    const nonPostSlugRe = /^(?:profile|follow|fans|home|about|info|manage|myfollow|mygroups|friends|like|likes|album|p|u|n)$/i;
    const extractWeiboPostUrl = (rawText) => {
      if (!rawText) return "";
      const lines = String(rawText).split(/\r?\n/);
      for (const line of lines) {
        // 1. 经典个人博文直链：https://weibo.com/<UID>/<MID> (UID 为 5 位以上纯数字，MID 为字母数字且排除主页导航路径)
        for (const m1 of line.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/([0-9]{5,})\/([A-Za-z0-9]+)/gi)) {
          if (!nonPostSlugRe.test(m1[2])) {
            return `https://weibo.com/${m1[1]}/${m1[2]}`;
          }
        }

        // 2. 详情页直链：https://weibo.com/detail/<MID>
        const m2 = line.match(/https?:\/\/(?:www\.)?weibo\.com\/detail\/([0-9A-Za-z]+)/i);
        if (m2) {
          return `https://weibo.com/detail/${m2[1]}`;
        }

        // 3. 移动端直链：https://m.weibo.cn/status/<MID> 或 /detail/<MID>
        const m3 = line.match(/https?:\/\/m\.weibo\.cn\/(?:status|detail)\/([0-9A-Za-z]+)/i);
        if (m3) {
          return `https://m.weibo.cn/status/${m3[1]}`;
        }
      }
      return "";
    };

    const collectAllSeedUrls = (rawText, outSet) => {
      if (!rawText) return;
      const str = String(rawText);
      for (const m1 of str.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/([0-9]{5,})\/([A-Za-z0-9]+)/gi)) {
        if (!nonPostSlugRe.test(m1[2])) outSet.add(`https://weibo.com/${m1[1]}/${m1[2]}`);
      }
      for (const m2 of str.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/detail\/([0-9A-Za-z]+)/gi)) {
        outSet.add(`https://weibo.com/detail/${m2[1]}`);
      }
      for (const m3 of str.matchAll(/https?:\/\/m\.weibo\.cn\/(?:status|detail)\/([0-9A-Za-z]+)/gi)) {
        outSet.add(`https://m.weibo.cn/status/${m3[1]}`);
      }
      for (const m4 of str.matchAll(/https?:\/\/t\.cn\/([0-9A-Za-z]+)/gi)) {
        outSet.add(`https://t.cn/${m4[1]}`);
      }
    };
    const previousUrls = new Set();
    for (const el of document.querySelectorAll('a[href], input, textarea, .publish_model_link')) {
      collectAllSeedUrls(el.href || el.value || el.innerText || el.textContent || "", previousUrls);
    }
    for (const seedTxt of [content, repostUrl]) {
      collectAllSeedUrls(seedTxt, previousUrls);
    }
    window.__weiboSyncSubmission = { account: targetAccount, accounts: targetAccounts, content, startedAt: Date.now(), submitted: false,
      previousUrls: Array.from(previousUrls), resolvedAccountMap: Object.keys(resolvedAccountMap || {}).length ? resolvedAccountMap : undefined };
    try {
      if (typeof sessionStorage !== "undefined") sessionStorage.removeItem("__weiboSyncSubmission");
    } catch (_) {}
    let originalClipboardWrite = null;
    let clipboardHook = null;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        originalClipboardWrite = navigator.clipboard.writeText;
        const origWrite = originalClipboardWrite.bind(navigator.clipboard);
        const hooked = async (text) => {
          const t = String(text || "").trim();
          window.__clipCaptured = t;
          // 仅页内拦截捕获回执，不调用 origWrite 覆盖用户系统剪贴板
        };
        clipboardHook = hooked;
        navigator.clipboard.writeText = hooked;
      }
    } catch (_) {}

    const onCopyCapture = (e) => {
      try {
        const clipData = (e.clipboardData && e.clipboardData.getData("text/plain")) || "";
        const sel = (window.getSelection ? window.getSelection().toString() : "") || "";
        const t = (clipData || sel || "").trim();
        if (t) {
          window.__clipCaptured = t;
        }
      } catch (_) {}
    };
    document.addEventListener("copy", onCopyCapture, true);

    try {
      // 5.1 再次确认发布类型模式（实时模式下确保未在演练后被切回）
      await selectPublishMode();

      // 5.2 精确查找主提交按钮：优先定位底部的【保存并发布】提交按钮（对齐 server.py，绝不误点模式选择或保存草稿！）
      let publishBtn = null;
      const allButtons = Array.from(document.querySelectorAll('button, .n-button, [role="button"]')).filter(isVisible);

      // 第一优先级：精确匹配 "保存并发布"
      for (const el of allButtons) {
        const txt = (el.innerText || el.textContent || "").trim();
        if (txt === "保存并发布") {
          publishBtn = el;
          break;
        }
      }

      // 第二优先级：包含 "保存并发布" 且不是纯保存草稿
      if (!publishBtn) {
        for (const el of allButtons) {
          const txt = (el.innerText || el.textContent || "").trim();
          if (txt.includes("保存并发布")) {
            publishBtn = el;
            break;
          }
        }
      }

      // 第三优先级：主操作区底部的提交按钮（排除顶部的模式单选框）
      if (!publishBtn) {
        for (const el of allButtons) {
          const txt = (el.innerText || el.textContent || "").trim();
          if (txt === "立即发布" && (el.classList.contains("n-button--primary") || el.closest(".post_footer, footer, .n-space"))) {
            publishBtn = el;
            break;
          }
        }
      }

      if (!publishBtn) {
        return { ok: false, submitted: false, error: "未在发稿页定位到【保存并发布】提交按钮" };
      }

      // 页内指纹级防重复发布锁：同时写入 window 与 sessionStorage（120秒内即使页面跳转/刷新也不二次点击发布相同正文）
      // 只在真正点击前写入。按钮不可用或用户已停止时不能占锁，否则合法重试会被误拦。
      const sortedAccts = (targetAccounts.length ? [...targetAccounts].sort() : [targetAccount]).join(",");
      const imgSig = Array.isArray(task.images) && task.images.length
        ? task.images.map((im) => im?.url || im?.filename || "").join("|")
        : (Array.isArray(task.imgUrls) && task.imgUrls.length
          ? task.imgUrls.slice(0, 9).join("|")
          : (Array.isArray(task.imagesData) ? task.imagesData.map((im) => im?.url || im?.filename || "").join("|") : ""));
      const postFingerprint = `${sortedAccts}::${content}::${String(task.repostUrl || "").trim()}::${wantScatter ? "scatter" : "std"}::${imgSig}`;
      const fpNow = Date.now();
      window.__weiboPostedFingerprints = window.__weiboPostedFingerprints || {};
      try {
        for (const store of [typeof sessionStorage !== "undefined" ? sessionStorage : null, typeof localStorage !== "undefined" ? localStorage : null]) {
          if (!store) continue;
          const savedFp = JSON.parse(store.getItem("__weiboPostedFingerprints") || "{}");
          for (const [k, ts] of Object.entries(savedFp)) {
            if (typeof ts === "number" && fpNow - ts < 120000) {
              if (!window.__weiboPostedFingerprints[k] || ts > window.__weiboPostedFingerprints[k]) {
                window.__weiboPostedFingerprints[k] = ts;
              }
            }
          }
        }
      } catch (_) {}
      if (!task.allowDuplicateBypass && window.__weiboPostedFingerprints[postFingerprint] && fpNow - window.__weiboPostedFingerprints[postFingerprint] < 120000) {
        return { ok: false, submitted: false, error: "已拦截重复提交：120秒内该页面已对该博文执行过发布动作，已自动阻断二次点击" };
      }

      publishBtn.scrollIntoView?.({ block: "center" });
      await new Promise((r) => setTimeout(r, 150));
      if (publishBtn.disabled || publishBtn.getAttribute("aria-disabled") === "true") {
        return { ok: false, submitted: false, error: "发布按钮不可用，未执行提交" };
      }
      if (task.__syncJobId && window.__weiboSyncCancelledJobs?.[task.__syncJobId]) {
        return { ok: false, submitted: false, error: "用户已停止任务，未执行提交" };
      }
      if (monoNow() - scriptStart >= 100000) {
        return { ok: false, submitted: false, error: "发博前页面准备耗时过长，已主动中止以免超时（未提交发布）" };
      }
      if (targetNormSet.size > 0) {
        const checkedBeforeSubmit = Array.from(document.querySelectorAll(
          '.account_selector_checkbox.n-checkbox--checked, .account_selector_checkbox[aria-checked="true"], .n-checkbox.n-checkbox--checked, .n-checkbox.is-checked, [role="checkbox"][aria-checked="true"]'
        ));
        const outermostBeforeSubmit = checkedBeforeSubmit.filter((cb) => !checkedBeforeSubmit.some((other) => other !== cb && typeof other.contains === "function" && other.contains(cb)));
        const unexpectedAccounts = [];
        const checkedAccountLabels = [];
        for (const cb of outermostBeforeSubmit) {
          const acctLabel = extractAccountLabel(cb);
          if (!acctLabel || nonAccountCheckboxRe.test(acctLabel)) continue;
          checkedAccountLabels.push(acctLabel);
          const checkedNorm = norm(acctLabel);
          if (checkedNorm && !isTargetAccountLabel(acctLabel)) {
            unexpectedAccounts.push(acctLabel);
          }
        }
        if (unexpectedAccounts.length > 0) {
          return {
            ok: false,
            submitted: false,
            error: `检测到残留已选账号 [${unexpectedAccounts.join("、")}]，与目标账号不一致，已阻断发送`,
          };
        }
        const missingTargetsBeforeSubmit = targetSpecs.length === 1
          ? targetSpecs.filter((spec) => !checkedAccountLabels.some((lbl) => matchesTargetSpec(lbl, spec)))
          : [];
        if (checkedAccountLabels.length > 0 && missingTargetsBeforeSubmit.length > 0) {
          return {
            ok: false,
            submitted: false,
            error: `发前最终核验发现目标账号 [${missingTargetsBeforeSubmit.map((s) => s.raw).join("、")}] 勾选已丢失，已阻断发送`,
          };
        }
      }
      markPostStage("before_click_publish");
      submitted = true;
      window.__weiboSyncSubmission.submitted = true;
      window.__weiboPostedFingerprints[postFingerprint] = Date.now();
      try {
        const prunedFp = {};
        for (const [k, ts] of Object.entries(window.__weiboPostedFingerprints)) {
          if (typeof ts === "number" && Date.now() - ts < 120000) prunedFp[k] = ts;
        }
        const prunedFpJson = JSON.stringify(prunedFp);
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.setItem("__weiboPostedFingerprints", prunedFpJson);
          sessionStorage.setItem("__weiboSyncSubmission", JSON.stringify(window.__weiboSyncSubmission));
        }
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("__weiboPostedFingerprints", prunedFpJson);
          localStorage.setItem("__weiboSyncSubmission", JSON.stringify(window.__weiboSyncSubmission));
        }
        const submitPayload = JSON.stringify({
          submitToken: task.__submitToken || "",
          syncJobId: task.__syncJobId || "",
          account: targetAccount,
          content: content,
          ts: Date.now(),
        });
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.setItem("__weiboSyncLastSubmit", submitPayload);
        }
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("__weiboSyncLastSubmit", submitPayload);
        }
      } catch (_) {}
      __t.fillImgMs = Math.max(0, wallNow() - __tFillStart);
      publishBtn.click();

      // 散列发布无需提取即时博文链接：短确认是否有风控弹窗并关闭“抓取微博”遮罩后直接返回已提交
      if (wantScatter) {
        const scatterClickedBtns = new WeakSet();
        const scatterClickedModals = new WeakSet();
        const scatterClickedSigs = new Set();
        const scatterConfirmKeywords = ["确认发布", "继续发布", "仍要发布", "确认发送", "继续发送", "仍要发送", "确认", "继续", "确定"];
        const scatterErrorModalRe = /失败|敏感|上限|频繁|违规|过期|错误|拦截|无权|异常|禁止|拒绝/;
        const scatterAllowConfirmRe = /确认发布|是否发布|确定发布|继续发布|仍要发布|确认发送|是否发送|确定发送|继续发送|仍要发送|是否继续(?:发布|发送)?|点击[【\[“"' ]*(?:确认|确定)[】\]”"' ]*继续/;
        const scatterHardBlockRe = /禁止继续|无法继续|不可继续|不允许继续|已拦截/;
        const scatterStart = monoNow();
        let scatterCalmRoundsAfterClick = 0;
        let scatterClickedEver = false;
        for (let sp = 0; sp < 36; sp++) {
          if (sp > 0 && monoNow() - scatterStart >= 15000) break;
          await new Promise((r) => setTimeout(r, 350));
          const scatterCancelled = isJobCancelled();
          try {
            const crawDlg = document.querySelector(".n-dialog.craw");
            const mask = document.querySelector(".n-modal-mask");
            if (crawDlg && (!mask || isVisible(mask))) {
              const cBtn = crawDlg.querySelector(".n-base-close, .n-dialog__close")
                || Array.from(crawDlg.querySelectorAll("button")).find((b) => (b.innerText || "").trim() === "取消");
              cBtn?.click?.();
            }
          } catch (_) {}
          const errToast = Array.from(document.querySelectorAll(".n-message--error, .n-alert--error, [role='alert']"))
            .filter(isVisible)
            .filter((el) => {
              const dlg = el.closest?.('.n-dialog, .n-modal, [role="dialog"]');
              if (!dlg) return true;
              const dTxt = String(dlg.innerText || dlg.textContent || "");
              return !(scatterAllowConfirmRe.test(dTxt) && !scatterHardBlockRe.test(dTxt));
            })
            .map((el) => String(el.innerText || el.textContent || "").trim())
            .find((txt) => /失败|敏感|违规|上限|频繁|拦截|无权|错误|禁止|拒绝/.test(txt));
          if (errToast) {
            return { ok: false, submitted: true, scatterPublish: true, error: `散列发布被平台拦截: ${errToast.slice(0, 120)}` };
          }
          const rawScatterModals = Array.from(
            document.querySelectorAll('.n-dialog, .n-modal, [role="dialog"], .modal, div[class*="dialog"]')
          ).filter((m) => !m.classList?.contains?.("craw") && !m.closest?.(".craw") && !m.closest?.(".publish_model") && isVisible(m));
          const scatterModals = rawScatterModals.filter(
            (m) => !rawScatterModals.some((other) => other !== m && typeof other.contains === "function" && other.contains(m))
          );
          let clickedThisRound = false;
          for (const modal of scatterModals) {
            if (scatterClickedModals.has(modal)) continue;
            const modalText = modal.innerText || modal.textContent || "";
            if (/publish_model|复制/.test(modalText)) continue;
            if (scatterErrorModalRe.test(modalText) && (!scatterAllowConfirmRe.test(modalText) || scatterHardBlockRe.test(modalText))) {
              return {
                ok: false,
                submitted: true,
                scatterPublish: true,
                error: `散列发布被平台弹窗拦截: ${modalText.replace(/\s+/g, " ").trim().slice(0, 120)}`,
              };
            }
            if (scatterCancelled) continue;
            const modalBtns = Array.from(modal.querySelectorAll('button, .n-button, [role="button"]')).filter(isVisible);
            for (const btn of modalBtns) {
              const bTxt = (btn.innerText || btn.textContent || "").replace(/\s+/g, "").trim();
              if (!scatterConfirmKeywords.some((kw) => bTxt === kw)) continue;
              if (
                btn.disabled ||
                btn.getAttribute?.("aria-disabled") === "true" ||
                btn.classList?.contains?.("n-button--loading") ||
                scatterClickedBtns.has(btn)
              ) {
                continue;
              }
              const sig = `${modalText.replace(/\s+/g, " ").trim().slice(0, 80)}::${bTxt}`;
              if (scatterClickedSigs.has(sig)) continue;
              scatterClickedBtns.add(btn);
              scatterClickedModals.add(modal);
              scatterClickedSigs.add(sig);
              btn.click();
              clickedThisRound = true;
              scatterClickedEver = true;
              scatterCalmRoundsAfterClick = 0;
              await new Promise((r) => setTimeout(r, 300));
              break;
            }
            if (clickedThisRound) break;
          }
          if (scatterCancelled) break;
          const scatterLoadingNow = Boolean(
            publishBtn.disabled ||
            publishBtn.classList?.contains?.("n-button--loading") ||
            Array.from(document.querySelectorAll(".post_footer_btn.n-button--loading, .n-button--loading, .publish_model_loading, .n-base-loading")).some(isVisible)
          );
          const hasSuccessToast = Array.from(document.querySelectorAll(".n-message--success, .n-alert--success"))
            .filter(isVisible)
            .some((el) => /发布成功|提交成功|发送成功|散列/.test(String(el.innerText || el.textContent || "")));
          const hasPublishModel = Boolean(document.querySelector(".publish_model"));
          if (!clickedThisRound && scatterModals.length === 0 && !scatterLoadingNow) {
            if (hasSuccessToast || hasPublishModel) break;
            if (scatterClickedEver) {
              scatterCalmRoundsAfterClick += 1;
              if (scatterCalmRoundsAfterClick >= 3) break;
            } else if (sp >= 11) {
              break;
            }
          }
        }
        return {
          ok: true,
          postUrl: "",
          postUrlsByAccount: {},
          postEntries: [],
          scatterPublish: true,
          skipLinkExtraction: true,
          dryRun: false,
          submitted: true,
          accountMatched,
          imageCount: uploadedImageCount,
        };
      }

      // 5.3 智能等待确认弹窗并提取回执链接（支持单号及多号批量提取，基础 35 秒，若按钮仍在 loading 最多延至 55 秒）
      const copyKeywords = ["复制全部昵称/链接", "复制全部昵称链接", "复制全部链接", "复制全部账号/链接", "复制全部", "复制链接"];
      const intermediateConfirmKeywords = ["确认发布", "继续发布", "仍要发布", "确认发送", "继续发送", "仍要发送", "确认", "继续", "确定"];

      const dialogNoiseRe = /^(?:发布成功|已发布|部分发布成功|发布失败|发送成功|复制全部(?:昵称\/?链接|账号\/?链接)?|复制微博链接|复制链接|复制|查看|打开|链接|详情|成功)$/;
      const extractNickFromSegs = (segs) => {
        for (let idx = segs.length - 1; idx >= 0; idx--) {
          const s = segs[idx].replace(/[:：\s、,，]+$/g, "").trim();
          if (!s || dialogNoiseRe.test(s) || /^\d+$/.test(s) || /^https?:\/\//i.test(s)) continue;
          return s
            .replace(/^(?:复制全部(?:昵称\/?链接|账号\/?链接)?|复制微博链接|复制链接|复制|查看|打开)\s+/g, "")
            .replace(/^\d+[.、)\s]+/, "")
            .replace(/^@+/, "")
            .trim();
        }
        return "";
      };
      const parseMultiLinkEntriesFromText = (rawText) => {
        const entries = [];
        if (!rawText) return entries;
        const text = String(rawText);
        // 中台“复制全部链接”可能输出多行，也可能把多个账号挤在同一行，统一按 URL 位置切分昵称片段
        const urlRe = /https?:\/\/[^\s"'<>]+/g;
        let match;
        let cursor = 0;
        while ((match = urlRe.exec(text)) !== null) {
          const url = extractWeiboPostUrl(match[0]);
          const prefix = text.slice(cursor, match.index);
          cursor = match.index + match[0].length;
          if (!url || previousUrls.has(url)) continue;
          const segments = prefix.split(/[\r\n\t]+/).map((s) => s.trim()).filter(Boolean);
          let nick = extractNickFromSegs(segments);
          if (!nick) {
            const prevLineIdx = text.slice(0, match.index).trimEnd().split(/[\r\n\t]+/);
            const prevLine = prevLineIdx.length > 1 ? prevLineIdx[prevLineIdx.length - 2] : "";
            const trimmedPrev = prevLine.trim();
            nick = /^https?:\/\//i.test(trimmedPrev) || dialogNoiseRe.test(trimmedPrev) ? "" : trimmedPrev;
          }
          nick = nick.replace(/[:：\s、,，]+$/g, "").trim();
          entries.push({ nick, normNick: norm(nick), baseNormNick: norm(stripParens(nick)), url });
        }
        return entries;
      };

      const collectEntriesFromResultModals = () => {
        const entries = [];
        const seen = new Set();
        const pushEntry = (nick, url) => {
          if (!url || previousUrls.has(url)) return;
          const cleanNick = String(nick || "").replace(/[:：\s]+$/g, "").trim();
          const baseNickNorm = norm(stripParens(cleanNick));
          const key = `${norm(cleanNick)}::${url}`;
          if (seen.has(key) || (!cleanNick && entries.some((entry) => entry.url === url))) return;
          seen.add(key);
          entries.push({ nick: cleanNick, normNick: norm(cleanNick), baseNormNick: baseNickNorm, url });
        };

        // A. 结构化弹窗项：.publish_model_item / .weibo-link-item
        const items = Array.from(document.querySelectorAll('.publish_model_item, .weibo-link-item'));
        for (const item of items) {
          const nickEl = item.querySelector('.publish_model_nickname, .nickname');
          const rawNick = nickEl ? (nickEl.innerText || nickEl.textContent || "") : "";
          const linkEl = item.querySelector('.publish_model_link, a.link, .link-wrapper a, a[href], input, .link');
          const rawLink = linkEl ? (linkEl.getAttribute?.("href") || linkEl.href || linkEl.value || linkEl.innerText || linkEl.textContent || "") : (item.innerText || item.textContent || "");
          const url = extractWeiboPostUrl(rawLink);
          pushEntry(rawNick, url);
        }

        // B. 剪贴板捕获文本（多行“昵称: 链接”或“昵称\n链接”）
        if (window.__clipCaptured) {
          for (const e of parseMultiLinkEntriesFromText(window.__clipCaptured)) {
            pushEntry(e.nick, e.url);
          }
        }

        // C. 兜底零散链接节点
        const linkCandidates = Array.from(document.querySelectorAll('.publish_model_link, .publish_model a[href], .publish_model input, .weibo-links-dialog a.link, .weibo-link-item a.link, .n-dialog a[href], .n-dialog input, [role="dialog"] a[href], [role="dialog"] input'));
        for (const el of linkCandidates) {
          const raw = el.getAttribute?.("href") || el.href || el.value || el.innerText || el.textContent || "";
          const url = extractWeiboPostUrl(raw);
          pushEntry("", url);
        }
        return entries;
      };

      const entryMatchesSpec = (entry, spec) => {
        if (!entry || !spec) return false;
        if (entry.normNick && entry.normNick === spec.norm) return true;
        if (hasParens(entry.nick) && spec.hasParens) return false;
        const candidates = [entry.normNick, entry.baseNormNick].filter(Boolean);
        if (!candidates.length) return false;
        return candidates.some((n) => n === spec.norm || (spec.baseNorm && n === spec.baseNorm));
      };

      const mapEntriesToTargets = (entries) => {
        const byAcct = {};
        const usedUrls = new Set();
        for (const spec of targetSpecs) {
          const matches = entries.filter((e) => entryMatchesSpec(e, spec));
          const distinctUrls = Array.from(new Set(matches.map((m) => m.url).filter(Boolean)));
          const matchedUrl = distinctUrls.length === 1 ? distinctUrls[0] : "";
          const distinctOwners = matchedUrl
            ? new Set(entries.filter((entry) => entry.url === matchedUrl && (entry.baseNormNick || entry.normNick)).map((entry) => entry.baseNormNick || entry.normNick))
            : null;
          if (matchedUrl && !usedUrls.has(matchedUrl) && distinctOwners && distinctOwners.size === 1) {
            byAcct[spec.raw] = matchedUrl;
            usedUrls.add(matchedUrl);
          }
        }
        if (targetSpecs.length === 1 && !byAcct[targetSpecs[0].raw] && entries.length === 1 && !entries[0].normNick) {
          byAcct[targetSpecs[0].raw] = entries[0].url;
        }
        return byAcct;
      };

      let extractedUrl = "";
      let extractedEntries = [];
      let postUrlsByAccount = {};
      let lastPlatformNotice = "";
      let maxPostPolls = 70;
      let multiSettlePolls = 0;
      let lastEntriesCount = 0;
      const isMultiTarget = targetSpecs.length > 1;
      const clickedConfirmBtns = new WeakSet();
      const clickedConfirmModals = new WeakSet();
      const clickedConfirmSignatures = new Set();

      markPostStage("poll_result");
      const postPollStart = monoNow();
      const __tPollStart = wallNow();
      const persistCapturedResult = () => {
        try {
          if (!extractedUrl) return;
          if (!isMultiTarget && targetSpecs.length === 1 && extractedEntries.some((entry) => entry.normNick) && !postUrlsByAccount[targetSpecs[0].raw]) {
            return;
          }
          const payload = JSON.stringify({
            submitToken: task.__submitToken || "",
            postUrl: extractedUrl,
            postUrlsByAccount,
            postEntries: extractedEntries,
            resolvedAccountMap: Object.keys(resolvedAccountMap).length ? resolvedAccountMap : undefined,
            accountMatched,
            imageCount: uploadedImageCount,
            timings: { ...__t, pollLinkMs: Math.max(0, wallNow() - __tPollStart), totalMs: Math.max(0, wallNow() - __t.start) },
            ts: Date.now(),
          });
          if (typeof sessionStorage !== "undefined") sessionStorage.setItem("__weiboSyncLastResult", payload);
          if (typeof localStorage !== "undefined") localStorage.setItem("__weiboSyncLastResult", payload);
        } catch (_) {}
      };
      let postPollBudgetMs = 40000;
      for (let poll = 0; poll < maxPostPolls; poll++) {
        if (poll > 0 && (monoNow() - postPollStart >= postPollBudgetMs || monoNow() - scriptStart >= 110000)) break;
        __t.pollRounds = poll + 1;
        await new Promise((r) => setTimeout(r, 500));
        try {
          const crawDlg = document.querySelector(".n-dialog.craw");
          const mask = document.querySelector(".n-modal-mask");
          if (crawDlg && (!mask || isVisible(mask))) {
            const cBtn = crawDlg.querySelector(".n-base-close, .n-dialog__close")
              || Array.from(crawDlg.querySelectorAll("button")).find((b) => (b.innerText || "").trim() === "取消");
            if (cBtn) {
              cBtn.click();
              await new Promise((r) => setTimeout(r, 200));
            }
          }
        } catch (_) {}
        try {
          const noticeEl = Array.from(document.querySelectorAll('.n-message, .n-alert, [role="alert"]')).find(isVisible);
          const noticeTxt = noticeEl ? (noticeEl.innerText || noticeEl.textContent || "").trim() : "";
          if (noticeTxt) lastPlatformNotice = noticeTxt.slice(0, 120);
        } catch (_) {}

        // 若尚未拿到全部目标链接，主动尝试点击弹窗中的“复制全部链接”按钮以触发剪贴板多行数据
        const allCopyBtns = Array.from(
          document.querySelectorAll('.publish_model button, .publish_model .n-button, .n-dialog button, .n-dialog .n-button, [role="dialog"] button, [role="dialog"] [role="button"]')
        );
        for (const btn of allCopyBtns) {
          const bTxt = (btn.innerText || btn.textContent || "").trim();
          if (copyKeywords.includes(bTxt) && isVisible(btn)) {
            try {
              btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
              btn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
            } catch (_) {}
            btn.click();
            await new Promise((r) => setTimeout(r, 200));
            break;
          }
        }

        const mergeCollectedEntries = (base, incoming) => {
          const out = [...base];
          for (const entry of incoming) {
            if (!out.some((m) => (m.normNick || "") === (entry.normNick || "") && m.url === entry.url)) {
              out.push(entry);
            }
          }
          return out;
        };
        const currentEntries = collectEntriesFromResultModals();
        if (currentEntries.length > 0) {
          extractedEntries = mergeCollectedEntries(extractedEntries, currentEntries);
          postUrlsByAccount = mapEntriesToTargets(extractedEntries);
          const firstTargetMapped = targetSpecs[0]?.raw ? postUrlsByAccount[targetSpecs[0].raw] : "";
          const hasAnyNamed = extractedEntries.some((e) => e.normNick || e.baseNormNick);
          if (firstTargetMapped) {
            extractedUrl = firstTargetMapped;
          } else if (!extractedUrl && (isMultiTarget || !hasAnyNamed)) {
            extractedUrl = extractedEntries[0].url;
          }
          persistCapturedResult();
          if (!isMultiTarget) {
            if (!hasAnyNamed || firstTargetMapped) break;
          }
          const matchedAll = Object.keys(postUrlsByAccount).length >= targetSpecs.length;
          if (matchedAll) break;
          const bodyTextNow = String((document.body && (document.body.innerText || document.body.textContent)) || "");
          const stillLoading = !!document.querySelector('.publish_model_loading, .post_footer_btn.n-button--loading, .n-button--loading, .n-base-loading')
            || /(?:正在发布|发布中|发送中)/.test(bodyTextNow);
          if (!stillLoading) {
            if (extractedEntries.length === lastEntriesCount) {
              multiSettlePolls++;
              // 多账号部分结果先返回时留足 10 秒等待剩余账号渲染完成，避免提前截断关闭弹窗漏掉后续账号
              if (multiSettlePolls >= 20) break;
            } else {
              multiSettlePolls = 0;
            }
          } else {
            multiSettlePolls = 0;
          }
          lastEntriesCount = extractedEntries.length;
        }

        // 4. 检查当前弹窗文本与中间风险确认按钮
        const isResultState = () => {
          const html = (document.body && document.body.innerHTML) || "";
          const text = (document.body && document.body.innerText) || "";
          return (
            html.includes("publish_model") ||
            text.includes("复制全部链接") ||
            text.includes("复制全部账号/链接") ||
            text.includes("复制链接") ||
            (text.includes("发布成功") && text.includes("weibo.com"))
          );
        };
        const resultPresent = isResultState();

        const modals = Array.from(
          document.querySelectorAll('.publish_model, .n-dialog, .n-modal, [role="dialog"], .modal, div[class*="dialog"]')
        ).filter((m) => !m.classList?.contains?.("craw") && !m.closest?.(".craw"));
        const visibleModals = modals.filter(isVisible);
        let clickedConfirmThisPoll = false;

        for (const modal of modals) {
          const modalText = modal.innerText || modal.textContent || "";
          const modalVisible = isVisible(modal);
          if (modalVisible && (!extractedUrl || (isMultiTarget && Object.keys(postUrlsByAccount).length < targetSpecs.length))) {
            const modalUrl = /发布成功|复制/.test(modalText) ? extractWeiboPostUrl(modalText) : "";
            if (modalUrl && !previousUrls.has(modalUrl)) {
              const parsedModalEntries = parseMultiLinkEntriesFromText(modalText);
              if (parsedModalEntries.length > 0) {
                extractedEntries = mergeCollectedEntries(extractedEntries, parsedModalEntries);
                postUrlsByAccount = mapEntriesToTargets(extractedEntries);
                const mappedFirst = targetSpecs[0]?.raw ? postUrlsByAccount[targetSpecs[0].raw] : "";
                const modalHasNamed = extractedEntries.some((e) => e.normNick || e.baseNormNick);
                if (mappedFirst) {
                  extractedUrl = mappedFirst;
                } else if (!extractedUrl && (isMultiTarget || !modalHasNamed)) {
                  extractedUrl = parsedModalEntries[0].url;
                }
              } else if (!extractedUrl) {
                extractedUrl = modalUrl;
              }
              persistCapturedResult();
              if ((!isMultiTarget && extractedUrl) || Object.keys(postUrlsByAccount).length >= targetSpecs.length) break;
            }
          }

          const isNestedModal = visibleModals.some((other) => other !== modal && typeof other.contains === "function" && other.contains(modal));
          if (modalVisible && !clickedConfirmThisPoll && !isNestedModal && !clickedConfirmModals.has(modal) &&
              !modal.closest?.(".publish_model") && !resultPresent && !modalText.includes("复制") &&
              !(task.__syncJobId && window.__weiboSyncCancelledJobs?.[task.__syncJobId])) {
            const modalErrorRe = /失败|敏感|上限|频繁|违规|过期|错误|拦截|无权|异常|禁止|拒绝/;
            const allowRiskConfirmRe = /确认发布|是否发布|确定发布|继续发布|仍要发布|确认发送|是否发送|确定发送|继续发送|仍要发送|是否继续(?:发布|发送)?|点击[【\[“"' ]*(?:确认|确定)[】\]”"' ]*继续/;
            const hardBlockModalRe = /禁止继续|无法继续|不可继续|不允许继续|已拦截/;
            if (modalErrorRe.test(modalText) && (!allowRiskConfirmRe.test(modalText) || hardBlockModalRe.test(modalText))) {
              lastPlatformNotice = modalText.replace(/\s+/g, " ").trim().slice(0, 140);
            } else {
              const modalBtns = Array.from(modal.querySelectorAll('button, .n-button, [role="button"]')).filter(isVisible);
              for (const btn of modalBtns) {
                const bTxt = (btn.innerText || btn.textContent || "").replace(/\s+/g, "").trim();
                if (!intermediateConfirmKeywords.some((kw) => bTxt === kw)) continue;
                if (
                  btn.disabled ||
                  btn.getAttribute?.("aria-disabled") === "true" ||
                  btn.classList?.contains("n-button--loading") ||
                  clickedConfirmBtns.has(btn)
                ) {
                  continue;
                }
                const sig = `${modalText.replace(/\s+/g, " ").trim().slice(0, 80)}::${bTxt}`;
                if (clickedConfirmSignatures.has(sig)) continue;
                clickedConfirmBtns.add(btn);
                clickedConfirmModals.add(modal);
                clickedConfirmSignatures.add(sig);
                if (window.__weiboSyncSubmission) {
                  window.__weiboSyncSubmission.clickedConfirmSigs = Array.from(clickedConfirmSignatures);
                }
                btn.click();
                clickedConfirmThisPoll = true;
                await new Promise((r) => setTimeout(r, 400));
                break;
              }
            }
          }
        }

        if (!isMultiTarget && extractedUrl && (!extractedEntries.some((e) => e.normNick || e.baseNormNick) || (targetSpecs[0]?.raw && postUrlsByAccount[targetSpecs[0].raw]))) break;
        if (isMultiTarget && Object.keys(postUrlsByAccount).length >= targetSpecs.length) break;

        const loadingPollEl = document.querySelector('.publish_model_loading, .post_footer_btn.n-button--loading, .n-button--loading, .n-base-loading');
        if (poll >= maxPostPolls - 5 && maxPostPolls < 150 && loadingPollEl) {
          maxPostPolls = Math.min(maxPostPolls + 15, 150);
          postPollBudgetMs = Math.min(postPollBudgetMs + 10000, 75000);
        } else if (loadingPollEl && postPollBudgetMs < 75000 && monoNow() - postPollStart >= postPollBudgetMs - 3000) {
          postPollBudgetMs = Math.min(postPollBudgetMs + 10000, 75000);
        }
      }

      __t.pollLinkMs = Math.max(0, wallNow() - __tPollStart);
      if (!isMultiTarget && targetSpecs.length === 1 && extractedEntries.some((entry) => entry.normNick) && !postUrlsByAccount[targetSpecs[0].raw]) {
        extractedUrl = "";
      }
      const resolvedAccountMapOut = Object.keys(resolvedAccountMap).length ? resolvedAccountMap : undefined;
      if (!extractedUrl) {
        return {
          ok: false,
          submitted: true,
          resolvedAccountMap: resolvedAccountMapOut,
          timings: { ...__t, totalMs: Math.max(0, wallNow() - __t.start) },
          error: `已触发发布动作，但在 35 秒内未捕获到回执微博链接${lastPlatformNotice ? `（页面提示：${lastPlatformNotice}）` : ""}，请检查发稿中台弹窗提示（如频繁发送风控或敏感词提示）`,
        };
      }

      // 关键修复：先持久化本次已捕获的回执，再关闭结果弹窗并立即返回（不额外死等 250ms），避免中台关闭弹窗触发 #/post?t=... 刷新时吞掉刚取到的链接！
      persistCapturedResult();
      const __tCloseStart = wallNow();
      try {
        const rawResultModals = Array.from(document.querySelectorAll('.n-dialog, .n-modal, [role="dialog"], .n-modal-container'))
          .filter(isVisible);
        const resultModals = rawResultModals.filter(
          (m) => !rawResultModals.some((other) => other !== m && typeof other.contains === "function" && other.contains(m))
        );
        for (const m of resultModals) {
          const closeBtns = Array.from(m.querySelectorAll('.n-dialog__close, .n-base-close, .n-modal-close, [aria-label="close"], button, .n-button'))
            .filter(isVisible);
          const preferredClose = closeBtns.find((btn) =>
            btn.classList?.contains("n-dialog__close") ||
            btn.classList?.contains("n-base-close") ||
            btn.classList?.contains("n-modal-close") ||
            btn.getAttribute?.("aria-label") === "close" ||
            ["关闭", "取消", "知道了", "完成"].includes((btn.innerText || btn.textContent || "").replace(/\s+/g, "").trim())
          );
          if (preferredClose) {
            preferredClose.click?.();
            continue;
          }
          const fallbackOk = closeBtns.find((btn) =>
            ["确定", "确认"].includes((btn.innerText || btn.textContent || "").replace(/\s+/g, "").trim()) &&
            /发布成功|复制|publish_model/.test(`${m.className || ""} ${m.innerText || m.textContent || ""}`)
          );
          fallbackOk?.click?.();
        }
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
      } catch (_) {}
      __t.closeModalMs = Math.max(0, wallNow() - __tCloseStart);

      markPostStage("done");
      return {
        ok: true,
        postUrl: extractedUrl,
        postUrlsByAccount,
        postEntries: extractedEntries,
        resolvedAccountMap: resolvedAccountMapOut,
        dryRun: false,
        submitted: true,
        accountMatched,
        imageCount: uploadedImageCount,
        timings: { ...__t, totalMs: Math.max(0, wallNow() - __t.start) },
      };
    } finally {
      document.removeEventListener("copy", onCopyCapture, true);
      if (originalClipboardWrite && navigator.clipboard.writeText === clipboardHook) {
        navigator.clipboard.writeText = originalClipboardWrite;
      }
    }
  } catch (e) {
    return { ok: false, submitted, error: String(e.message || e) };
  }
}

// ─────────────────────────────────────────────────────────────
// 直通函数 2B：微博主站首页 (weibo.com) 原生投票发布引擎 (100% 对齐 server.py:7716-8179 & 9052-9184)
// ─────────────────────────────────────────────────────────────
async function directPostPollToWeiboHome(task, isDryRun) {
  try {
    const href = String(window.location.href || "").toLowerCase();
    const bodyTxt = String((document.body && document.body.innerText) || "");
    if (
      href.includes("passport.weibo.com") ||
      href.includes("login.php") ||
      href.includes("visitor/visitor") ||
      bodyTxt.includes("扫码登录") ||
      bodyTxt.includes("立即登录")
    ) {
      return {
        ok: false,
        needLogin: true,
        error: "微博主站当前未登录，请在新弹出的微博首页完成扫码/登录后重试！",
      };
    }

    const content = (task.content || "").trim();
    const poll = task.poll || {};
    const pollTitle = (poll.title || "参与投票").trim();
    const pollOptions = Array.isArray(poll.options) ? poll.options.map((o) => String(o || "").trim()).filter(Boolean) : [];
    if (!content) return { ok: false, error: "投票发博正文为空" };
    if (pollOptions.length < 2) return { ok: false, error: "投票选项不足 2 个，无法创建投票" };

    const isVisible = (el) => {
      if (!el) return false;
      try {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style && style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
      } catch (_) {
        return true;
      }
    };

    const textOf = (el) => ((el && (el.innerText || el.textContent)) || "").replace(/\s+/g, " ").trim();

    const fireMouse = (el) => {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const init = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
      if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerdown", init));
      el.dispatchEvent(new MouseEvent("mousedown", init));
      if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerup", init));
      el.dispatchEvent(new MouseEvent("mouseup", init));
      el.dispatchEvent(new MouseEvent("click", init));
    };

    const setNativeValue = (el, val) => {
      el.focus();
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };

    // 1. 定位微博首页发布框（最多等待 10 秒）
    const editorSelectors = [
      'textarea[placeholder*="有什么新鲜事想分享给大家"]',
      'textarea[placeholder*="新鲜事"]',
      'textarea._input_1rzr8_8',
      '[contenteditable="true"][role="textbox"]',
      '[node-type="publishTextArea"]',
    ];
    const findEditor = () => {
      for (const sel of editorSelectors) {
        const list = Array.from(document.querySelectorAll(sel)).filter(isVisible);
        if (list.length > 0) return list[0];
      }
      return null;
    };

    let editor = null;
    for (let i = 0; i < 20; i++) {
      editor = findEditor();
      if (editor) break;
      // 若处于折叠状态，尝试点击“发微博/写微博”按钮展开
      const btns = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(isVisible);
      for (const b of btns) {
        const t = textOf(b);
        if (t === "发微博" || t === "写微博") {
          fireMouse(b);
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    if (!editor) {
      return { ok: false, error: "未能在微博首页找到发布输入框，请确认当前账号处于正常首页态" };
    }

    // 2. 填入正文内容
    setNativeValue(editor, content);
    await new Promise((r) => setTimeout(r, 400));

    // 3. 点击“更多” -> “投票”打开投票设置弹窗 (100% 对齐 server.py:7772-7898)
    const findVisiblePollModal = () => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .woo-modal-main, .woo-dialog-main, .n-modal'));
      return dialogs.find((d) => isVisible(d) && (textOf(d).includes("投票") || textOf(d).includes("截止时间"))) || null;
    };

    const clickScopedPollEntry = () => {
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], span, div, li, a'));
      for (const node of nodes) {
        if (!isVisible(node) || textOf(node) !== "投票") continue;
        let ownerMenu = null;
        let parent = node.parentElement;
        for (let depth = 0; parent && depth < 8; depth++, parent = parent.parentElement) {
          const txt = textOf(parent);
          if (txt.includes("头条文章") && txt.includes("投票") && txt.includes("直播")) {
            ownerMenu = parent;
            break;
          }
        }
        if (!ownerMenu) continue;
        fireMouse(node);
        return true;
      }
      return false;
    };

    const clickMoreEntry = () => {
      const toolbarHints = ["表情", "图片", "视频", "话题", "公开", "发送"];
      const inToolbar = (el) => {
        let parent = el.parentElement;
        for (let depth = 0; parent && depth < 10; depth++, parent = parent.parentElement) {
          const txt = textOf(parent);
          if (toolbarHints.filter((h) => txt.includes(h)).length >= 3) return true;
        }
        return false;
      };
      const editorBottom = editor?.getBoundingClientRect ? editor.getBoundingClientRect().bottom : 450;
      const maxMoreY = Math.max(450, editorBottom + 220);
      const nodes = Array.from(document.querySelectorAll('.woo-pop-ctrl, button, [role="button"], span, div, li, a'));
      for (const node of nodes) {
        if (!isVisible(node) || textOf(node) !== "更多") continue;
        if (!inToolbar(node)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.y > maxMoreY) continue;
        const target = node.querySelector("svg") || node.closest(".woo-pop-ctrl") || node;
        fireMouse(target);
        return true;
      }
      return false;
    };

    let pollModal = findVisiblePollModal();
    if (!pollModal) {
      if (!clickScopedPollEntry()) {
        clickMoreEntry();
        for (let w = 0; w < 15; w++) {
          await new Promise((r) => setTimeout(r, 200));
          if (clickScopedPollEntry()) break;
        }
      }
      for (let w = 0; w < 20; w++) {
        await new Promise((r) => setTimeout(r, 250));
        pollModal = findVisiblePollModal();
        if (pollModal) break;
      }
    }

    if (!pollModal) {
      return { ok: false, error: "未能在微博首页发博工具栏中打开【投票】弹窗" };
    }

    // 4. 填入投票标题与选项 (对齐 server.py:7992-8105)
    // 智能推导防兜底：若标题为空或泛指“参与投票”，立即从正文中截取问句作为真实标题
    let finalTitle = pollTitle;
    if (!finalTitle || finalTitle === "参与投票" || finalTitle.includes("微博投票")) {
      const qMatch = content.match(/([^。！？!?\n#]+[？?])/);
      if (qMatch && qMatch[1]) {
        finalTitle = qMatch[1].trim();
      }
    }

    let titleInput = pollModal.querySelector(
      'input[placeholder*="填写标题"], textarea[placeholder*="填写标题"], input[placeholder*="标题"], textarea[placeholder*="标题"], input[placeholder*="问题"], textarea[placeholder*="问题"]'
    );
    if (!titleInput) {
      // 兜底：选出弹窗内第一个可见的、非日期且非选项的输入框
      const allTextInputs = Array.from(pollModal.querySelectorAll('input, textarea')).filter((el) => {
        if (!isVisible(el)) return false;
        const ph = (el.getAttribute("placeholder") || "").trim();
        const tp = (el.getAttribute("type") || "").toLowerCase();
        if (["date", "time", "datetime-local", "hidden", "radio", "checkbox", "file"].includes(tp)) return false;
        return !ph.includes("选项") && !ph.includes("日期") && !ph.includes("时间");
      });
      if (allTextInputs.length > 0) titleInput = allTextInputs[0];
    }

    if (!titleInput) {
      return { ok: false, error: "投票弹窗已打开，但未找到投票标题输入框" };
    }

    setNativeValue(titleInput, finalTitle);
    titleInput.dispatchEvent(new Event("blur", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));

    // 辅助函数：精准寻找弹窗最内层的目标按钮/标签，绝不误中弹窗外层大容器 div！
    const findInnerClickable = (root, keyword, exact = false) => {
      const candidates = Array.from(root.querySelectorAll('button, [role="button"], a, span, div, label')).filter((el) => {
        if (!isVisible(el)) return false;
        const t = textOf(el);
        if (!t || t.length > 20) return false; // 过滤掉整块大容器
        return exact ? t === keyword : t.includes(keyword);
      });
      candidates.sort((a, b) => {
        const tagRank = (n) => (n.tagName === "BUTTON" ? 0 : (n.children.length === 0 ? 1 : 2));
        return tagRank(a) - tagRank(b) || textOf(a).length - textOf(b).length;
      });
      return candidates[0] || null;
    };

    // 确保选项模式为“文字”
    const textTab = findInnerClickable(pollModal, "文字", true);
    if (textTab) {
      fireMouse(textTab);
      await new Promise((r) => setTimeout(r, 200));
    }

    const getVisibleOptionInputs = () => {
      const candidates = Array.from(pollModal.querySelectorAll('input, textarea, .n-input__input-el')).filter((inp) => {
        if (!isVisible(inp) || inp === titleInput) return false;
        if (inp.readOnly === true || inp.disabled === true || inp.hasAttribute?.("readonly")) return false;
        const ph = (inp.getAttribute("placeholder") || "").trim();
        const aria = (inp.getAttribute("aria-label") || "").trim();
        const tp = (inp.getAttribute("type") || "").toLowerCase();
        const probe = `${ph} ${aria}`;
        if (["date", "time", "datetime-local", "hidden", "radio", "checkbox", "file"].includes(tp)) return false;
        if (probe.includes("标题") || probe.includes("日期") || probe.includes("时间") || probe.includes("请选择")) return false;
        return true;
      });
      const strict = candidates.filter((inp) => {
        const ph = (inp.getAttribute("placeholder") || "").trim();
        const aria = (inp.getAttribute("aria-label") || "").trim();
        const maxLen = inp.getAttribute("maxlength") || "";
        const probe = `${ph} ${aria}`;
        return maxLen === "24" || probe.includes("选项") || probe.toLowerCase().includes("option");
      });
      if (strict.length > 0) return strict;
      return candidates.filter((inp) => {
        const ph = (inp.getAttribute("placeholder") || "").trim();
        return !ph || ph.includes("请输入");
      });
    };

    const wantedCount = Math.min(Math.max(pollOptions.length, 2), 20);
    for (let addAttempt = 0; addAttempt < 18; addAttempt++) {
      const currentInputs = getVisibleOptionInputs();
      if (currentInputs.length >= wantedCount) break;

      const addBtn = findInnerClickable(pollModal, "添加选项", false);
      if (!addBtn) break;

      addBtn.scrollIntoView?.({ block: "center" });
      fireMouse(addBtn);

      // 等待新输入框渲染出来 (最多等 1.2 秒)
      for (let waitAdd = 0; waitAdd < 6; waitAdd++) {
        await new Promise((r) => setTimeout(r, 200));
        if (getVisibleOptionInputs().length > currentInputs.length) break;
      }
    }

    const optionInputs = getVisibleOptionInputs();
    if (optionInputs.length === 0) {
      return { ok: false, error: "未能在投票弹窗中找到任何投票选项输入框" };
    }

    if (optionInputs.length < wantedCount) {
      return { ok: false, error: `投票选项装配不完整：需要 ${wantedCount} 项，当前仅 ${optionInputs.length} 个输入框` };
    }
    const fillCount = wantedCount;
    for (let idx = 0; idx < fillCount; idx++) {
      setNativeValue(optionInputs[idx], pollOptions[idx]);
      await new Promise((r) => setTimeout(r, 120));
    }

    // 4.5 设置投票截止时间（默认 30 天 -> "一个月"，对齐 server.py:15533-15755 多通道触发 + 全局查找 + 键盘兜底）
    const pollDays = Number(task.poll?.days || 30);
    const deadlineLabels =
      pollDays >= 28 ? ["一个月", "30天"]
      : pollDays >= 7 ? ["七天", "7天", "一周"]
      : pollDays >= 3 ? ["三天", "3天"]
      : ["一天", "1天"];

    const findDeadlineTrigger = () => {
      const ms = pollModal.querySelector(".multiselect__tags, .multiselect__select, .multiselect");
      if (ms && isVisible(ms)) return ms;
      const curDayKeys = ["一天", "1天", "三天", "3天", "七天", "7天", "一个月", "30天"];
      const candidates = Array.from(pollModal.querySelectorAll('button, [role="button"], [role="combobox"], div, span')).filter((el) => {
        if (!isVisible(el)) return false;
        if (el.closest?.(".multiselect__content-wrapper, .multiselect__content, [role='listbox']")) return false;
        const t = textOf(el);
        return curDayKeys.includes(t);
      });
      candidates.sort((a, b) => a.children.length - b.children.length);
      return candidates[0] || null;
    };

    const isDeadlineConfirmed = () => {
      const singles = Array.from(document.querySelectorAll(".multiselect__single"));
      if (singles.some((node) => isVisible(node) && deadlineLabels.some((lbl) => textOf(node) === lbl || textOf(node).includes(lbl)))) {
        return true;
      }
      const triggerNow = findDeadlineTrigger();
      if (triggerNow) {
        const t = textOf(triggerNow);
        if (deadlineLabels.some((lbl) => t === lbl || t.includes(lbl))) return true;
      }
      return false;
    };

    let deadlineWarning = "";
    const deadlineTrigger = findDeadlineTrigger();
    if (deadlineTrigger && !isDeadlineConfirmed()) {
      const openTrigger = () => {
        deadlineTrigger.scrollIntoView?.({ block: "center" });
        deadlineTrigger.focus?.();
        const msRoot = deadlineTrigger.closest?.(".multiselect") || deadlineTrigger;
        msRoot.focus?.();
        fireMouse(deadlineTrigger);
      };

      openTrigger();

      // 轮询等待下拉项在 pollModal 或 document.body 浮层中展开（最多等 1.5 秒）
      let picked = false;
      for (let waitOpt = 0; waitOpt < 6 && !picked; waitOpt++) {
        await new Promise((r) => setTimeout(r, 250));
        const optNodes = Array.from(
          document.querySelectorAll('.multiselect__option, .multiselect__element [role="option"], .multiselect__content li, [role="option"], .woo-pop-item-main')
        );
        let targetOpt = optNodes.find((node) => {
          if (!isVisible(node)) return false;
          const t = textOf(node);
          return deadlineLabels.some((lbl) => t === lbl || t.includes(lbl));
        });

        // 兜底：若非标准 multiselect 类名，在弹窗或全局浮层找叶子文本节点
        if (!targetOpt) {
          const leafCandidates = Array.from(document.querySelectorAll('li, div, span, a, button')).filter((node) => {
            if (!isVisible(node) || node === deadlineTrigger || deadlineTrigger.contains?.(node)) return false;
            const t = textOf(node);
            if (!t || t.length > 10) return false;
            return deadlineLabels.some((lbl) => t === lbl);
          });
          leafCandidates.sort((a, b) => a.children.length - b.children.length);
          targetOpt = leafCandidates[0] || null;
        }

        if (targetOpt) {
          targetOpt.scrollIntoView?.({ block: "center" });
          const rect = targetOpt.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const pointEl = (typeof document.elementFromPoint === "function" ? document.elementFromPoint(cx, cy) : null) || targetOpt;
          const clickTarget = pointEl.closest?.('.multiselect__option, .multiselect__element, li, [role="option"]') || targetOpt;
          fireMouse(clickTarget);
          picked = true;
        }
      }

      for (let waitConfirm = 0; waitConfirm < 8; waitConfirm++) {
        await new Promise((r) => setTimeout(r, 150));
        if (isDeadlineConfirmed()) break;
      }

      // 键盘导航兜底（针对仅响应 ArrowDown + Enter 的 Vue-Multiselect 实例）
      if (!isDeadlineConfirmed()) {
        openTrigger();
        await new Promise((r) => setTimeout(r, 250));
        const kbTarget = pollModal.querySelector(".multiselect__input, .multiselect") || deadlineTrigger;
        kbTarget.focus?.();
        const keyInit = (key) => ({ key, code: key, keyCode: key === "Enter" ? 13 : 40, which: key === "Enter" ? 13 : 40, bubbles: true, cancelable: true });
        const steps = pollDays >= 28 ? 3 : pollDays >= 7 ? 2 : 1;
        for (let s = 0; s < steps; s++) {
          kbTarget.dispatchEvent(new KeyboardEvent("keydown", keyInit("ArrowDown")));
          await new Promise((r) => setTimeout(r, 100));
        }
        kbTarget.dispatchEvent(new KeyboardEvent("keydown", keyInit("Enter")));
        await new Promise((r) => setTimeout(r, 300));
      }

      if (!isDeadlineConfirmed()) {
        deadlineWarning = `未能自动将截止时间切换为【${deadlineLabels[0]}】，请人工核对`;
      }
    }

    // 5. 点击“完成”生成投票卡片并关闭弹窗
    const doneBtn = findInnerClickable(pollModal, "完成", true) || findInnerClickable(pollModal, "确定", true);
    if (!doneBtn) {
      return { ok: false, error: "未在投票弹窗中找到【完成】按钮" };
    }
    fireMouse(doneBtn);

    let modalClosed = false;
    for (let w = 0; w < 20; w++) {
      await new Promise((r) => setTimeout(r, 250));
      if (!findVisiblePollModal()) {
        modalClosed = true;
        break;
      }
    }

    if (!modalClosed) {
      return { ok: false, error: "点击【完成】后投票弹窗未正常关闭，请检查标题或选项是否超出字数限制" };
    }

    // 6. 投票卡片装配完毕 (停在发布页等待人工核对后手动发布，不向页面插入悬浮提示横幅，也不自动发送)
    const hasImages = Array.isArray(task.imgUrls) && task.imgUrls.length > 0;
    const staleBanner = document.getElementById("__poll_prepared_banner__");
    if (staleBanner) staleBanner.remove();

    // 绝不查找【发送】按钮，绝不点击发送！保留页面让用户手动发布！
    return {
      ok: true,
      postUrl: "",
      preparedOnly: true,
      dryRun: isDryRun,
      pollAttached: true,
      manualImagesRequired: hasImages,
      imageCount: hasImages ? task.imgUrls.length : 0,
      deadlineWarning,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// ─────────────────────────────────────────────────────────────
// 直通函数 3：云文档单元格链接回写 (直接注入到腾讯文档/钉钉页面运行)
// ─────────────────────────────────────────────────────────────
async function directWriteCellToDoc(cellAddr, linkValue, targetSheetId, snapshot) {
  try {
    if (!cellAddr || !linkValue) return { ok: false, error: "缺少回写单元格或链接" };

    const normAddr = String(cellAddr).trim().toUpperCase();
    if (!/^[A-Z]+[1-9][0-9]*$/.test(normAddr)) return { ok: false, error: "无效的回写单元格地址" };
    linkValue = String(linkValue).replace(/\r\n?/g, "\n").trim();
    const colMatch = normAddr.match(/^[A-Z]+/);
    const rowMatch = normAddr.match(/[0-9]+$/);
    const targetRow1 = rowMatch ? parseInt(rowMatch[0], 10) : 0;
    const targetRow0 = targetRow1 - 1;
    let targetCol0 = -1;
    if (colMatch) {
      const letters = colMatch[0];
      let colNum = 0;
      for (let i = 0; i < letters.length; i++) {
        colNum = colNum * 26 + (letters.charCodeAt(i) - 64);
      }
      targetCol0 = colNum - 1;
    }

    // ── Tier 1: 腾讯文档原生协同运行时 (SpreadsheetApp.behaviorApi) ──
    let app = window.SpreadsheetApp;
    let wb = app && app.workbook;
    let tools = app && app.e2eTools;
    let list = (wb && wb.worksheetManager && wb.worksheetManager.sheetList) || [];
    if (typeof document !== "undefined" && !(app && wb && tools && list.length && app.behaviorApi && app.behaviorApi.cellApi)) {
      for (let waitIdx = 0; waitIdx < 10; waitIdx++) {
        await new Promise((r) => setTimeout(r, 400));
        app = window.SpreadsheetApp;
        wb = app && app.workbook;
        tools = app && app.e2eTools;
        list = (wb && wb.worksheetManager && wb.worksheetManager.sheetList) || [];
        if (app && wb && tools && list.length && app.behaviorApi && app.behaviorApi.cellApi) break;
      }
    }

    if (!Number.isSafeInteger(targetRow0) || !Number.isSafeInteger(targetCol0)) {
      return { ok: false, error: "单元格地址超出支持范围" };
    }
    if (wb && tools && list.length && targetRow0 >= 0 && targetCol0 >= 0) {
      if (targetSheetId && !list.some((s) => s.getSheetId && s.getSheetId() === targetSheetId)) {
        return { ok: false, error: `未找到指定回写子表 [${targetSheetId}]，已阻断写入` };
      }
      let targetSheet = null;
      if (targetSheetId) {
        targetSheet = list.find((s) => s.getSheetId && s.getSheetId() === targetSheetId);
      }
      if (!targetSheet) {
        targetSheet = list.find((s) => s.getIsInitialized && s.getIsInitialized()) || list[0];
      }

      if (targetSheet && app.behaviorApi && app.behaviorApi.cellApi) {
        const isReadOnly = Boolean(
          (typeof wb.isReadOnly === "function" && wb.isReadOnly()) ||
          (typeof wb.getIsReadOnly === "function" && wb.getIsReadOnly()) ||
          (typeof targetSheet.isReadOnly === "function" && targetSheet.isReadOnly()) ||
          wb.readOnly === true ||
          app.readOnly === true
        );
        if (isReadOnly) {
          return { ok: false, error: "当前文档处于只读/无编辑权限状态，已阻断写回" };
        }
        const sid = targetSheet.getSheetId();
        // 快照必须来自扫描时的同一子表和行；旧回执缺少列信息时只能人工核对补写。
        if (!snapshot || !snapshot.sheetId || snapshot.sheetId !== sid ||
            snapshot.row !== targetRow1 || snapshot.linkCol !== targetCol0 ||
            !Number.isInteger(snapshot.contentCol) || snapshot.contentCol < 0 ||
            !Number.isInteger(snapshot.accountCol) || snapshot.accountCol < 0 ||
            !Number.isInteger(snapshot.headerRow) || snapshot.headerRow < 1 || snapshot.headerRow >= targetRow1 ||
            new Set([snapshot.contentCol, snapshot.accountCol, snapshot.linkCol]).size !== 3 ||
            typeof snapshot.content !== "string" || !snapshot.content.trim() ||
            typeof snapshot.account !== "string" || !snapshot.account.trim() || snapshot.link !== "") {
          return { ok: false, error: "缺少完整的文档行快照，已阻断自动写回；请核对回执后手动补写，勿重新发布" };
        }
        const readCell = (row, col) => {
          const cell = targetSheet.getCellDataAtPosition(row, col);
          const text = String(tools.getCellEditValue(wb, row, col, sid, cell) ?? "").trim();
          return { cell, text };
        };
        let pre;
        try {
          const content = readCell(targetRow0, snapshot.contentCol).text;
          let account = "";
          for (let r = targetRow0; r >= snapshot.headerRow; r--) {
            account = readCell(r, snapshot.accountCol).text;
            if (account) break;
          }
          pre = readCell(targetRow0, targetCol0);
          const hrefs = pre.cell && pre.cell.getCellHyperlinksInfo
            ? (pre.cell.getCellHyperlinksInfo()?.hyperlinksInfo || []).map((item) => String(item?.hyperlink?.url || "").trim()).filter(Boolean)
            : [];
          if (content !== snapshot.content.trim() || account !== snapshot.account.trim()) {
            return { ok: false, error: "文档行正文或账号与任务快照不一致，已阻断写回；请核对回执后手动补写，勿重新发布" };
          }
          const normCellText = (s) => String(s || "").replace(/\r\n?/g, "\n").trim();
          const expectedUrls = new Set(linkValue.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
          const preNormText = normCellText(pre.text);
          const preLines = preNormText ? preNormText.split("\n").map((s) => s.trim()).filter(Boolean) : [];
          const preTextAllExpected = preLines.length > 0 && preLines.every((line) => expectedUrls.has(line));
          const hrefsAllExpected = hrefs.length > 0 && hrefs.every((href) => expectedUrls.has(href));
          const allExpectedInHrefs = expectedUrls.size > 0 && hrefsAllExpected && Array.from(expectedUrls).every((u) => hrefs.includes(u));
          if (hrefs.some((href) => !expectedUrls.has(href))) {
            return { ok: false, error: "回写单元格已有不同内容或链接，已阻断覆盖；请人工核对回执" };
          }
          if (preNormText === linkValue || allExpectedInHrefs) {
            return { ok: true, provider: "SpreadsheetApp.behaviorApi", cell: cellAddr, verified: linkValue, idempotent: true };
          }
          const hasUnexpectedText = Boolean(preNormText) && !preTextAllExpected;
          if (hasUnexpectedText) {
            return { ok: false, error: "回写单元格已有不同内容或链接，已阻断覆盖；请人工核对回执" };
          }
        } catch (readErr) {
          return { ok: false, error: `读取文档行快照失败，已阻断写回: ${readErr.message || readErr}` };
        }

        const uuid = (typeof crypto !== "undefined" && crypto.randomUUID)
          ? crypto.randomUUID()
          : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
              const rnd = (Math.random() * 16) | 0;
              return (ch === "x" ? rnd : (rnd & 0x3) | 0x8).toString(16);
            });

        const linkLines = linkValue.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const isUrl = linkLines.length > 0 && linkLines.every((line) => /^https?:\/\//i.test(line));
        const payload = {
          sheetId: sid,
          rowIndex: targetRow0,
          colIndex: targetCol0,
          text: linkValue,
          isTextChanged: true,
          userEnterValue: linkValue,
          isChanged: true,
          needSecondParseArr: [],
          selectedRangeSnapshot: [
            {
              sheetId: sid,
              startRowIndex: targetRow0,
              startColIndex: targetCol0,
              endRowIndex: targetRow0,
              endColIndex: targetCol0,
            },
          ],
          activePositionSnapshot: {
            sheetId: sid,
            rowIndex: targetRow0,
            colIndex: targetCol0,
          },
        };

        if (isUrl) {
          payload.richString = {
            r: linkLines.map((line, idx) => ({
              rPr: {
                egRPrElt: [
                  {
                    b: false,
                    i: false,
                    strike: false,
                    color: {
                      rgb: "FF175CEB",
                      key: "{-#175ceb---}",
                      rgba: { red: 23, green: 92, blue: 235, alpha: 1 },
                    },
                    sz: 10,
                    u: 1,
                  },
                ],
              },
              t: idx < linkLines.length - 1 ? `${line}\n` : line,
              type: 1,
              hyperlink: {
                url: line,
                type: 1,
                displayType: 1,
                linkId: idx === 0 ? uuid : `${uuid}_${idx}`,
              },
            })),
          };
          payload.isRichStringChanged = true;
        }

        let writeApiRes;
        try {
          writeApiRes = await app.behaviorApi.cellApi.setSingleValue(payload);
        } catch (writeErr) {
          return { ok: false, error: `原生单元格写回失败: ${writeErr.message || writeErr}` };
        }
        if (writeApiRes === false || (writeApiRes && typeof writeApiRes === "object" && (writeApiRes.ok === false || writeApiRes.success === false))) {
          return { ok: false, error: `原生单元格写回被拒绝: ${writeApiRes?.error || writeApiRes?.message || "请检查编辑权限"}` };
        }

        // 协同表格经常先落盘、后刷新内存。只读一次会把已经写上的链接判失败。
        const normVerified = (s) => String(s || "").replace(/\r\n/g, "\n").trim();
        let verifiedVal = "";
        for (let attempt = 0; attempt < 12; attempt++) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 350 : 550));
          const verifiedCell = targetSheet.getCellDataAtPosition(targetRow0, targetCol0);
          verifiedVal = "";
          try {
            verifiedVal = normVerified(tools.getCellEditValue(wb, targetRow0, targetCol0, sid, verifiedCell));
          } catch (_) {}

          if (verifiedVal !== linkValue && verifiedCell) {
            const altText = normVerified(verifiedCell.formattedValue || verifiedCell.text || verifiedCell.m || "");
            if (altText === linkValue) verifiedVal = altText;
          }

          if (verifiedVal !== linkValue && verifiedCell && verifiedCell.getCellHyperlinksInfo) {
            try {
              const hyperlinks = verifiedCell.getCellHyperlinksInfo();
              const hrefsFound = (hyperlinks?.hyperlinksInfo || [])
                .map((item) => String(item?.hyperlink?.url || "").trim())
                .filter(Boolean);
              if (hrefsFound.join("\n") === linkValue || (linkLines.length === 1 && hrefsFound[0] === linkValue)) {
                verifiedVal = linkValue;
              }
            } catch (_) {}
          }

          if (verifiedVal === linkValue) {
            // 等待文档头部保存状态完成（若页面存在明确保存/权限失败提示则拦截，但不因普通 UI 刷新误判失败）
            if (typeof document !== "undefined" && document.querySelector) {
              const saveWaitStart = Date.now();
              while (Date.now() - saveWaitStart < 2500) {
                const statusEl = document.querySelector('[class*="save-status"], [class*="sync-status"], [data-testid*="save-status"]');
                const statusText = String(statusEl?.textContent || "").trim();
                if (/保存失败|同步失败|无编辑权限|无权限|只读/.test(statusText)) {
                  return { ok: false, error: `文档云端保存异常（${statusText}），请核对权限后手动补写` };
                }
                if (!statusText || !/正在保存|保存中|同步中/.test(statusText)) break;
                await new Promise((r) => setTimeout(r, 250));
              }
            }
            try {
              if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof Event === "function") {
                window.dispatchEvent(new Event("resize"));
              }
            } catch (_) {}
            return {
              ok: true,
              provider: "SpreadsheetApp.behaviorApi",
              cell: cellAddr,
              verified: verifiedVal,
            };
          }
        }
        if (targetSheetId) {
          return {
            ok: false,
            error: `指定子表的原生写回未通过校验（${cellAddr} 读回: "${verifiedVal || "空"}"），已阻断跨表 DOM 兜底`,
          };
        }
      }
    }

    if (targetSheetId) {
      return {
        ok: false,
        runtimePending: true,
        error: "指定子表的原生写回运行时尚未就绪（已阻断跨表 DOM 兜底）",
      };
    }
    return { ok: false, runtimePending: true, error: "未能通过表格运行时确认写回，已阻断公式栏盲写以免覆盖当前选中单元格" };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

// ─────────────────────────────────────────────────────────────
// 对齐 weibo-poster：从 publish_model 的 HTML 取链接，再点复制。不看元素是否可见，也不离开当前页。
async function directCopyPublishPageResult() {
  const nonPostSlugRe = /^(?:profile|follow|fans|home|about|info|manage|myfollow|mygroups|friends|like|likes|album|p|u|n)$/i;
  const extractFirstPublishResultUrl = (text) => {
    const decoded = String(text || "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"");
    for (const m1 of decoded.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/([0-9]{3,})\/([A-Za-z0-9]+)/gi)) {
      if (!nonPostSlugRe.test(m1[2])) return `https://weibo.com/${m1[1]}/${m1[2]}`;
    }
    const m2 = decoded.match(/https?:\/\/(?:www\.)?weibo\.com\/detail\/([0-9A-Za-z]+)/i);
    if (m2) return `https://weibo.com/detail/${m2[1]}`;
    const m3 = decoded.match(/https?:\/\/m\.weibo\.cn\/(?:status|detail)\/([0-9A-Za-z]+)/i);
    if (m3) return `https://m.weibo.cn/status/${m3[1]}`;
    const m4 = decoded.match(/https?:\/\/t\.cn\/([0-9A-Za-z]+)/i);
    if (m4) return `https://t.cn/${m4[1]}`;
    return "";
  };
  const previousUrls = new Set(
    Array.isArray(window.__weiboSyncSubmission?.previousUrls) ? window.__weiboSyncSubmission.previousUrls : []
  );
  const subContentStr = String(window.__weiboSyncSubmission?.content || "");
  if (subContentStr) {
    for (const m1 of subContentStr.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/([0-9]{5,})\/([A-Za-z0-9]+)/gi)) {
      if (!nonPostSlugRe.test(m1[2])) previousUrls.add(`https://weibo.com/${m1[1]}/${m1[2]}`);
    }
    for (const m2 of subContentStr.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/detail\/([0-9A-Za-z]+)/gi)) {
      previousUrls.add(`https://weibo.com/detail/${m2[1]}`);
    }
    for (const m3 of subContentStr.matchAll(/https?:\/\/m\.weibo\.cn\/(?:status|detail)\/([0-9A-Za-z]+)/gi)) {
      previousUrls.add(`https://m.weibo.cn/status/${m3[1]}`);
    }
    for (const m4 of subContentStr.matchAll(/https?:\/\/t\.cn\/([0-9A-Za-z]+)/gi)) {
      previousUrls.add(`https://t.cn/${m4[1]}`);
    }
  }
  const isFreshResultUrl = (url) => Boolean(url && !previousUrls.has(url));
  const normNickKey = (s) => String(s || "").replace(/\s+/g, "").trim().toLowerCase().replace(/[^0-9a-z一-鿿]/g, "");
  const stripParens = (s) => String(s || "").replace(/[（(].*?[）)]/g, "").trim();
  const monoNow = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : 0);
  const copyDlgNoiseRe = /^(?:发布成功|已发布|部分发布成功|发布失败|发送成功|复制全部(?:昵称\/?链接|账号\/?链接)?|复制微博链接|复制链接|复制|查看|打开|链接|详情|成功)$/;
  const parseEntriesFromText = (rawText) => {
    const entries = [];
    if (!rawText) return entries;
    const text = String(rawText);
    const urlRe = /https?:\/\/[^\s"'<>]+/g;
    let match;
    let cursor = 0;
    while ((match = urlRe.exec(text)) !== null) {
      const url = extractFirstPublishResultUrl(match[0]);
      const prefix = text.slice(cursor, match.index);
      cursor = match.index + match[0].length;
      if (!isFreshResultUrl(url)) continue;
      const segments = prefix.split(/[\r\n\t]+/).map((s) => s.trim()).filter(Boolean);
      let nick = "";
      for (let i = segments.length - 1; i >= 0; i--) {
        const s = segments[i]
          .replace(/^(?:复制全部(?:昵称\/?链接|账号\/?链接)?|复制微博链接|复制链接|复制|查看|打开)\s+/g, "")
          .replace(/^\d+[.、)\s]+/, "")
          .replace(/^@+/, "")
          .replace(/[:：\s、,，]+$/g, "")
          .trim();
        if (!s || copyDlgNoiseRe.test(s) || /^\d+$/.test(s) || /^https?:\/\//i.test(s)) continue;
        nick = s;
        break;
      }
      if (!nick) {
        const prevLineIdx = text.slice(0, match.index).trimEnd().split(/[\r\n\t]+/);
        const prevLine = prevLineIdx.length > 1 ? prevLineIdx[prevLineIdx.length - 2] : "";
        const trimmedPrev = prevLine.trim();
        nick = /^https?:\/\//i.test(trimmedPrev) || copyDlgNoiseRe.test(trimmedPrev) ? "" : trimmedPrev;
      }
      nick = nick.replace(/[:：\s、,，]+$/g, "").trim();
      entries.push({ nick, normNick: normNickKey(nick), baseNormNick: normNickKey(stripParens(nick)), url });
    }
    return entries;
  };
  const entriesFromPublishModel = () => {
    const entries = [];
    const seen = new Set();
    const pushEntry = (nick, url) => {
      if (!isFreshResultUrl(url)) return;
      const cleanNick = String(nick || "").replace(/[:：\s]+$/g, "").trim();
      const key = `${normNickKey(cleanNick)}::${url}`;
      if (seen.has(key) || (!cleanNick && entries.some((entry) => entry.url === url))) return;
      seen.add(key);
      entries.push({ nick: cleanNick, normNick: normNickKey(cleanNick), baseNormNick: normNickKey(stripParens(cleanNick)), url });
    };
    for (const item of document.querySelectorAll(".publish_model_item, .weibo-link-item")) {
      const nickEl = item.querySelector(".publish_model_nickname, .nickname");
      const rawNick = nickEl ? (nickEl.innerText || nickEl.textContent || "") : "";
      const linkEl = item.querySelector(".publish_model_link, a.link, .link-wrapper a, a[href], input, .link");
      const rawLink = linkEl ? (linkEl.getAttribute?.("href") || linkEl.href || linkEl.value || linkEl.innerText || linkEl.textContent || "") : (item.innerText || item.textContent || "");
      pushEntry(rawNick, extractFirstPublishResultUrl(rawLink));
    }
    if (window.__clipCaptured) {
      for (const e of parseEntriesFromText(window.__clipCaptured)) {
        pushEntry(e.nick, e.url);
      }
    }
    return entries;
  };
  const urlsFromPublishModel = () => {
    const htmlText = document.documentElement ? document.documentElement.outerHTML : "";
    const modalMatches = [...htmlText.matchAll(/class="[^"]*\bpublish_model\b[^"]*"/g)];
    const scoped = modalMatches.length ? htmlText.slice(modalMatches[modalMatches.length - 1].index) : "";
    const source = scoped || htmlText;
    const found = [];
    const itemPattern = /class="[^"]*\bpublish_model_item\b[^"]*"(?<body>[\s\S]*?)(?=<div[^>]+class="[^"]*\bpublish_model_item\b|$)/g;
    for (const match of source.matchAll(itemPattern)) {
      const body = match.groups?.body || "";
      const linkMatch = body.match(/class="[^"]*\bpublish_model_link\b[^"]*"[^>]*>(?<link>[\s\S]*?)<\/div>/);
      const linkText = String(linkMatch?.groups?.link || body).replace(/<[^>]+>/g, "");
      let url = extractFirstPublishResultUrl(linkText);
      if (!url) {
        const hrefMatch = body.match(/href="(?<href>https?:\/\/[^"]+)"/i);
        if (hrefMatch) url = extractFirstPublishResultUrl(hrefMatch.groups?.href || "");
      }
      if (isFreshResultUrl(url)) found.push(url);
    }
    if (!found.length) {
      for (const node of document.querySelectorAll(".publish_model_link, .publish_model a[href], .publish_model input, .weibo-links-dialog a.link, .weibo-link-item a.link, .n-dialog a[href], .n-modal a[href], [role='dialog'] a[href]")) {
        const inGenericDialog = !node.closest?.(".publish_model, .weibo-links-dialog, .weibo-link-item");
        if (inGenericDialog && !isNodeVisible(node)) continue;
        const url = extractFirstPublishResultUrl(node.getAttribute?.("href") || node.value || node.textContent || "");
        if (isFreshResultUrl(url)) found.push(url);
      }
    }
    return found;
  };
  if (!window.__weiboResultCopyHooked) {
    window.__clipCaptured = window.__clipCaptured || "";
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText = async (text) => {
          window.__clipCaptured = String(text || "");
        };
      }
    } catch (_) {}
    document.addEventListener("copy", (event) => {
      try {
        const clipData = (event.clipboardData && event.clipboardData.getData("text/plain")) || "";
        const selected = window.getSelection ? window.getSelection().toString() : "";
        const text = clipData || selected;
        if (text) window.__clipCaptured = text;
      } catch (_) {}
    }, true);
    window.__weiboResultCopyHooked = true;
  }
  const copyKeywords = ["复制全部昵称/链接", "复制全部昵称链接", "复制全部链接", "复制全部账号/链接", "复制全部", "复制链接"];
  const clickByText = (keywords, dialogOnly) => {
    const nodes = document.querySelectorAll("button, [role='button'], .n-button, .publish_model span, .n-dialog span");
    for (const keyword of keywords) {
      for (const node of nodes) {
        if (!isNodeVisible(node)) continue;
        if (dialogOnly && !node.closest(".publish_model, .n-dialog, .n-modal, [role='dialog']")) continue;
        const text = (node.innerText || node.textContent || "").replace(/\s+/g, "");
        if (text !== keyword && !(text.length <= 20 && text.includes(keyword))) continue;
        try {
          node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
          node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        } catch (_) {}
        node.click();
        return true;
      }
    }
    return false;
  };
  const clickedConfirmBtns = new WeakSet();
  const clickedConfirmModals = new WeakSet();
  const clickedConfirmSigs = new Set(
    Array.isArray(window.__weiboSyncSubmission?.clickedConfirmSigs) ? window.__weiboSyncSubmission.clickedConfirmSigs : []
  );
  const isNodeVisible = (el) => {
    if (!el) return false;
    try {
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) return false;
      if (el.getBoundingClientRect) {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }
      return true;
    } catch (_) {
      return true;
    }
  };
  let maxAttempts = 40;
  const copyStart = monoNow();
  let copyBudgetMs = 28000;
  const expectedBatchCount = Array.isArray(window.__weiboSyncSubmission?.accounts) ? window.__weiboSyncSubmission.accounts.length : 1;
  let lastPartialResult = null;
  let partialSince = 0;
  let partialStableAttempts = 0;
  let lastPartialCount = 0;
  const hasVisibleLoadingNode = () => {
    const sel = ".publish_model_loading, .post_footer_btn.n-button--loading, .n-button--loading, .n-base-loading";
    const list = typeof document.querySelectorAll === "function" ? Array.from(document.querySelectorAll(sel) || []) : [];
    if (list.length > 0) return list.some(isNodeVisible);
    const single = typeof document.querySelector === "function" ? document.querySelector(sel) : null;
    return Boolean(single && isNodeVisible(single));
  };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0 && monoNow() - copyStart >= copyBudgetMs) break;
    const modelEntries = entriesFromPublishModel();
    const modelUrls = urlsFromPublishModel();
    const subResolvedMap = window.__weiboSyncSubmission?.resolvedAccountMap;
    const isMultiBatch = expectedBatchCount > 1;
    const loadingElNow = hasVisibleLoadingNode();
    const readyToReturnMulti = (entries, urlsCount) => {
      if (!isMultiBatch) return true;
      const gotCount = Math.max(new Set(entries.map((e) => e.url).filter(Boolean)).size, urlsCount);
      if (gotCount >= expectedBatchCount) return true;
      if (!partialSince) partialSince = monoNow() || Date.now();
      const nowTick = monoNow() || Date.now();
      if (nowTick - partialSince >= 10000) return true;
      if (!loadingElNow) {
        if (gotCount === lastPartialCount) partialStableAttempts++;
        else partialStableAttempts = 0;
        lastPartialCount = gotCount;
        if (partialStableAttempts >= 6) return true;
      } else {
        partialStableAttempts = 0;
        lastPartialCount = gotCount;
      }
      return false;
    };
    if (modelUrls.length) {
      const candidate = { ok: true, postUrl: modelUrls[0], postEntries: modelEntries, source: "publish_model", resolvedAccountMap: subResolvedMap };
      lastPartialResult = candidate;
      if (readyToReturnMulti(modelEntries, modelUrls.length)) return candidate;
    }
    const copiedAlready = extractFirstPublishResultUrl(window.__clipCaptured);
    if (isFreshResultUrl(copiedAlready)) {
      const parsedClip = parseEntriesFromText(window.__clipCaptured);
      const candidate = { ok: true, postUrl: copiedAlready, postEntries: parsedClip, source: "剪贴板", resolvedAccountMap: subResolvedMap };
      lastPartialResult = candidate;
      if (readyToReturnMulti(parsedClip, parsedClip.length || 1)) return candidate;
    }
    clickByText(copyKeywords, false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const copied = extractFirstPublishResultUrl(window.__clipCaptured);
    if (isFreshResultUrl(copied)) {
      const parsedClip = parseEntriesFromText(window.__clipCaptured);
      const candidate = { ok: true, postUrl: copied, postEntries: parsedClip, source: "复制按钮", resolvedAccountMap: subResolvedMap };
      lastPartialResult = candidate;
      if (readyToReturnMulti(parsedClip, parsedClip.length || 1)) return candidate;
    }

    const dialogsNow = Array.from(document.querySelectorAll(".publish_model, .n-dialog, .n-modal, [role='dialog']"))
      .filter((d) => !d.classList?.contains?.("craw") && !d.closest?.(".craw"));
    try {
      const crawDlg = document.querySelector(".n-dialog.craw");
      if (crawDlg && isNodeVisible(crawDlg)) {
        const cBtn = crawDlg.querySelector(".n-base-close, .n-dialog__close")
          || Array.from(crawDlg.querySelectorAll("button")).find((b) => (b.innerText || "").trim() === "取消");
        cBtn?.click?.();
      }
    } catch (_) {}
    const hasVisibleDlgNow = dialogsNow.some(isNodeVisible);
    const hasLoadingNow = hasVisibleLoadingNode()
      || dialogsNow.some((d) => isNodeVisible(d) && /(?:正在发布|发布中|发送中)/.test(String(d.innerText || d.textContent || "")));
    if (attempt >= maxAttempts - 5 && maxAttempts < 75 && (hasLoadingNow || hasVisibleDlgNow)) {
      maxAttempts = Math.min(maxAttempts + 15, 75);
      copyBudgetMs = Math.min(copyBudgetMs + 7000, 42000);
    } else if ((hasLoadingNow || hasVisibleDlgNow) && copyBudgetMs < 42000 && monoNow() - copyStart >= copyBudgetMs - 2000) {
      copyBudgetMs = Math.min(copyBudgetMs + 7000, 42000);
    }
    const copyJobId = window.__weiboSyncSubmission?.syncJobId || "";
    const copyCancelled = Boolean(copyJobId && window.__weiboSyncCancelledJobs?.[copyJobId]);
    if (!document.querySelector(".publish_model") && !copyCancelled) {
      const visibleDialogsNow = dialogsNow.filter(isNodeVisible);
      const outerDialogsNow = visibleDialogsNow.filter(
        (d) => !visibleDialogsNow.some((other) => other !== d && typeof other.contains === "function" && other.contains(d))
      );
      let clickedConfirmThisAttempt = false;
      for (const dlg of outerDialogsNow) {
        if (clickedConfirmModals.has(dlg) || dlg.closest?.(".publish_model")) continue;
        const dTxt = String(dlg.innerText || dlg.textContent || "");
        if (/复制|weibo\.com/.test(dTxt)) continue;
        const copyAllowConfirmRe = /确认发布|是否发布|确定发布|继续发布|仍要发布|确认发送|是否发送|确定发送|继续发送|仍要发送|是否继续(?:发布|发送)?|点击[【\[“"' ]*(?:确认|确定)[】\]”"' ]*继续/;
        const copyHardBlockRe = /禁止继续|无法继续|不可继续|不允许继续|已拦截/;
        if (/失败|敏感|上限|频繁|违规|过期|错误|拦截|无权|异常|禁止|拒绝/.test(dTxt) && (!copyAllowConfirmRe.test(dTxt) || copyHardBlockRe.test(dTxt))) {
          continue;
        }
        const confirmBtns = Array.from(dlg.querySelectorAll("button, .n-button, [role='button']")).filter(isNodeVisible);
        for (const btn of confirmBtns) {
          if (
            btn.disabled ||
            btn.getAttribute?.("aria-disabled") === "true" ||
            btn.classList?.contains?.("n-button--loading") ||
            clickedConfirmBtns.has(btn)
          ) {
            continue;
          }
          const bTxt = String(btn.innerText || btn.textContent || "").replace(/\s+/g, "").trim();
          if (!["确认发布", "继续发布", "仍要发布", "确认发送", "继续发送", "仍要发送", "确认", "继续", "确定"].includes(bTxt)) continue;
          const sig = `${dTxt.replace(/\s+/g, " ").trim().slice(0, 80)}::${bTxt}`;
          if (clickedConfirmSigs.has(sig)) continue;
          clickedConfirmBtns.add(btn);
          clickedConfirmModals.add(dlg);
          clickedConfirmSigs.add(sig);
          if (window.__weiboSyncSubmission) {
            window.__weiboSyncSubmission.clickedConfirmSigs = Array.from(clickedConfirmSigs);
          }
          btn.click();
          clickedConfirmThisAttempt = true;
          await new Promise((resolve) => setTimeout(resolve, 350));
          break;
        }
        if (clickedConfirmThisAttempt) break;
      }
    }
    if (attempt >= 6 && !hasLoadingNow && !hasVisibleDlgNow) {
      const htmlNow = (document.body && document.body.innerHTML) || "";
      const editorMarkersNow = ["保存并发布", "确认发布", "weibo_editor", "post_footer_btn", "n-input-word-count"];
      if (!htmlNow.includes("publish_model") && editorMarkersNow.filter((marker) => htmlNow.includes(marker)).length >= 2) {
        const msgEl = document.querySelector(".n-message, .n-dialog, .n-alert, [role='alert']");
        const msg = msgEl ? (msgEl.innerText || msgEl.textContent || "").trim() : "";
        return { ok: false, error: msg ? `发布被平台提示拦截：${msg}` : "发布后仍停在编辑页，没有进入结果页" };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (lastPartialResult) return lastPartialResult;
  const html = (document.body && document.body.innerHTML) || "";
  const visibleDlgAfter = Array.from(document.querySelectorAll(".publish_model, .n-dialog, .n-modal, [role='dialog']"))
    .filter((d) => isNodeVisible(d) && !d.classList?.contains?.("craw"));
  const editorMarkers = ["保存并发布", "确认发布", "weibo_editor", "post_footer_btn", "n-input-word-count"];
  const stillEditor = !html.includes("publish_model") && visibleDlgAfter.length === 0 && editorMarkers.filter((marker) => html.includes(marker)).length >= 2;
  if (stillEditor) {
    const msgEl = document.querySelector(".n-message, .n-dialog, .n-alert, [role='alert']");
    const msg = msgEl ? (msgEl.innerText || msgEl.textContent || "").trim() : "";
    return { ok: false, error: msg ? `发布被平台提示拦截：${msg}` : "发布后仍停在编辑页，没有进入结果页" };
  }
  if (visibleDlgAfter.length > 0) {
    const dlgSnippet = visibleDlgAfter.map((d) => String(d.innerText || d.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ").slice(0, 90);
    return { ok: false, error: `结果弹窗已显示但暂未提取到链接${dlgSnippet ? `（弹窗内容：${dlgSnippet}）` : ""}` };
  }
  return { ok: false, error: "已点击发布，但结果页的 publish_model 里没有链接" };
}

// 直通函数 4：发博后回执链接智能找回 (多通道：剪贴板 / 弹窗DOM / #/wb-list 微博列表)
// ─────────────────────────────────────────────────────────────
async function directRecoverPublishedWeiboUrl(targetAccount, targetContent) {
  try {
    const monoNow = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : 0);
    const recoverStart = monoNow();
    const recoverBudgetMs = 28000;
    const nonPostSlugRe = /^(?:profile|follow|fans|home|about|info|manage|myfollow|mygroups|friends|like|likes|album|p|u|n)$/i;
    const extractWeiboPostUrl = (rawText, excludedText = "", allowShortUrl = true) => {
      if (!rawText) return "";
      const lines = String(rawText).split(/\r?\n/);
      const excludedUrls = new Set((String(excludedText).match(/https?:\/\/(?:www\.)?(?:weibo\.com|m\.weibo\.cn|t\.cn)\/[^\s"'<>]+/ig) || []).map((url) => url.replace(/[),，。]+$/, "")));
      const excludedShortCodes = new Set(
        Array.from(String(excludedText || "").matchAll(/https?:\/\/t\.cn\/([A-Za-z0-9]+)/gi)).map((m) => m[1].toLowerCase())
      );
      let shortUrlFallback = "";
      for (const line of lines) {
        // 1. 经典个人博文直链：https://weibo.com/<UID>/<MID>（排除主页导航路径）
        for (const m1 of line.matchAll(/https?:\/\/(?:www\.)?weibo\.com\/([0-9]{5,})\/([A-Za-z0-9]+)/gi)) {
          if (!nonPostSlugRe.test(m1[2]) && !Array.from(excludedUrls).some((url) => url.includes(`/${m1[1]}/${m1[2]}`))) {
            return `https://weibo.com/${m1[1]}/${m1[2]}`;
          }
        }
        // 2. 详情页直链：https://weibo.com/detail/<MID>
        const m2 = line.match(/https?:\/\/(?:www\.)?weibo\.com\/detail\/([0-9A-Za-z]+)/i);
        if (m2 && !Array.from(excludedUrls).some((url) => url.includes(`/detail/${m2[1]}`))) {
          return `https://weibo.com/detail/${m2[1]}`;
        }
        // 3. 移动端直链：https://m.weibo.cn/status/<MID>
        const m3 = line.match(/https?:\/\/m\.weibo\.cn\/(?:status|detail)\/([0-9A-Za-z]+)/i);
        if (m3 && !Array.from(excludedUrls).some((url) => url.includes(`/${m3[1]}`))) {
          return `https://m.weibo.cn/status/${m3[1]}`;
        }
        // 4. 微博短链兜底（如列表正文末尾附带的 http://t.cn/AXYuhH3q，排除原正文自带短链并归一化为 https）
        if (allowShortUrl && !shortUrlFallback) {
          for (const sm of line.matchAll(/https?:\/\/t\.cn\/([A-Za-z0-9]+)/gi)) {
            if (!excludedShortCodes.has(sm[1].toLowerCase())) {
              shortUrlFallback = `https://t.cn/${sm[1]}`;
              break;
            }
          }
        }
      }
      return shortUrlFallback;
    };

    // 1. 安装剪贴板拦截
    window.__clipCaptured = window.__clipCaptured || "";
    try {
      if (navigator.clipboard && navigator.clipboard.writeText && !navigator.clipboard.__hookedRecover) {
        navigator.clipboard.writeText = async (t) => {
          window.__clipCaptured = String(t || "").trim();
        };
        navigator.clipboard.__hookedRecover = true;
      }
    } catch (_) {}

    const onCopy = (e) => {
      try {
        const clipText = (e.clipboardData && e.clipboardData.getData("text/plain")) || "";
        const selText = (typeof window.getSelection === "function" && window.getSelection()?.toString()) || "";
        const t = clipText || selText;
        if (t) window.__clipCaptured = t.trim();
      } catch (_) {}
    };
    document.addEventListener("copy", onCopy, true);

    try {
      const normalize = (text) => String(text || "").replace(/\s+/g, "").toLowerCase();
      const normalizeAcct = (text) => String(text || "").replace(/\s+/g, "").trim().toLowerCase().replace(/[^0-9a-z一-鿿]/g, "");
      const stripAcctParens = (text) => String(text || "").replace(/[（(].*?[）)]/g, "").trim();
      const hasAcctParens = (text) => /[（(].*?[）)]/.test(String(text || ""));
      const account = normalize(targetAccount);
      const accountKey = normalizeAcct(targetAccount);
      const accountHasParens = hasAcctParens(targetAccount);
      const accountBaseKey = normalizeAcct(stripAcctParens(targetAccount));
      let submission = window.__weiboSyncSubmission;
      if (!submission) {
        const readSubFrom = (store) => {
          if (!store) return null;
          try {
            const raw = store.getItem("__weiboSyncSubmission");
            return raw ? JSON.parse(raw) : null;
          } catch (_) { return null; }
        };
        submission = readSubFrom(typeof sessionStorage !== "undefined" ? sessionStorage : null)
          || readSubFrom(typeof localStorage !== "undefined" ? localStorage : null);
      }
      const mappedAccount = String(submission?.resolvedAccountMap?.[targetAccount] || "").trim();
      const mappedNorm = mappedAccount ? normalize(mappedAccount) : "";
      const mappedKey = mappedAccount ? normalizeAcct(mappedAccount) : "";
      const mappedBaseKey = mappedAccount ? normalizeAcct(stripAcctParens(mappedAccount)) : "";
      const acctMatchesTarget = (candidate) => {
        if (!candidate) return false;
        const candNorm = normalize(candidate);
        if (candNorm === account || (mappedNorm && candNorm === mappedNorm)) return true;
        const k1 = normalizeAcct(candidate);
        if (k1 && (k1 === accountKey || (mappedKey && k1 === mappedKey))) return true;
        if (accountHasParens && hasAcctParens(candidate)) return false;
        const k2 = normalizeAcct(stripAcctParens(candidate));
        return Boolean(
          (k1 && accountBaseKey && k1 === accountBaseKey) ||
          (k1 && mappedBaseKey && k1 === mappedBaseKey) ||
          (k2 && (k2 === accountKey || (accountBaseKey && k2 === accountBaseKey) || (mappedKey && k2 === mappedKey) || (mappedBaseKey && k2 === mappedBaseKey)))
        );
      };
      const content = normalize(targetContent);
      if (!content) return { ok: false, error: "缺少目标正文，无法核对回执归属" };
      const sameSubmission = submission && submission.submitted &&
        [submission.account, ...(Array.isArray(submission.accounts) ? submission.accounts : [])].some((value) => acctMatchesTarget(value)) &&
        normalize(submission.content) === content;
      const previousUrls = new Set(submission?.previousUrls || []);
      if (sameSubmission && (!Array.isArray(submission.accounts) || submission.accounts.length <= 1) && acctMatchesTarget(submission.account) && window.__clipCaptured) {
        const u = extractWeiboPostUrl(window.__clipCaptured, targetContent);
        if (u && !previousUrls.has(u)) return { ok: true, postUrl: u, source: "本次提交剪贴板捕获" };
      }
      window.__clipCaptured = "";
      if (!sameSubmission || !account || !Number.isFinite(submission.startedAt)) {
        return { ok: false, error: "缺少本次提交上下文，无法安全判断列表回执归属" };
      }

      // 列表回执必须同时满足账号、正文、提交时间和旧链接排除条件。
      let serverOffsetMs = 0;
      try {
        const curOrigin = typeof location !== "undefined"
          ? String(location?.origin || "")
          : String((typeof window !== "undefined" && window?.location?.origin) || "");
        if (typeof fetch === "function" && /^https?:/i.test(curOrigin)) {
          const ctrl = typeof AbortController === "function" ? new AbortController() : null;
          const timer = ctrl ? setTimeout(() => ctrl.abort(), 1200) : null;
          try {
            const headResp = await fetch(`${curOrigin}/`, {
              method: "HEAD",
              cache: "no-store",
              signal: ctrl ? ctrl.signal : undefined,
            });
            const dateHdr = headResp?.headers?.get?.("date");
            if (dateHdr) {
              const serverMs = Date.parse(dateHdr);
              if (Number.isFinite(serverMs)) {
                serverOffsetMs = serverMs - Date.now();
              }
            }
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      } catch (_) {}

      let lastRowCount = 0;
      let topRowSample = "";
      let diagHasAccountCol = false;
      let diagContentHits = 0;
      let diagAccountHits = 0;
      let diagTimeHits = 0;
      let diagRowStatus = "";
      let diagHitRowDetail = "";
      let diagDialogInfo = "";
      const dlgNoiseRe = /^(?:发布成功|已发布|部分发布成功|发布失败|发送成功|复制全部(?:昵称\/?链接|账号\/?链接)?|复制微博链接|复制链接|复制|查看|打开|链接|详情|成功)$/;
      const cleanDlgNick = (raw) => String(raw || "")
        .replace(/^(?:复制全部(?:昵称\/?链接|账号\/?链接)?|复制微博链接|复制链接|复制|查看|打开)\s+/g, "")
        .replace(/^\d+[.、)\s]+/, "")
        .replace(/^@+/, "")
        .replace(/[:：\s、,，]+$/g, "")
        .trim();
      const parseDialogTextEntries = (rawText) => {
        const parsed = [];
        if (!rawText) return parsed;
        const text = String(rawText);
        const urlRe = /https?:\/\/[^\s"'<>]+/g;
        let m;
        let cursor = 0;
        while ((m = urlRe.exec(text)) !== null) {
          const url = extractWeiboPostUrl(m[0], targetContent, false) || extractWeiboPostUrl(m[0], targetContent);
          const prefix = text.slice(cursor, m.index);
          cursor = m.index + m[0].length;
          if (!url || previousUrls.has(url)) continue;
          const segs = prefix.split(/[\r\n\t]+/).map((s) => s.trim()).filter(Boolean);
          let nick = "";
          for (let sIdx = segs.length - 1; sIdx >= 0; sIdx--) {
            const cleaned = cleanDlgNick(segs[sIdx]);
            if (!cleaned || dlgNoiseRe.test(cleaned) || /^\d+$/.test(cleaned) || /^https?:\/\//i.test(cleaned)) continue;
            nick = cleaned;
            break;
          }
          const normNick = normalizeAcct(nick) || normalize(nick);
          const baseNormNick = normalizeAcct(stripAcctParens(nick));
          if (normNick || baseNormNick) parsed.push({ rawNick: nick, normNick, baseNormNick, url });
        }
        return parsed;
      };
      const extractUrlFromWeiboLinksDialog = (requireNamed = false, closeOnMismatch = false) => {
        const isDialogVisible = (el) => {
          if (!el) return false;
          try {
            if (el.hidden) return false;
            if (el.style && (el.style.display === "none" || el.style.visibility === "hidden")) return false;
            if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
              const cs = window.getComputedStyle(el);
              if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
            }
            if (typeof el.getBoundingClientRect === "function") {
              const r = el.getBoundingClientRect();
              if (r && r.width === 0 && r.height === 0 && el.offsetParent === null) return false;
            }
          } catch (_) {}
          return true;
        };
        const dialogs = Array.from(document.querySelectorAll('.weibo-links-dialog, .n-dialog, .n-modal, [role="dialog"]')).filter(isDialogVisible);
        for (const dialog of dialogs) {
          const structuredItems = Array.from(dialog.querySelectorAll('.weibo-link-item, .publish_model_item'));
          const items = structuredItems.length
            ? structuredItems
            : Array.from(dialog.querySelectorAll('.n-list-item, .n-data-table-tr, tr, li'));
          const entries = [];
          const seenEntry = new Set();
          const pushDlgEntry = (rawNick, url) => {
            if (!url || previousUrls.has(url)) return;
            const cleanNick = cleanDlgNick(rawNick);
            const normNick = normalizeAcct(cleanNick) || normalize(cleanNick);
            const baseNormNick = normalizeAcct(stripAcctParens(cleanNick));
            const key = `${normNick}::${url}`;
            if (seenEntry.has(key)) return;
            seenEntry.add(key);
            entries.push({ rawNick: cleanNick, normNick, baseNormNick, url });
          };
          for (const item of items) {
            const nickEl = item.querySelector?.('.nickname, .publish_model_nickname');
            let rawNick = String(nickEl ? (nickEl.innerText || nickEl.textContent || "") : "").replace(/[:：\s]+$/g, "");
            const linkEl = item.querySelector?.('a.link, .link-wrapper a, .publish_model_link, a[href], input, textarea, .link');
            const rawLink = linkEl
              ? (linkEl.getAttribute?.("href") || linkEl.href || linkEl.value || linkEl.innerText || linkEl.textContent || "")
              : (item.innerText || item.textContent || "");
            const url = extractWeiboPostUrl(rawLink, targetContent, false) || extractWeiboPostUrl(rawLink, targetContent);
            if (!rawNick && url && item.querySelectorAll) {
              const labelNodes = Array.from(item.querySelectorAll('td, span, div, p')).map((n) => String(n.innerText || n.textContent || "").trim()).filter(Boolean);
              const matchedLabel = labelNodes.find((txt) => acctMatchesTarget(cleanDlgNick(txt)));
              if (matchedLabel) {
                rawNick = matchedLabel;
              } else {
                const candLabel = labelNodes.find((txt) => {
                  const c = cleanDlgNick(txt);
                  return c && !dlgNoiseRe.test(c) && !/^\d+$/.test(c) && !/^https?:\/\//i.test(c) && c.length <= 40;
                });
                if (candLabel) rawNick = candLabel;
              }
            }
            pushDlgEntry(rawNick, url);
          }
          if (window.__clipCaptured) {
            for (const pe of parseDialogTextEntries(window.__clipCaptured)) {
              pushDlgEntry(pe.rawNick, pe.url);
            }
          }
          const dialogText = dialog.innerText || dialog.textContent || "";
          if (dialogText) {
            for (const pe of parseDialogTextEntries(dialogText)) {
              pushDlgEntry(pe.rawNick, pe.url);
            }
          }
          if (!entries.length) {
            const trimmedDlg = dialogText.replace(/\s+/g, " ").trim();
            if (trimmedDlg && !diagDialogInfo) {
              diagDialogInfo = `弹窗无链接(${trimmedDlg.slice(0, 60)})`;
            }
            continue;
          }
          let matched = null;
          if (account) {
            const exact = entries.filter((e) => acctMatchesTarget(e.rawNick));
            const uniqueMatchedUrls = Array.from(new Set(exact.map((e) => e.url).filter(Boolean)));
            matched = uniqueMatchedUrls.length === 1
              ? exact.find((e) => e.url === uniqueMatchedUrls[0])
              : (!requireNamed && entries.length === 1 && !entries[0].normNick && (!submission.accounts || submission.accounts.length <= 1) ? entries[0] : null);
          } else if (entries.length === 1) {
            matched = entries[0];
          }
          if (matched) {
            try {
              dialog.querySelector('.n-dialog__close, .n-base-close, [aria-label="close"]')?.click?.();
            } catch (_) {}
            return {
              url: matched.url,
              entries: entries.map(({ rawNick, normNick, baseNormNick, url }) => ({ nick: rawNick || "", normNick, baseNormNick, url })),
            };
          }
          diagDialogInfo = `弹窗未匹配(${entries.map((e) => e.rawNick || "无昵称").slice(0, 4).join("|")})`;
          if (closeOnMismatch) {
            try {
              dialog.querySelector('.n-dialog__close, .n-base-close, [aria-label="close"]')?.click?.();
            } catch (_) {}
          }
        }
        return null;
      };
      const contentMatchesCell = (rawCellText) => {
        const normCell = normalize(rawCellText);
        if (!normCell) return false;
        if (normCell === content) return true;
        // 剥离中台微博列表自动附加在正文末尾的博文短链/直链（含紧贴正文无空格的 "正文http://t.cn/AXYuhH3q"）
        const strippedTrailingUrl = String(rawCellText || "")
          .replace(/(?:\s*https?:\/\/(?:t\.cn\/[A-Za-z0-9]+|(?:www\.)?weibo\.com\/\S+|m\.weibo\.cn\/\S+))+\s*$/i, "")
          .trim();
        const normStripped = normalize(strippedTrailingUrl);
        if (normStripped && normStripped === content) return true;
        const candidateForEllipsis = (strippedTrailingUrl || String(rawCellText || "").trim())
          .replace(/(?:展开|查看)?全文\s*$/, "")
          .trim();
        if (/(?:\.\.\.|…)$/.test(candidateForEllipsis)) {
          const prefixNorm = normalize(candidateForEllipsis.replace(/(?:\.\.\.|…)+$/, ""));
          if (prefixNorm.length >= 12 && content.startsWith(prefixNorm)) return true;
        }
        return false;
      };
      const collectRowTimeCandidates = (row, cells, headerCells, nowMs) => {
        const out = [];
        const timeNode = row.querySelector('time[datetime], [data-publish-timestamp]');
        const attrTime = timeNode?.getAttribute?.("datetime") || timeNode?.getAttribute?.("data-publish-timestamp") || "";
        if (attrTime) {
          const parsedAttr = /^\d{10,13}$/.test(attrTime)
            ? Number(attrTime) * (String(attrTime).length === 10 ? 1000 : 1)
            : Date.parse(attrTime.replace(/\//g, "-"));
          const attrMinPrec = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}$/.test(String(attrTime).trim());
          if (Number.isFinite(parsedAttr)) {
            out.push({ rawTime: attrTime, publishedAt: parsedAttr, minutePrecision: attrMinPrec });
          }
        }
        const timeColIdx = headerCells.findIndex((h) =>
          /(?:创建时间|发布时间|提交时间|发送时间|时间)/.test(String(h.innerText || h.textContent || ""))
        );
        const orderedCells = [];
        const seenCell = new Set();
        const pushCell = (cell) => {
          if (!cell || seenCell.has(cell)) return;
          seenCell.add(cell);
          orderedCells.push(cell);
        };
        if (timeColIdx >= 0 && timeColIdx < cells.length) pushCell(cells[timeColIdx]);
        for (const cell of cells) pushCell(cell);

        const nowDate = new Date(nowMs);
        const curYear = nowDate.getFullYear();
        const curMonth = nowDate.getMonth() + 1;
        const curDay = nowDate.getDate();

        for (const cell of orderedCells) {
          const cellStr = String(cell.innerText || cell.textContent || "");
          // 跳过长正文单元格（多列场景下防止正文里的活动日期抢占任务创建时间列）
          if (cells.length > 1 && contentMatchesCell(cellStr)) continue;
          const countBeforeCell = out.length;

          let matchedFullYearDate = false;
          for (const m of cellStr.matchAll(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?/g)) {
            matchedFullYearDate = true;
            const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0).getTime();
            out.push({ rawTime: m[0], publishedAt: ts, minutePrecision: !m[6] });
          }
          for (const m of cellStr.matchAll(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/g)) {
            if (m[1]) matchedFullYearDate = true;
            const yr = m[1] ? Number(m[1]) : curYear;
            const ts = new Date(yr, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0).getTime();
            out.push({ rawTime: m[0], publishedAt: ts, minutePrecision: !m[6] });
          }
          if (!matchedFullYearDate) {
            for (const m of cellStr.matchAll(/(?:^|[^\d])(\d{1,2})[-/.](\d{1,2})(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?/g)) {
              const ts = new Date(curYear, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), m[5] ? Number(m[5]) : 0).getTime();
              out.push({ rawTime: `${curYear}-${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")} ${m[3]}:${m[4]}${m[5] ? `:${m[5]}` : ""}`, publishedAt: ts, minutePrecision: !m[5] });
            }
          }
          const todayM = cellStr.match(/(?:^|\s)(?:今天\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s|$)/);
          if (todayM && cellStr.trim().length <= 20) {
            const ts = new Date(curYear, curMonth - 1, curDay, Number(todayM[1]), Number(todayM[2]), todayM[3] ? Number(todayM[3]) : 0).getTime();
            out.push({ rawTime: todayM[0].trim(), publishedAt: ts, minutePrecision: !todayM[3] });
          }
          const trimmedCell = cellStr.trim();
          if (trimmedCell === "刚刚") {
            out.push({ rawTime: trimmedCell, publishedAt: nowMs, minutePrecision: false });
          } else {
            const secAgo = trimmedCell.match(/^(\d+)\s*秒前$/);
            if (secAgo) {
              out.push({ rawTime: trimmedCell, publishedAt: nowMs - Number(secAgo[1]) * 1000, minutePrecision: false });
            } else {
              const minAgo = trimmedCell.match(/^(\d+)\s*分钟前$/);
              if (minAgo) {
                out.push({ rawTime: trimmedCell, publishedAt: nowMs - Number(minAgo[1]) * 60000, minutePrecision: true });
              }
            }
          }
          // 若明确表头指定的时间列已成功解析出时间，则只采信该时间列，避免旧帖被更新时间/审核时间列误放行
          if (timeColIdx >= 0 && cell === cells[timeColIdx] && out.length > countBeforeCell) {
            break;
          }
        }
        return out;
      };
      const getSiblingTableRows = (row) => {
        const siblings = [];
        try {
          const myTbody = row.closest?.("tbody");
          if (!myTbody) return siblings;
          const myRows = Array.from(myTbody.querySelectorAll("tr, .n-data-table-tr"));
          const idx = myRows.indexOf(row);
          if (idx < 0) return siblings;
          const allTbodies = Array.from(document.querySelectorAll("tbody"));
          for (const tb of allTbodies) {
            if (tb === myTbody) continue;
            const tbRows = Array.from(tb.querySelectorAll("tr, .n-data-table-tr"));
            if (tbRows.length === myRows.length && tbRows[idx]) {
              siblings.push(tbRows[idx]);
            }
          }
        } catch (_) {}
        return siblings;
      };

      const lastClickPollMap = typeof WeakMap === "function" ? new WeakMap() : null;
      for (let poll = 0; poll < 15; poll++) {
        if (poll > 0 && monoNow() - recoverStart >= recoverBudgetMs) break;
        const headerCells = Array.from(document.querySelectorAll('thead th, thead .n-data-table-th, [role="columnheader"]'));
        const hasAccountColumn = headerCells.some((h) => /(?:发布账号|微博账号|微博名称|账号名称|发布账户|博主)/.test(String(h.innerText || h.textContent || "")));
        diagHasAccountCol = hasAccountColumn;
        const rows = Array.from(document.querySelectorAll('.n-data-table-tr, tr, .n-list-item, [role="row"]'))
          .filter((r) => !r.closest('thead'));
        lastRowCount = rows.length;
        if (rows.length > 0 && !topRowSample) {
          topRowSample = String(rows[0].innerText || rows[0].textContent || "").replace(/\s+/g, " ").trim().slice(0, 90);
        }

        if (rows.length > 0) {
          diagContentHits = 0;
          diagAccountHits = 0;
          diagTimeHits = 0;
          for (let rIdx = 0; rIdx < rows.length; rIdx++) {
            const row = rows[rIdx];
            const ownCells = Array.from(row.querySelectorAll('td, [role="cell"], .n-data-table-td'));
            const ownCellTexts = ownCells.map((cell) => String(cell.getAttribute?.("title") || cell.innerText || cell.textContent || ""));
            const contentHit = ownCellTexts.some((raw) => contentMatchesCell(raw));
            const ownAccountHit = ownCellTexts.some((t) =>
              acctMatchesTarget(t)
              || String(t || "").split(/[\r\n、,，/|;；]+/).some((part) => acctMatchesTarget(part.trim()))
            );
            if (contentHit) diagContentHits++;
            if (!contentHit) {
              if (ownAccountHit) diagAccountHits++;
              continue;
            }
            const siblingRows = getSiblingTableRows(row);
            const siblingCells = siblingRows.flatMap((sr) => Array.from(sr.querySelectorAll('td, [role="cell"], .n-data-table-td')));
            const cells = siblingCells.length ? [...ownCells, ...siblingCells] : ownCells;
            const rawCellTexts = cells.map((cell) => String(cell.getAttribute?.("title") || cell.innerText || cell.textContent || ""));
            const accountHit = siblingCells.length
              ? rawCellTexts.some((t) =>
                  acctMatchesTarget(t)
                  || String(t || "").split(/[\r\n、,，/|;；]+/).some((part) => acctMatchesTarget(part.trim()))
                )
              : ownAccountHit;
            if (accountHit) diagAccountHits++;
            const statusCellNow = rawCellTexts.find((t) => /^(?:发布中|待发布|待审核|发布成功|部分发布成功|发布失败)$/.test(String(t || "").trim()));
            if (statusCellNow) diagRowStatus = String(statusCellNow).trim();
            if (hasAccountColumn && !accountHit) continue;

            const effectiveNow = Date.now() + serverOffsetMs;
            const effectiveStartedAt = submission.startedAt + serverOffsetMs;
            const timeCands = collectRowTimeCandidates(row, cells, headerCells, effectiveNow);
            if (!timeCands.length && siblingRows.length) {
              for (const sr of siblingRows) {
                timeCands.push(...collectRowTimeCandidates(sr, cells, headerCells, effectiveNow));
              }
            }
            const validTime = timeCands.find((cand) => {
              const minAllowedAt = cand.minutePrecision
                ? (Math.floor(effectiveStartedAt / 60000) * 60000)
                : (effectiveStartedAt - 5000);
              const maxAllowedAt = effectiveNow + 30000;
              return Number.isFinite(cand.publishedAt) && cand.publishedAt >= minAllowedAt && cand.publishedAt <= maxAllowedAt;
            });
            if (!validTime) {
              if (!diagHitRowDetail) {
                const otherCells = rawCellTexts
                  .filter((t) => !contentMatchesCell(t))
                  .map((s) => s.replace(/\s+/g, " ").trim().slice(0, 32))
                  .filter(Boolean)
                  .slice(0, 4);
                diagHitRowDetail = `cells=${cells.length}, time="${timeCands[0]?.rawTime || "空"}", cols=[${otherCells.join("|")}]`;
              }
              continue;
            }
            diagTimeHits++;

            // 1. 优先查找直链超链接
            const aLink = row.querySelector('a[href*="weibo.com"], a[href*="m.weibo.cn"]')
              || siblingRows.map((sr) => sr.querySelector('a[href*="weibo.com"], a[href*="m.weibo.cn"]')).find(Boolean)
              || null;
            if (hasAccountColumn && aLink && aLink.href) {
              const u = extractWeiboPostUrl(aLink.href, targetContent);
              if (u && !previousUrls.has(u)) return { ok: true, postUrl: u, resolvedAccountMap: submission?.resolvedAccountMap, source: "已核对账号正文与发布时间的列表链接" };
            }

            // 2. 检查行内 HTML 中是否有直链（先仅查完整直链，不抢跑 t.cn 短链）
            const rowHtml = `${row.innerHTML || ""}${siblingRows.map((sr) => sr.innerHTML || "").join("")}`;
            const htmlFullUrl = extractWeiboPostUrl(rowHtml, targetContent, false);
            if (hasAccountColumn && htmlFullUrl && !previousUrls.has(htmlFullUrl)) return { ok: true, postUrl: htmlFullUrl, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表行HTML" };

            // 3. 点击操作列的“获取链接”弹窗或“复制链接”按钮（按实际点击目标去重，避免嵌套 span 重复触发等待）
            const rawBtns = [
              ...siblingRows.flatMap((sr) => Array.from(sr.querySelectorAll('button, .n-button, a, span, [role="button"]'))),
              ...Array.from(row.querySelectorAll('button, .n-button, a, span, [role="button"]')),
            ];
            const seenBtnTargets = new Set();
            const btns = [];
            for (const b of rawBtns) {
              const bText = (b.innerText || b.textContent || "").trim();
              if (!bText || (!bText.includes("获取链接") && !["复制链接", "复制微博链接"].includes(bText))) continue;
              const target = b.closest?.('button, .n-button, a, [role="button"]') || b;
              if (seenBtnTargets.has(target)) continue;
              seenBtnTargets.add(target);
              btns.push(b);
            }
            for (const btn of btns) {
              const bText = (btn.innerText || btn.textContent || "").trim();
              if (bText === "获取链接" || bText.includes("获取链接")) {
                const alreadyOpenDlg = extractUrlFromWeiboLinksDialog(!hasAccountColumn, true);
                if (alreadyOpenDlg?.url) return { ok: true, postUrl: alreadyOpenDlg.url, postEntries: alreadyOpenDlg.entries, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表获取链接弹窗" };
                const clickTarget = btn.closest?.('button, .n-button, a, [role="button"]') || btn;
                const lastClickPoll = lastClickPollMap ? lastClickPollMap.get(clickTarget) : undefined;
                if (lastClickPoll === undefined || poll - lastClickPoll >= 4) {
                  if (lastClickPollMap) lastClickPollMap.set(clickTarget, poll);
                  try {
                    btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
                    btn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
                  } catch (_) {}
                  btn.click();
                }
                for (let waitDlg = 0; waitDlg < 6; waitDlg++) {
                  if (waitDlg > 0 && monoNow() - recoverStart >= recoverBudgetMs) break;
                  await new Promise((r) => setTimeout(r, 250));
                  const isLastWait = waitDlg === 5 || (monoNow() - recoverStart >= recoverBudgetMs);
                  const dlgRes = extractUrlFromWeiboLinksDialog(!hasAccountColumn, isLastWait);
                  if (dlgRes?.url) return { ok: true, postUrl: dlgRes.url, postEntries: dlgRes.entries, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表获取链接弹窗" };
                }
              } else if (hasAccountColumn && ["复制链接", "复制微博链接"].includes(bText)) {
                window.__clipCaptured = "";
                try {
                  btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
                  btn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
                } catch (_) {}
                btn.click();
                await new Promise((r) => setTimeout(r, 250));
                if (window.__clipCaptured) {
                  const u = extractWeiboPostUrl(window.__clipCaptured, targetContent);
                  if (u && !previousUrls.has(u)) return { ok: true, postUrl: u, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表操作列" };
                }
              }
            }
            const statusCell = rawCellTexts.find((t) => /^(?:发布中|待发布|待审核|发布成功|部分发布成功|发布失败)$/.test(String(t || "").trim()));
            if (statusCell) diagRowStatus = String(statusCell).trim();

            if (!hasAccountColumn) continue;
            // 4. 兜底查找 t.cn 短链（超链接 / HTML / 行内文本）
            const shortAnchor = row.querySelector('a[href*="t.cn/"]')
              || siblingRows.map((sr) => sr.querySelector('a[href*="t.cn/"]')).find(Boolean)
              || null;
            if (shortAnchor && shortAnchor.href) {
              const u = extractWeiboPostUrl(shortAnchor.href, targetContent);
              if (u && !previousUrls.has(u)) return { ok: true, postUrl: u, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表短链" };
            }
            const htmlAnyUrl = extractWeiboPostUrl(rowHtml, targetContent, true);
            if (htmlAnyUrl && !previousUrls.has(htmlAnyUrl)) return { ok: true, postUrl: htmlAnyUrl, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表行HTML" };
            const rowText = `${row.innerText || row.textContent || ""}\n${siblingRows.map((sr) => sr.innerText || sr.textContent || "").join("\n")}`;
            const inlineUrl = extractWeiboPostUrl(rowText, targetContent, true);
            if (inlineUrl && !previousUrls.has(inlineUrl)) {
              return { ok: true, postUrl: inlineUrl, resolvedAccountMap: submission?.resolvedAccountMap, source: "微博列表行文本" };
            }
          }
        }
        await new Promise((r) => setTimeout(r, 400));
      }

      return {
        ok: false,
        error: `未能在中台当前视图中提取到已发博文链接(rows=${lastRowCount}, hasAcctCol=${diagHasAccountCol}, contentHits=${diagContentHits}, acctHits=${diagAccountHits}, timeHits=${diagTimeHits}${diagRowStatus ? `, 状态=${diagRowStatus}` : ""}${diagHitRowDetail ? `, 命中行(${diagHitRowDetail})` : ""}${diagDialogInfo ? `, ${diagDialogInfo}` : ""}${topRowSample ? `, 首行=${topRowSample}` : ""})`,
      };
    } finally {
      document.removeEventListener("copy", onCopy, true);
    }
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

const activeAwakeDebuggerTabIds = new Set();
if (typeof chrome !== "undefined" && chrome?.debugger?.onDetach && typeof chrome.debugger.onDetach.addListener === "function") {
  chrome.debugger.onDetach.addListener((source) => {
    if (source?.tabId != null) {
      activeAwakeDebuggerTabIds.delete(source.tabId);
    }
  });
}

// 后台标签页会被 Chrome 降速。调试器只挂在插件自己打开的那个标签上，用来保持页面继续跑，做完就卸掉。
async function holdBackgroundTabAwake(tabId) {
  if (!tabId || !chrome.debugger) return false;
  try {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (attachErr) {
      if (/already attached/i.test(String(attachErr?.message || attachErr))) {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        activeAwakeDebuggerTabIds.delete(tabId);
        await chrome.debugger.attach({ tabId }, "1.3");
      } else {
        throw attachErr;
      }
    }
    activeAwakeDebuggerTabIds.add(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" }).catch(() => {});
    return true;
  } catch (_) {
    activeAwakeDebuggerTabIds.delete(tabId);
    return false;
  }
}

async function releaseBackgroundTab(tabId) {
  if (!tabId || !chrome.debugger) return;
  activeAwakeDebuggerTabIds.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

// 腾讯文档优先无痕直写（不挂 debugger）；仅在未成功且非硬阻断时才挂保活重试，减少顶部调试横幅闪烁
const tencentTabWriteQueues = new Map();
function withTencentTabWriteLock(tabId, operation) {
  const key = String(tabId || "default");
  const prev = tencentTabWriteQueues.get(key) || Promise.resolve();
  const run = prev.then(operation, operation);
  const cleanup = run.then(() => undefined, () => undefined);
  tencentTabWriteQueues.set(key, cleanup);
  cleanup.finally(() => {
    if (tencentTabWriteQueues.get(key) === cleanup) tencentTabWriteQueues.delete(key);
  });
  return run;
}

async function writeTencentCellQuietly(tabId, cellAddr, linkVal, sheetId, snap, docUrl) {
  return withTencentTabWriteLock(tabId, () => writeTencentCellQuietlyInner(tabId, cellAddr, linkVal, sheetId, snap, docUrl));
}

async function writeTencentCellQuietlyInner(tabId, cellAddr, linkVal, sheetId, snap, docUrl) {
  let activeTabId = tabId;
  let tempWriteTabId = null;

  const reopenDocTab = async (fallbackErr) => {
    if (!docUrl || !docUrl.startsWith("http")) throw fallbackErr;
    let created = false;
    const reopened = await findOrCreateTab(docUrl.split("?")[0], docUrl, false, () => {
      created = true;
    });
    if (!reopened?.id) throw fallbackErr;
    activeTabId = reopened.id;
    const expectNav = created || Boolean(reopened.discarded || reopened.status === "unloaded");
    const loadedReopen = await waitForTabLoaded(activeTabId, 15000, expectNav).catch(() => null);
    if (loadedReopen?.id) activeTabId = resolveLiveTabId(loadedReopen.id);
    await new Promise((r) => setTimeout(r, 400));
  };

  const openEphemeralWriteTab = async () => {
    if (!docUrl || !docUrl.startsWith("http") || typeof chrome?.tabs?.create !== "function") return false;
    const created = await chrome.tabs.create({ url: docUrl, active: false }).catch(() => null);
    if (!created?.id) return false;
    ephemeralDocTabIds.add(created.id);
    tempWriteTabId = created.id;
    activeTabId = created.id;
    const loadedTemp = await waitForTabLoaded(activeTabId, 15000, true).catch(() => null);
    if (loadedTemp?.id) {
      activeTabId = resolveLiveTabId(loadedTemp.id);
      tempWriteTabId = activeTabId;
      ephemeralDocTabIds.add(activeTabId);
    }
    await new Promise((r) => setTimeout(r, 500));
    return true;
  };

  const recoverTencentDocTab = async (err, forceReload = false) => {
    const msg = String(err?.message || err || "");
    if (isTabGoneError(err) || /The tab was closed/i.test(msg)) {
      await reopenDocTab(err);
      return;
    }

    const curTab = await chrome.tabs.get(activeTabId).catch(() => null);
    if (!curTab) {
      await reopenDocTab(err);
      return;
    }
    if (isDocLoginRedirectUrl(curTab.url)) {
      throw new Error(`腾讯文档标签页已跳转至登录页（登录态可能已过期），无法自动写回 [${curTab.url}]`);
    }

    if (curTab.discarded || curTab.status === "unloaded" || isProtectedBrowserUrl(curTab.url)) {
      try {
        if (docUrl && docUrl.startsWith("http")) {
          await chrome.tabs.update(activeTabId, { url: docUrl });
        } else {
          await chrome.tabs.reload(activeTabId);
        }
      } catch (reloadErr) {
        if (isMissingTabError(reloadErr) && docUrl && docUrl.startsWith("http")) {
          await reopenDocTab(err);
          return;
        }
        throw reloadErr;
      }
      const loadedReload = await waitForTabLoaded(activeTabId, 15000, true).catch(() => null);
      if (loadedReload?.id) activeTabId = resolveLiveTabId(loadedReload.id);
      await new Promise((r) => setTimeout(r, 500));
      return;
    }

    // 绝不原地强刷用户已打开的腾讯文档标签页；需要重载恢复时改用后台临时页写入（云端协同实时同步到用户页）
    if (forceReload && !tempWriteTabId && await openEphemeralWriteTab()) {
      return;
    }

    const loadedSteady = await waitForTabLoaded(activeTabId, 15000, false).catch(() => null);
    if (loadedSteady?.id) activeTabId = resolveLiveTabId(loadedSteady.id);
    await new Promise((r) => setTimeout(r, 400));
  };

  const runWriteOnTab = async (maxRetries = 1, forceReload = false) => {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await executeInTabDirect(activeTabId, directWriteCellToDoc, [cellAddr, linkVal, sheetId, snap], "MAIN", docUrl, false, null, 25000);
      } catch (err) {
        if (attempt < maxRetries && isTransientDocInjectError(err)) {
          const isTimeoutErr = /页面脚本执行超时/.test(String(err?.message || err || ""));
          appendLog(`文档标签页注入时发生瞬态切换 (${err?.message || err})，正在后台静默恢复并重试写回 ${cellAddr}...`, "warn");
          await recoverTencentDocTab(err, forceReload || isTimeoutErr);
          continue;
        }
        throw err;
      }
    }
  };

  try {
    let writeRes = null;
    let firstErr = null;
    try {
      writeRes = await runWriteOnTab(1, false);
    } catch (err) {
      firstErr = err;
    }

    if (writeRes?.ok) {
      await new Promise((r) => setTimeout(r, 400));
      return { ...writeRes, tabId: tempWriteTabId ? tabId : activeTabId };
    }
    if (!firstErr) {
      const errMsg = String(writeRes?.error || "");
      if (!writeRes?.runtimePending && /已阻断|不一致|已有不同内容|只读|缺少|无效|目标单元格/.test(errMsg)) {
        return writeRes;
      }
    } else {
      if (!isTransientDocInjectError(firstErr)) {
        throw firstErr;
      }
      await recoverTencentDocTab(firstErr, true);
    }

    const awakeTabId = activeTabId;
    const docAwake = await holdBackgroundTabAwake(awakeTabId);
    try {
      writeRes = await runWriteOnTab(0, true);
      if (writeRes?.ok) {
        await new Promise((r) => setTimeout(r, 800));
        return { ...writeRes, tabId: tempWriteTabId ? tabId : activeTabId };
      }
      return writeRes;
    } finally {
      if (docAwake) await releaseBackgroundTab(awakeTabId);
    }
  } finally {
    if (tempWriteTabId) {
      const rmId = resolveLiveTabId(tempWriteTabId);
      ephemeralDocTabIds.delete(tempWriteTabId);
      ephemeralDocTabIds.delete(rmId);
      await chrome.tabs?.remove?.(rmId)?.catch?.(() => {});
    }
  }
}

// Chrome 要求窗口至少有 50% 落在可见屏幕内，放到 3600,3600 会被直接拒绝。
function silentRunnerBounds(mainWin, attempt) {
  const width = 960;
  const height = 720;
  const baseLeft = Number.isFinite(mainWin?.left) ? mainWin.left : 0;
  const baseTop = Number.isFinite(mainWin?.top) ? mainWin.top : 0;
  const hostW = Number.isFinite(mainWin?.width) && mainWin.width >= 200 ? mainWin.width : 1280;
  const hostH = Number.isFinite(mainWin?.height) && mainWin.height >= 200 ? mainWin.height : 800;
  if (attempt > 0) {
    return {
      left: Math.round(baseLeft),
      top: Math.round(baseTop),
      width: Math.min(width, Math.max(400, Math.round(hostW))),
      height: Math.min(height, Math.max(300, Math.round(hostH))),
    };
  }
  return {
    left: Math.round(baseLeft + Math.max(0, hostW - Math.ceil(width * 0.6))),
    top: Math.round(baseTop + Math.max(0, hostH - Math.ceil(height * 0.6))),
    width,
    height,
  };
}

// ─────────────────────────────────────────────────────────────
// 静默独立运行窗口。不抢主窗口焦点；坐标必须留在可见屏幕内。
// ─────────────────────────────────────────────────────────────
async function createSilentRunnerWindow(platformUrl) {
  let mainWin = null;
  try {
    mainWin = await chrome.windows.getCurrent();
  } catch (_) {}

  let win = null;
  for (let attempt = 0; attempt < 2 && !win; attempt++) {
    const bounds = silentRunnerBounds(mainWin, attempt);
    try {
      win = await chrome.windows.create({
        url: platformUrl,
        type: "popup",
        focused: false,
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height,
      });
    } catch (error) {
      if (!/bounds|visible screen/i.test(String(error?.message || error)) || attempt === 1) throw error;
    }
  }

  // 如果某些操作系统抢走了焦点，立即恢复主窗口焦点
  if (mainWin && mainWin.id) {
    try {
      await chrome.windows.update(mainWin.id, { focused: true });
    } catch (_) {}
  }

  let tab = null;
  if (win.tabs && win.tabs.length > 0) {
    tab = win.tabs[0];
  } else {
    const tabs = await chrome.tabs.query({ windowId: win.id });
    tab = tabs[0];
  }

  return { window: win, tab };
}

let managedVisibleWeiboTabId = null;
let managedSilentWeiboTabId = null;

function clearManagedWeiboTabRef(tabId = null) {
  if (!tabId || tabId === managedSilentWeiboTabId) {
    managedSilentWeiboTabId = null;
    chrome.storage?.local?.remove?.(["__managedSilentWeiboTabId__"])?.catch?.(() => {});
  }
  if (!tabId || tabId === managedVisibleWeiboTabId) {
    managedVisibleWeiboTabId = null;
    chrome.storage?.local?.remove?.(["__managedVisibleWeiboTabId__"])?.catch?.(() => {});
  }
}

async function getOrCreateManagedWeiboTab(targetUrl, { silent = false } = {}) {
  let targetHost = "";
  try {
    targetHost = new URL(targetUrl).hostname.toLowerCase();
  } catch (_) {}

  const storageKey = silent ? "__managedSilentWeiboTabId__" : "__managedVisibleWeiboTabId__";
  let candidateId = silent ? managedSilentWeiboTabId : managedVisibleWeiboTabId;
  if (!candidateId) {
    try {
      const stored = await chrome.storage.local.get([storageKey]);
      if (stored?.[storageKey]) {
        candidateId = stored[storageKey];
        if (silent) managedSilentWeiboTabId = candidateId;
        else managedVisibleWeiboTabId = candidateId;
      }
    } catch (_) {}
  }

  if (candidateId) {
    try {
      candidateId = resolveLiveTabId(candidateId);
      const existing = await chrome.tabs.get(candidateId);
      if (existing && existing.id && !isProtectedBrowserUrl(existing.url)) {
        let existingHost = "";
        try { existingHost = new URL(existing.url).hostname.toLowerCase(); } catch (_) {}
        const sameDomain = targetHost && existingHost === targetHost;
        if (sameDomain) {
          const sameUrl = String(existing.url || "") === String(targetUrl || "");
          await chrome.tabs.update(existing.id, silent ? { url: targetUrl } : { url: targetUrl, active: true }).catch((err) => {
            if (isMissingTabError(err)) throw err;
          });
          if (sameUrl) {
            await chrome.tabs.reload(existing.id).catch((err) => {
              if (isMissingTabError(err)) throw err;
            });
          }
          if (!silent && existing.windowId) {
            await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
          }
          return existing;
        }
      }
    } catch (_) {
      if (silent) managedSilentWeiboTabId = null;
      else managedVisibleWeiboTabId = null;
      chrome.storage?.local?.remove?.([storageKey])?.catch?.(() => {});
    }
  }

  const created = await chrome.tabs.create({ url: targetUrl, active: !silent });
  if (!silent && created?.windowId) {
    await chrome.windows.update(created.windowId, { focused: true }).catch(() => {});
  }
  if (created?.id) {
    if (silent) managedSilentWeiboTabId = created.id;
    else managedVisibleWeiboTabId = created.id;
    chrome.storage.local.set({ [storageKey]: created.id }).catch(() => {});
  }
  return created;
}

async function getOrCreateManagedVisibleWeiboTab(targetUrl) {
  return getOrCreateManagedWeiboTab(targetUrl, { silent: false });
}

async function getOrCreateManagedSilentWeiboTab(targetUrl) {
  return getOrCreateManagedWeiboTab(targetUrl, { silent: true });
}

// ─────────────────────────────────────────────────────────────
// 辅助定位与加载 (按真实域名 Hostname 精确匹配，防止误命中 CAS 登录 query 参数或休眠页)
// ─────────────────────────────────────────────────────────────
function parseTabSheetId(docUrl) {
  try {
    const url = new URL(docUrl);
    return url.searchParams.get("tab") || url.searchParams.get("sheetId") || url.searchParams.get("sheet_id") || url.searchParams.get("sheet") || url.searchParams.get("gid") || null;
  } catch (_) {
    return null;
  }
}

function isDingTalkDocUrl(docUrl) {
  try {
    const host = new URL(String(docUrl || "").trim()).hostname.toLowerCase();
    return host === "alidocs.dingtalk.com" || host.endsWith(".alidocs.dingtalk.com");
  } catch (_) {
    return false;
  }
}

function colNumToLetters(n) {
  let num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return "A";
  let out = "";
  while (num > 0) {
    const rem = (num - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    num = Math.floor((num - 1) / 26);
  }
  return out;
}

function parseCellAddrCoords(cellAddr) {
  const clean = String(cellAddr || "").trim().toUpperCase();
  const match = clean.match(/^([A-Z]+)([1-9][0-9]*)$/);
  if (!match) return null;
  const colLetters = match[1];
  const rowNum = parseInt(match[2], 10);
  let colNum = 0;
  for (let i = 0; i < colLetters.length; i++) {
    colNum = colNum * 26 + (colLetters.charCodeAt(i) - 64);
  }
  return { rowNum, colNum, normAddr: clean };
}

function normalizeDingTalkHeader(text) {
  return String(text || "")
    .replace(/\s+/g, "")
    .replace(/[：:()（）【】[\]_\-./]/g, "")
    .trim()
    .toLowerCase();
}

function normalizeDingTalkImageUrl(url) {
  let val = String(url || "").trim();
  if (!val) return "";
  if (val.startsWith("//")) val = `https:${val}`;
  else if (val.startsWith("/")) val = `https://alidocs.dingtalk.com${val}`;
  if (!/^https?:\/\//i.test(val)) return "";
  return val;
}

function normalizeDingTalkTime(raw, fromFormula = false) {
  const s = String(raw === null || raw === undefined ? "" : raw).trim();
  if (!s) return "";
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return s;
  const value = Number(s);
  if (!Number.isFinite(value)) return s;

  const pad = (x) => String(x).padStart(2, "0");
  // Excel/钉钉纯时间序列号：0、0~1 小数、或跨日溢出小数（如 1.00347）；公式求值允许精确跨午夜整 1.0，原始单元格排除 10/1030 等正整数避免错转为 00:00:00
  if (value === 0 || (value > 0 && value < 1) || (value >= 1 && value < 10 && (fromFormula || !Number.isInteger(value)))) {
    const frac = value < 1 ? value : (((value % 1) + 1) % 1);
    const totalSeconds = Math.round(frac * 86400) % 86400;
    const hours = Math.floor(totalSeconds / 3600);
    const rem = totalSeconds % 3600;
    const minutes = Math.floor(rem / 60);
    const seconds = rem % 60;
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }

  // 20000 < value < 80000：Excel 含日期时间序列号
  if (value >= 20000 && value < 80000) {
    const ms = Math.round((value - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) {
      const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      return d.getUTCSeconds() > 0 ? `${base}:${pad(d.getUTCSeconds())}` : base;
    }
  }
  return s;
}

function parseSpreadsheetTimeToSerial(str) {
  const raw = String(str || "").trim();
  if (!raw) return NaN;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) return Number(raw);
  const norm = raw.replace(/：/g, ":").trim();
  const full = norm.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (full) {
    const ms = Date.UTC(+full[1], +full[2] - 1, +full[3], +full[4], +full[5], +(full[6] || 0));
    return (ms - Date.UTC(1899, 11, 30)) / 86400000;
  }
  const dateOnly = norm.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/);
  if (dateOnly) {
    const ms = Date.UTC(+dateOnly[1], +dateOnly[2] - 1, +dateOnly[3], 0, 0, 0);
    return (ms - Date.UTC(1899, 11, 30)) / 86400000;
  }
  const mdTime = norm.match(/^(\d{1,2})[-/月](\d{1,2})[日\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (mdTime) {
    const y = new Date().getFullYear();
    const ms = Date.UTC(y, +mdTime[1] - 1, +mdTime[2], +mdTime[3], +mdTime[4], +(mdTime[5] || 0));
    return (ms - Date.UTC(1899, 11, 30)) / 86400000;
  }
  const hm = norm.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (hm) {
    return (+hm[1] * 3600 + +hm[2] * 60 + +(hm[3] || 0)) / 86400;
  }
  return NaN;
}

function evaluateSpreadsheetTimeFormula(formulaStr, readCellStrFn, visited = new Set()) {
  const src = String(formulaStr || "").trim().replace(/^=+/, "");
  if (!src) return NaN;
  let pos = 0;
  const skipWs = () => { while (pos < src.length && /\s/.test(src[pos])) pos++; };
  const parseExpr = () => {
    let left = parseTerm();
    while (true) {
      skipWs();
      const ch = src[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm();
        left = ch === "+" ? left + right : left - right;
      } else break;
    }
    return left;
  };
  const parseTerm = () => {
    let left = parseUnary();
    while (true) {
      skipWs();
      const ch = src[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parseUnary();
        left = ch === "*" ? left * right : (right === 0 ? NaN : left / right);
      } else break;
    }
    return left;
  };
  const parseUnary = () => {
    skipWs();
    if (src[pos] === "+") { pos++; return parseUnary(); }
    if (src[pos] === "-") { pos++; return -parseUnary(); }
    return parsePrimary();
  };
  const parsePrimary = () => {
    skipWs();
    if (src[pos] === "(") {
      pos++;
      const val = parseExpr();
      skipWs();
      if (src[pos] === ")") pos++;
      return val;
    }
    if (src[pos] === '"' || src[pos] === "'") {
      const q = src[pos++];
      let out = "";
      while (pos < src.length && src[pos] !== q) out += src[pos++];
      if (src[pos] === q) pos++;
      return out;
    }
    const numM = src.slice(pos).match(/^(?:\d+\.?\d*|\.\d+)/);
    if (numM) {
      pos += numM[0].length;
      return Number(numM[0]);
    }
    const fnM = src.slice(pos).match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*\(/);
    if (fnM) {
      const fn = fnM[1].toUpperCase();
      pos += fnM[0].length;
      const args = [];
      skipWs();
      if (src[pos] !== ")") {
        while (pos < src.length) {
          args.push(parseExpr());
          skipWs();
          if (src[pos] === ",") { pos++; continue; }
          if (src[pos] === ")") break;
          break;
        }
      }
      if (src[pos] === ")") pos++;
      const numArg = (i, def = 0) => (args[i] === undefined ? def : Number(args[i]));
      if (fn === "TIME") return (numArg(0) * 3600 + numArg(1) * 60 + numArg(2)) / 86400;
      if (fn === "DATE") return (Date.UTC(numArg(0), numArg(1) - 1, numArg(2)) - Date.UTC(1899, 11, 30)) / 86400000;
      if (fn === "TODAY") {
        const n = new Date();
        return (Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - Date.UTC(1899, 11, 30)) / 86400000;
      }
      if (fn === "NOW") {
        const n = new Date();
        return (Date.UTC(n.getFullYear(), n.getMonth(), n.getDate(), n.getHours(), n.getMinutes(), n.getSeconds()) - Date.UTC(1899, 11, 30)) / 86400000;
      }
      if (fn === "TIMEVALUE" || fn === "DATEVALUE") return parseSpreadsheetTimeToSerial(args[0]);
      if (fn === "HOUR") return Math.floor((((numArg(0) % 1) + 1) % 1) * 24 + 1e-9) % 24;
      if (fn === "MINUTE") return Math.floor((((numArg(0) % 1) + 1) % 1) * 1440 + 1e-9) % 60;
      if (fn === "SECOND") return Math.round((((numArg(0) % 1) + 1) % 1) * 86400) % 60;
      if (fn === "TEXT") return numArg(0);
      return NaN;
    }
    const refM = src.slice(pos).match(/^((?:'[^']+'|[A-Za-z0-9_\u4e00-\u9fa5]+)!)?(\$?[A-Za-z]{1,3}\$?\d+)/);
    if (refM) {
      pos += refM[0].length;
      if (refM[1]) return NaN;
      const rc = refM[2].replace(/\$/g, "").match(/^([A-Za-z]+)(\d+)$/);
      if (!rc) return NaN;
      const refCol = Array.from(rc[1].toUpperCase()).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
      const refRow1 = parseInt(rc[2], 10);
      const key = `${refRow1}:${refCol}`;
      if (visited.has(key)) return NaN;
      const nextVisited = new Set(visited);
      nextVisited.add(key);
      const rawRef = String(readCellStrFn(refRow1, refCol) || "").trim();
      if (!rawRef) return NaN;
      if (rawRef.startsWith("=")) return evaluateSpreadsheetTimeFormula(rawRef, readCellStrFn, nextVisited);
      return parseSpreadsheetTimeToSerial(rawRef);
    }
    return NaN;
  };
  const val = parseExpr();
  skipWs();
  return pos === src.length && typeof val === "number" && Number.isFinite(val) ? val : NaN;
}

function extractDingTalkAslText(node) {
  const texts = [];
  const links = [];
  const images = [];

  function walk(item) {
    if (typeof item === "string") {
      if (item) texts.push(item);
      return;
    }
    if (Array.isArray(item)) {
      const isElementTuple =
        item.length >= 2 &&
        typeof item[0] === "string" &&
        item[1] &&
        typeof item[1] === "object" &&
        !Array.isArray(item[1]);
      if (isElementTuple) {
        const tag = String(item[0] || "").toLowerCase();
        const attrs = item[1];
        const value = attrs.value;
        const src = attrs.src || attrs.url || attrs.imageUrl || attrs.imgUrl;
        if (typeof value === "string" && /^https?:\/\//i.test(value)) links.push(value);
        if (typeof src === "string" && src) {
          const isImgTag = tag === "image" || tag === "img" || Boolean(attrs.imageUrl || attrs.imgUrl || attrs.src);
          const isImgUrl = /\.(?:png|jpe?g|gif|webp|bmp)(?:[?#]|$)|image|img|pic|photo|alicdn\.com|dingtalk\.com\/.*(?:media|file|img|pic)/i.test(src);
          if (isImgTag || isImgUrl) images.push(src);
          else if (/^https?:\/\//i.test(src)) links.push(src);
        }
        if (tag === "br") {
          texts.push("\n");
          return;
        }
        const beforeLen = texts.length;
        for (let i = 2; i < item.length; i++) walk(item[i]);
        if ((tag === "p" || tag === "div" || tag === "li") && texts.length > beforeLen) {
          texts.push("\n");
        }
        return;
      }
      for (let i = 0; i < item.length; i++) walk(item[i]);
      return;
    }
    if (item && typeof item === "object") {
      if (item.type === "path" && typeof item.value === "string") {
        links.push(item.value);
      }
      if (item.type === "image" || item.dataType === "image") {
        const src = item.src || item.url || item.imageUrl || item.imgUrl;
        if (typeof src === "string" && src) images.push(src);
        return;
      }
      for (const val of Object.values(item)) walk(val);
    }
  }

  walk(node);
  return {
    text: texts.join("").trim(),
    links,
    images,
  };
}

function extractDingTalkTextImageUrls(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return [];
  const found = [];
  const pushImg = (cand) => {
    const norm = normalizeDingTalkImageUrl(cand);
    if (norm && !found.includes(norm)) found.push(norm);
  };
  // =IMAGE("...") 公式
  const eqMatch = s.match(/^=\s*IMAGE\s*\(\s*["']([^"']+)["']/i);
  if (eqMatch) pushImg(eqMatch[1]);
  // 显式图片直链或钉钉资源路径
  const urls = s.match(/(?:https?:)?\/\/[^\s"'<>\\]+|\/core\/api\/resources\/img\/[^\s"'<>\\]+/gi) || [];
  for (const u of urls) {
    const clean = u.replace(/["'<>)\];,]+$/, "");
    if (
      clean.includes("/core/api/resources/img/") ||
      clean.includes("docimg") ||
      /\.(?:png|jpe?g|webp|gif|bmp)(?:\?[^\s"'<>\\]*)?$/i.test(clean)
    ) {
      pushImg(clean);
    }
  }
  return found;
}

function extractDingTalkCellPayload(cell) {
  if (!cell || typeof cell !== "object") {
    const text = String(cell || "").trim();
    return { text, link: "", images: extractDingTalkTextImageUrls(text) };
  }
  const value = cell.value;
  const linkObj = cell.link;
  const linkValue = linkObj && typeof linkObj === "object" ? String(linkObj.value || "").trim() : "";

  const pickCalculatedDisplay = (obj) => {
    if (!obj || typeof obj !== "object") return "";
    for (const k of ["displayValue", "formattedValue", "m", "calcValue", "result", "v"]) {
      const candidate = obj[k];
      if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
      if (typeof candidate === "string" && candidate.trim() && !candidate.trim().startsWith("=")) {
        return candidate.trim();
      }
    }
    return "";
  };

  if (typeof value === "string") {
    const trimmed = value.trim();
    const textImgs = extractDingTalkTextImageUrls(trimmed).concat(extractDingTalkTextImageUrls(linkValue));
    const dedupImgs = Array.from(new Set(textImgs));
    if (trimmed.startsWith("=")) {
      const calc = pickCalculatedDisplay(cell);
      if (calc) return { text: calc, link: linkValue, images: dedupImgs };
    }
    return { text: trimmed, link: linkValue, images: dedupImgs };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { text: String(value), link: linkValue, images: [] };
  }
  if (value && typeof value === "object") {
    if (value.type === "asl") {
      const { text, links, images } = extractDingTalkAslText(value.data);
      const normImgs = Array.from(new Set([
        ...images.map(normalizeDingTalkImageUrl),
        ...extractDingTalkTextImageUrls(text),
        ...links.flatMap((u) => extractDingTalkTextImageUrls(u)),
        ...extractDingTalkTextImageUrls(linkValue),
      ].filter(Boolean)));
      return {
        text,
        link: linkValue || (links[0] || ""),
        images: normImgs,
      };
    }
    if (value.type === "image") {
      const imgUrl = normalizeDingTalkImageUrl(value.url || value.src || value.imageUrl || "");
      return {
        text: "",
        link: linkValue,
        images: imgUrl ? [imgUrl] : [],
      };
    }
    const objImgs = [];
    for (const cand of [value.url, value.src, value.imageUrl, cell.url, cell.src, ...(Array.isArray(value.images) ? value.images : []), ...(Array.isArray(cell.images) ? cell.images : [])]) {
      const u = typeof cand === "string" ? cand : (cand && typeof cand === "object" ? (cand.url || cand.src || "") : "");
      const norm = normalizeDingTalkImageUrl(u);
      if (norm && !objImgs.includes(norm)) objImgs.push(norm);
    }
    const calc = pickCalculatedDisplay(value) || pickCalculatedDisplay(cell);
    if (calc) return { text: calc, link: linkValue, images: objImgs };
    if (typeof value.value === "string") {
      return { text: value.value.trim(), link: linkValue, images: objImgs };
    }
    if (objImgs.length) return { text: "", link: linkValue, images: objImgs };
  }
  return { text: String(value || "").trim(), link: linkValue, images: extractDingTalkTextImageUrls(linkValue) };
}

function parseDingTalkDocumentPayload(payload, options = {}) {
  let root = payload;
  if (root && typeof root.text === "string" && !(root.data && root.data.documentContent)) {
    root = JSON.parse(root.text);
  }
  const data = (root && root.data) || {};
  const docContent = data.documentContent || {};
  const checkpoint = docContent.checkpoint || {};
  let contentText = checkpoint.content;
  if (typeof contentText !== "string" || !contentText.trim()) {
    const deltas = docContent.deltas || {};
    const snapshot = deltas && typeof deltas === "object" ? deltas.snapshot : null;
    if (typeof snapshot === "string") contentText = snapshot;
    else if (snapshot && typeof snapshot === "object") contentText = JSON.stringify(snapshot);
  }
  if (typeof contentText !== "string" || !contentText.trim()) {
    return { ok: false, error: "钉钉文档返回数据为空，请确认已登录并具有该表格的查看权限" };
  }

  const workbook = JSON.parse(contentText);
  const workbookContent = workbook.content || {};
  const sheetMetas = Array.isArray(workbook.sheetsMeta) ? workbook.sheetsMeta : [];
  const targetSheetId = String(options.targetSheetId || "").trim();
  const explicitLinkCol = String(options.linkColLetter || "").trim().toUpperCase();
  const filterAccount = String(options.filterAccount || "").trim();
  const teamFilter = options.teamFilter !== undefined ? String(options.teamFilter).trim() : "新浪热点";
  const maxRows = Number(options.maxRows || 500);

  function buildMatrix(rawRows) {
    const matrix = [];
    const imageMap = new Map();
    const rowNumbers = [];
    for (const rowEntry of rawRows || []) {
      if (!Array.isArray(rowEntry) || rowEntry.length < 3) continue;
      const rowNum = Number(rowEntry[0]) + 1;
      const cells = Array.isArray(rowEntry[2]) ? rowEntry[2] : [];
      const rowValues = new Map();
      let maxCol = 0;
      for (const cellEntry of cells) {
        if (!Array.isArray(cellEntry) || cellEntry.length < 2) continue;
        const colNum = Number(cellEntry[0]) + 1;
        if (!Number.isFinite(colNum) || colNum <= 0) continue;
        const parsed = extractDingTalkCellPayload(cellEntry[1] || {});
        rowValues.set(colNum, (parsed.text || parsed.link || "").trim());
        if (parsed.images && parsed.images.length) {
          imageMap.set(`${rowNum}:${colNum}`, parsed.images);
        }
        if (colNum > maxCol) maxCol = colNum;
      }
      if (rowValues.size === 0) continue;
      const row = new Array(maxCol).fill("");
      for (const [colNum, val] of rowValues.entries()) {
        row[colNum - 1] = val;
      }
      matrix.push(row);
      rowNumbers.push(rowNum);
    }
    return { matrix, imageMap, rowNumbers };
  }

  function findHeaderRow(matrix) {
    let bestIdx = 0;
    let bestScore = -1;
    const limit = Math.min(matrix.length, 25);
    const kws = ["账号", "账号名", "账号名称", "正文", "内容", "文案", "链接", "时间", "日期", "素材", "图片", "account", "content", "link"];
    for (let r = 0; r < limit; r++) {
      const norms = matrix[r].map(normalizeDingTalkHeader).filter(Boolean);
      let score = 0;
      for (const n of norms) {
        if (kws.some((k) => n.includes(k))) score += 10;
      }
      if (norms.some((n) => ["账号", "账号名", "账号名称", "发布账号", "媒体账号"].some((k) => n.includes(k)))) score += 25;
      if (norms.some((n) => ["正文", "内容", "文案", "content", "copy", "text"].some((k) => n.includes(k)))) score += 25;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = r;
      }
    }
    return bestIdx;
  }

  function matchColumn(headers, keywords, excluded = []) {
    const norms = headers.map(normalizeDingTalkHeader);
    const usable = (text) => text && !excluded.some((word) => text.includes(word));
    for (let i = 0; i < norms.length; i++) {
      if (usable(norms[i]) && keywords.some((k) => norms[i] === k)) return i;
    }
    for (let i = 0; i < norms.length; i++) {
      if (usable(norms[i]) && keywords.some((k) => norms[i].includes(k))) return i;
    }
    return -1;
  }

  function inferLinkColumn(matrix, headerIdx, headers, takenSet) {
    const sampleRows = matrix.slice(headerIdx + 1, Math.min(matrix.length, headerIdx + 8));
    if (!sampleRows.length) return -1;
    let bestIdx = -1;
    let bestHits = 0;
    const maxW = sampleRows.reduce((m, r) => Math.max(m, r.length), 0);
    const skipNames = new Set(["平台", "团队", "账号", "账号名", "账号名称", "发布时间", "时间", "日期", "文案", "正文", "内容", "素材"]);
    for (let c = 0; c < maxW; c++) {
      if (takenSet.has(c)) continue;
      const hn = normalizeDingTalkHeader(headers[c] || "");
      if (skipNames.has(hn) || ["素材", "配图", "物料", "图片", "参考", "账号主页", "账号链接"].some((w) => hn.includes(w))) continue;
      let hits = 0;
      for (const row of sampleRows) {
        const v = String(row[c] || "").trim().toLowerCase();
        if (v.startsWith("http://") || v.startsWith("https://") || v.includes("weibo.com/")) hits++;
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestIdx = c;
      }
    }
    return bestHits >= 2 ? bestIdx : -1;
  }

  function scoreDingTalkAccountCol(headers) {
    const norms = headers.map(normalizeDingTalkHeader);
    let bestIdx = -1;
    let bestScore = -10000;
    for (let i = 0; i < norms.length; i++) {
      const n = norms[i];
      if (!n) continue;
      if (["账号类型", "账号类别", "账号属性", "账号id", "账号uid", "账号链接", "账号主页", "类型", "类别"].includes(n)) continue;
      let score = -10000;
      if (["account", "账号", "账号名", "账号名称", "发布账号", "媒体账号", "账户名", "账户名称"].includes(n)) score = 100;
      else if (["账号名称", "账号名", "发布账号", "媒体账号", "账户名"].some((k) => n.startsWith(k) || n.endsWith(k))) score = 60;
      else if (n.includes("账号") || n.includes("账户")) score = 40;
      else if (["名称", "作者", "用户", "博主"].includes(n)) score = 30;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestScore > 0 ? bestIdx : -1;
  }

  function scoreDingTalkContentCol(headers) {
    const norms = headers.map(normalizeDingTalkHeader);
    const briefExcl = ["brief", "bf", "方向", "要求", "说明", "分类", "标签", "类型", "分组", "大纲", "指南", "提示", "建议", "备注"];
    let bestIdx = -1;
    let bestScore = -10000;
    for (let i = 0; i < norms.length; i++) {
      const n = norms[i];
      if (!n) continue;
      let score = -10000;
      if (["content", "copy", "text", "文案", "正文", "微博正文", "微博文案", "文本文案", "博文文案", "博文正文", "博文内容", "发布内容"].includes(n)) score = 100;
      else if ((n.includes("文案") || n.includes("正文")) && !briefExcl.some((b) => n.includes(b))) score = 60;
      else if ((n.includes("内容") || n.includes("文本")) && !briefExcl.some((b) => n.includes(b))) score = 40;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestScore > 0 ? bestIdx : -1;
  }

  function scoreDingTalkLinkCol(headers) {
    const norms = headers.map(normalizeDingTalkHeader);
    let bestIdx = -1;
    let bestScore = -10000;
    for (let i = 0; i < norms.length; i++) {
      const n = norms[i];
      if (!n) continue;
      if (["素材", "配图", "物料", "图片", "参考", "账号链接", "账号主页"].some((w) => n.includes(w))) continue;
      let score = -10000;
      if (["微博链接", "博文链接", "回写", "回执", "反馈链接", "发布链接", "上线链接", "已发链接"].some((w) => n.includes(w))) score = 100;
      else if (["原文链接", "跳转链接", "视频链接", "来源链接", "原链接", "首评链接", "评论链接", "分享链接"].some((w) => n.includes(w))) score = 20;
      else if (["link", "链接", "网址", "url", "反馈", "微博地址", "博文地址", "发布地址"].includes(n)) score = 90;
      else if (["link", "链接", "网址", "url", "反馈", "微博地址", "博文地址", "发布地址"].some((w) => n.endsWith(w))) score = 70;
      else if (n.includes("链接") || n.includes("url") || n.includes("反馈")) score = 40;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestScore > 0 ? bestIdx : -1;
  }

  function buildCandidate(sheetId, meta) {
    const sheetContent = workbookContent[sheetId] || {};
    const rawRows = sheetContent.rows || [];
    const { matrix, imageMap, rowNumbers } = buildMatrix(rawRows);
    if (!matrix.length) return null;

    // 收集钉钉表格浮动图片层 (workbook.modules.float / sheetContent.float)
    const floatImagesByRow = new Map();
    const floatSources = [
      workbook?.modules?.float,
      sheetContent?.modules?.float,
      sheetContent?.float,
    ];
    for (const floatMap of floatSources) {
      if (!floatMap || typeof floatMap !== "object") continue;
      for (const entry of Object.values(floatMap)) {
        if (!entry || typeof entry !== "object") continue;
        const range = Array.isArray(entry.range) ? entry.range : null;
        if (!range || String(range[0] || "") !== sheetId) continue;
        const row0 = Number(range[1]);
        if (!Number.isInteger(row0) || row0 < 0) continue;
        const rowNum = row0 + 1;
        const payloadObj = entry.payload && typeof entry.payload === "object" ? entry.payload : entry;
        const rawImgs = [];
        if (payloadObj.type === "asl" && payloadObj.data) {
          rawImgs.push(...extractDingTalkAslText(payloadObj.data).images);
        } else {
          for (const cand of [payloadObj.src, payloadObj.url, payloadObj.imageUrl, payloadObj.imgUrl]) {
            if (typeof cand === "string" && cand.trim()) rawImgs.push(cand);
          }
        }
        for (const rawImg of rawImgs) {
          const norm = normalizeDingTalkImageUrl(rawImg);
          if (!norm) continue;
          const list = floatImagesByRow.get(rowNum) || [];
          if (!list.includes(norm)) list.push(norm);
          floatImagesByRow.set(rowNum, list);
        }
      }
    }

    const headerIdx = findHeaderRow(matrix);
    const headers = matrix[headerIdx] || [];
    const accountCol = scoreDingTalkAccountCol(headers);
    const contentCol = scoreDingTalkContentCol(headers);
    const forceLinkCol = Boolean(options?.forceLinkCol);
    const explicitLinkColIdx = /^[A-Z]+$/.test(explicitLinkCol)
      ? Array.from(explicitLinkCol).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1
      : -1;
    let linkCol = -1;
    let linkColSource = "";
    if (forceLinkCol && explicitLinkColIdx >= 0 && explicitLinkColIdx !== accountCol && explicitLinkColIdx !== contentCol) {
      linkCol = explicitLinkColIdx;
      linkColSource = "手动指定列";
    } else {
      linkCol = scoreDingTalkLinkCol(headers);
      linkColSource = linkCol !== -1 ? "表头匹配" : "";
    }
    const timeCol = matchColumn(headers, ["time", "时间", "日期", "发布时间", "排期"]);
    const materialCol = matchColumn(headers, ["素材", "物料", "图片", "配图", "image", "photo", "media"]);
    const teamCol = matchColumn(headers, ["分组", "团队", "所属团队", "负责团队", "执行团队", "部门", "组别", "team", "group"]);
    const effectiveTeamFilterTokens = String(options.filterTeam || teamFilter || "")
      .split(/[,，、/|\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (linkCol === -1 && accountCol === 2 && contentCol === 4 && headers.length >= 7 && timeCol !== 6 && materialCol !== 6) {
      linkCol = 6;
      linkColSource = "位置推断";
    }
    if (linkCol === -1) {
      const taken = new Set([accountCol, contentCol, timeCol, materialCol].filter((x) => x !== -1));
      linkCol = inferLinkColumn(matrix, headerIdx, headers, taken);
      if (linkCol !== -1) linkColSource = "已有链接推断";
    }
    if (linkCol === -1 && explicitLinkColIdx >= 0) {
      linkCol = explicitLinkColIdx;
      linkColSource = "手动指定列";
    }
    if (accountCol === -1 || contentCol === -1 || linkCol === -1) return null;

    const rowMapByNum = new Map();
    for (let i = 0; i < matrix.length; i++) {
      rowMapByNum.set(rowNumbers[i] || i + 1, matrix[i]);
    }
    const resolveDingTalkTime = (rawCellVal, rowNum1) => {
      const s = String(rawCellVal === null || rawCellVal === undefined ? "" : rawCellVal).trim();
      if (!s) return "";
      if (s.startsWith("=")) {
        const serial = evaluateSpreadsheetTimeFormula(
          s,
          (refRow1, refCol0) => rowMapByNum.get(refRow1)?.[refCol0] ?? "",
          new Set([`${rowNum1}:${timeCol}`])
        );
        if (Number.isFinite(serial)) return normalizeDingTalkTime(serial, true);
      }
      return normalizeDingTalkTime(s);
    };

    const tasks = [];
    let totalDataRows = 0;
    let skippedByTeam = 0;
    let skippedByLink = 0;
    let skippedByEmptyContent = 0;
    let currentAccount = "";
    let currentTime = "";
    let currentTeam = "";
    for (let i = headerIdx + 1; i < matrix.length; i++) {
      const rowNum = rowNumbers[i] || i + 1;
      const row = matrix[i] || [];
      if (teamCol !== -1) {
        const teamVal = String(row[teamCol] || "").trim();
        if (teamVal) currentTeam = teamVal;
        if (effectiveTeamFilterTokens.length > 0) {
          const teamLower = String(currentTeam || "").toLowerCase();
          if (!teamLower || !effectiveTeamFilterTokens.some((tok) => teamLower.includes(tok) || tok.includes(teamLower))) {
            skippedByTeam++;
            continue;
          }
        }
      }
      const acctVal = String(row[accountCol] || "").trim();
      if (acctVal) currentAccount = acctVal;
      if (!currentAccount) continue;

      const contentVal = String(row[contentCol] || "").trim();
      const linkVal = String(row[linkCol] || "").trim();
      const rawTimeVal = timeCol !== -1 ? resolveDingTalkTime(row[timeCol], rowNum) : "";
      if (rawTimeVal) currentTime = rawTimeVal;
      const timeVal = rawTimeVal || currentTime;
      const rowImages = [];
      if (materialCol !== -1) {
        for (const img of imageMap.get(`${rowNum}:${materialCol + 1}`) || []) {
          if (!rowImages.includes(img)) rowImages.push(img);
        }
      }
      const maxColScan = Math.max(row.length, headers.length, 20);
      for (let c = 0; c < maxColScan; c++) {
        if (c === accountCol || c === contentCol || c === linkCol || c === timeCol || c === materialCol) continue;
        if (materialCol !== -1 && linkCol !== -1 && c > linkCol) continue;
        const colHeaderText = String(headers[c] || "").trim();
        if (colHeaderText && /备注|说明|注意|要求|规则|提示|参考|网盘|素材包/i.test(colHeaderText)) continue;
        for (const img of imageMap.get(`${rowNum}:${c + 1}`) || []) {
          if (!rowImages.includes(img)) rowImages.push(img);
        }
      }
      for (const fImg of floatImagesByRow.get(rowNum) || []) {
        if (!rowImages.includes(fImg)) rowImages.push(fImg);
      }

      if (contentVal) totalDataRows++;

      // 兼容纯配图续行（同账号紧邻下一行无正文/时间/链接但有配图，支持连续多行续行）合并到上一条任务
      if (!contentVal && !linkVal && !rawTimeVal && rowImages.length > 0 && tasks.length > 0) {
        const prev = tasks[tasks.length - 1];
        const prevLastRow = prev._lastMergedRow || prev.row;
        if (prevLastRow + 1 === rowNum && prev.account === currentAccount) {
          for (const img of rowImages) {
            if (!prev.imgUrls.includes(img)) prev.imgUrls.push(img);
          }
          prev._lastMergedRow = rowNum;
          continue;
        }
      }

      if (!contentVal) {
        skippedByEmptyContent++;
        continue;
      }
      if (linkVal) {
        skippedByLink++;
        continue;
      }
      if (filterAccount && !currentAccount.includes(filterAccount) && !filterAccount.includes(currentAccount)) {
        continue;
      }

      tasks.push({
        row: rowNum,
        account: currentAccount,
        team: currentTeam,
        content: contentVal,
        time: timeVal,
        targetCell: `${colNumToLetters(linkCol + 1)}${rowNum}`,
        targetSheetId: sheetId,
        sheetName: (meta && (meta.title || meta.name)) || sheetId,
        link: "",
        imgUrls: rowImages,
        materialCol: materialCol !== -1 ? colNumToLetters(materialCol + 1) : "",
        provider: "DingTalk",
        writeSnapshot: {
          sheetId,
          row: rowNum,
          contentCol,
          accountCol,
          linkCol,
          headerRow: rowNumbers[headerIdx] || (headerIdx + 1),
          content: contentVal,
          account: currentAccount,
          link: "",
        },
      });
      if (tasks.length >= maxRows) break;
    }

    const titleNorm = normalizeDingTalkHeader((meta && (meta.title || meta.name)) || "");
    const headerNorms = headers.map(normalizeDingTalkHeader);
    let score = totalDataRows || tasks.length;
    if (titleNorm.includes("运营文案")) score += 220;
    if (titleNorm.includes("资源包")) score += 40;
    if (titleNorm.includes("媒介")) score -= 220;
    if (headerNorms.includes("平台")) score += 60;
    if (headerNorms.includes("团队")) score += 30;
    if (headerNorms.includes("账号") || headerNorms.includes("账号名称")) score += 80;
    if (headerNorms.includes("文案") || headerNorms.includes("内容") || headerNorms.includes("正文")) score += 80;
    if (headerNorms.includes("素材")) score += 40;
    if (headerNorms.some((n) => n.includes("brief"))) score -= 40;
    if (headerNorms.some((n) => n.startsWith("http") || n.includes("weibocom"))) score -= 120;

    return {
      sheetId,
      sheetName: (meta && (meta.title || meta.name)) || sheetId,
      isMediaSheet: titleNorm.includes("媒介"),
      linkColLetterUsed: colNumToLetters(linkCol + 1),
      linkColSource,
      tasks,
      score,
      stats: {
        rows: Math.max(0, matrix.length - headerIdx - 1),
        skippedByTeam,
        skippedByLink,
        skippedByEmptyContent,
        matched: tasks.length,
      },
    };
  }

  const candidateIds = [];
  const metaById = new Map();
  for (const m of sheetMetas) {
    const sid = String((m && m.id) || "").trim();
    if (sid && !candidateIds.includes(sid)) candidateIds.push(sid);
    if (sid) metaById.set(sid, m);
  }
  for (const key of Object.keys(workbookContent)) {
    const sid = String(key || "").trim();
    if (sid && !candidateIds.includes(sid)) candidateIds.push(sid);
  }

  if (targetSheetId) {
    const exactId = candidateIds.find((id) => {
      const meta = metaById.get(id);
      return id === targetSheetId || (meta && (meta.title === targetSheetId || meta.name === targetSheetId));
    });
    if (!exactId) {
      return { ok: false, error: `未找到指定钉钉子表 [${targetSheetId}]，已阻断扫描` };
    }
    const picked = buildCandidate(exactId, metaById.get(exactId));
    if (!picked) {
      return { ok: false, error: `指定钉钉子表 [${targetSheetId}] 没有可识别的账号/文案/链接列，已阻断扫描` };
    }
    return {
      ok: true,
      provider: "DingTalk",
      sheetName: picked.sheetName,
      sheetId: picked.sheetId,
      linkColLetterUsed: picked.linkColLetterUsed,
      linkColSource: picked.linkColSource,
      tasks: picked.tasks,
    };
  }

  const candidates = [];
  for (const sid of candidateIds) {
    const cand = buildCandidate(sid, metaById.get(sid));
    if (cand) candidates.push(cand);
  }

  if (!candidates.length) {
    return { ok: false, error: "钉钉表格未检测到包含「账号/文案/链接」的有效工作表" };
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  const nonMediaWithTasks = candidates.filter((c) => !c.isMediaSheet && c.tasks.length > 0);
  const mergedTasks = nonMediaWithTasks.length > 0
    ? nonMediaWithTasks.flatMap((c) => c.tasks).slice(0, maxRows)
    : best.tasks;

  const scanSummary = (nonMediaWithTasks.length > 0 ? nonMediaWithTasks : [best])
    .map((c) => `${c.sheetName}(总${c.stats.rows}行/非${teamFilter || "目标"}团队跳过${c.stats.skippedByTeam}/已填链接跳过${c.stats.skippedByLink}/空正文跳过${c.stats.skippedByEmptyContent}/命中${c.stats.matched})`)
    .join("；");

  return {
    ok: true,
    provider: "DingTalk",
    sheetName: best.sheetName,
    sheetId: best.sheetId,
    linkColLetterUsed: best.linkColLetterUsed,
    linkColSource: best.linkColSource,
    tasks: mergedTasks,
    scanSummary,
  };
}

function normalizeDingTalkCellText(raw) {
  let s = String(raw || "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
  // 钉钉表格 Ctrl+C 复制含换行的单元格时可能带 RFC-4180 外层双引号包裹
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"') && s.includes("\n")) {
    s = s.slice(1, -1).replace(/""/g, '"').trim();
  }
  return s;
}

function dingTalkCellWriteMatches(actual, expected) {
  const left = normalizeDingTalkCellText(actual);
  const right = normalizeDingTalkCellText(expected);
  return Boolean(right) && left === right;
}

function isDingTalkIncrementalUrlSubset(actual, expected) {
  const left = normalizeDingTalkCellText(actual);
  const right = normalizeDingTalkCellText(expected);
  if (!left || !right || left === right) return false;
  const leftLines = left.split("\n").map((s) => s.trim()).filter(Boolean);
  const rightLines = right.split("\n").map((s) => s.trim()).filter(Boolean);
  if (leftLines.length === 0 || rightLines.length <= leftLines.length) return false;
  const urlRe = /^https?:\/\/\S+$/i;
  if (!leftLines.every((u) => urlRe.test(u))) return false;
  const rightSet = new Set(rightLines);
  return leftLines.every((u) => rightSet.has(u));
}

function shouldCommitDingTalkNameBox(inp, targetAddr) {
  if (!inp || !inp.foundInp || !inp.focused) return false;
  return String(inp.val || "").trim().toUpperCase() === String(targetAddr || "").trim().toUpperCase();
}

function readDingTalkCellFromPayload(payload, targetSheetId, rowNum, colNum) {
  let root = payload;
  if (root && typeof root.text === "string" && !(root.data && root.data.documentContent)) {
    root = JSON.parse(root.text);
  }
  const docContent = root?.data?.documentContent || {};
  const checkpoint = docContent.checkpoint || {};
  let contentText = checkpoint.content;
  if (typeof contentText !== "string" || !contentText.trim()) {
    const snapshot = docContent.deltas?.snapshot;
    if (typeof snapshot === "string") contentText = snapshot;
    else if (snapshot && typeof snapshot === "object") contentText = JSON.stringify(snapshot);
  }
  if (typeof contentText !== "string" || !contentText.trim()) return "";
  const workbook = JSON.parse(contentText);
  const workbookContent = workbook.content || {};
  if (targetSheetId && !workbookContent[targetSheetId]) return "";
  const sheetIds = targetSheetId ? [targetSheetId] : Object.keys(workbookContent);
  for (const sid of sheetIds) {
    const rawRows = workbookContent[sid]?.rows || [];
    for (const rowEntry of rawRows) {
      if (!Array.isArray(rowEntry) || Number(rowEntry[0]) + 1 !== rowNum) continue;
      for (const cellEntry of rowEntry[2] || []) {
        if (!Array.isArray(cellEntry) || Number(cellEntry[0]) + 1 !== colNum) continue;
        const parsed = extractDingTalkCellPayload(cellEntry[1] || {});
        return (parsed.text || parsed.link || "").trim();
      }
    }
  }
  return "";
}

async function fetchDingTalkDocumentPayloadInTab(tabId, timeoutMs = 15000, options = {}) {
  const apiUrl = "https://alidocs.dingtalk.com/api/document/data";
  const body = {
    pageMode: 2,
    orgGrayKeys: ["enable_notable_frontend"],
    enableSlice: true,
    anchor: { needSheetSkeleton: true },
  };

  const maxAttempts = Number.isFinite(options?.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 15;
  let lastDiag = [];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options?.signal?.aborted) {
      throw new Error("钉钉文档拉取已中止");
    }
    const allowFallback = attempt >= 3;
    let timerId = null;
    const execPromise = chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: async (url, reqBody, allowTopFallback) => {
        const href = String(window.location.href || "");
        const isSheetFrame = href.includes("/spreadsheetv2/") || href.includes("/sheet");
        if (!isSheetFrame && !allowTopFallback) {
          const iframes = Array.from(document.querySelectorAll("iframe"))
            .map((el) => el.src || el.getAttribute("src") || "")
            .filter(Boolean);
          return { isSheetFrame: false, skipped: true, href, iframes };
        }
        try {
          const parsedHref = new URL(href);
          const docKey = parsedHref.searchParams.get("docKey") || parsedHref.searchParams.get("docId") || "";
          const pathMatch = parsedHref.pathname.match(/\/spreadsheetv2\/([^/]+)/);
          const dentryKey = parsedHref.searchParams.get("dentryKey") || (pathMatch ? pathMatch[1] : "");

          // 从页面已发出的资源记录里提取钉钉自身请求 /api/document/data 的完整 URL（含 query）
          const perfUrls = (typeof performance !== "undefined" && performance.getEntriesByType)
            ? performance.getEntriesByType("resource")
                .map((e) => String(e?.name || ""))
                .filter((n) => n.includes("/api/document/data"))
            : [];

          const candidateRequests = [];
          for (const pu of perfUrls) {
            candidateRequests.push({ url: pu, extraHeaders: true, includeKeysInBody: false, disableSlice: true });
            candidateRequests.push({ url: pu, extraHeaders: true, includeKeysInBody: false, disableSlice: false });
          }
          if (docKey) {
            candidateRequests.push({ url: `${url}?docKey=${encodeURIComponent(docKey)}`, extraHeaders: true, includeKeysInBody: false, disableSlice: false });
          }
          candidateRequests.push({ url, extraHeaders: true, includeKeysInBody: false, disableSlice: false });
          candidateRequests.push({ url, extraHeaders: true, includeKeysInBody: true, disableSlice: true });

          let lastStatus = 0;
          let lastText = "";
          for (const cand of candidateRequests) {
            const headers = {
              accept: "application/json, text/plain, */*",
              "content-type": "application/json",
            };
            if (cand.extraHeaders) {
              if (docKey) headers["a-doc-key"] = docKey;
              if (dentryKey) headers["a-dentry-key"] = dentryKey;
            }
            const baseBody = cand.disableSlice
              ? { ...reqBody, enableSlice: false }
              : reqBody;
            const payloadObj = cand.includeKeysInBody
              ? { ...baseBody, ...(docKey ? { docKey } : {}), ...(dentryKey ? { dentryKey } : {}) }
              : baseBody;
            const resp = await fetch(cand.url, {
              method: "POST",
              credentials: "include",
              cache: "no-store",
              headers,
              body: JSON.stringify(payloadObj),
            });
            lastStatus = resp.status;
            const text = await resp.text();
            lastText = text;
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch (_) {}
            const hasContent = Boolean(
              parsed?.data?.documentContent?.checkpoint?.content ||
              parsed?.data?.documentContent?.deltas?.snapshot
            );
            if (hasContent) {
              return {
                isSheetFrame,
                href,
                status: resp.status,
                hasContent: true,
                snippet: "",
                payload: parsed,
              };
            }
          }
          return {
            isSheetFrame,
            href,
            status: lastStatus,
            hasContent: false,
            snippet: `docKey=${docKey || "none"} dentry=${dentryKey || "none"} perf=${perfUrls.length} ${lastText.slice(0, 140)}`,
            payload: null,
          };
        } catch (err) {
          return { isSheetFrame, href, error: err?.message || String(err) };
        }
      },
      args: [apiUrl, body, allowFallback],
    });
    const monotonicNow = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
    const injectStart = monotonicNow();
    if (timeoutMs > 0) execPromise.catch(() => {});
    const frameResults = await (timeoutMs > 0
      ? Promise.race([
          execPromise,
          new Promise((_, reject) => {
            let syncGuard = true;
            timerId = setTimeout(() => {
              if (syncGuard) return;
              reject(new Error(`钉钉文档接口拉取超时 (${Math.round(timeoutMs / 1000)}秒)`));
            }, timeoutMs);
            syncGuard = false;
          }),
        ])
      : execPromise
    )
      .catch((err) => [{ result: { error: `executeScript failed: ${err?.message || String(err)}` } }])
      .finally(() => {
        if (timerId) clearTimeout(timerId);
      });

    const results = (frameResults || []).map((r) => r?.result).filter(Boolean);
    lastDiag = results;
    const sheetHit = results.find((r) => r.isSheetFrame && r.hasContent);
    if (sheetHit) return sheetHit.payload;

    const anyHit = results.find((r) => r.hasContent);
    if (anyHit) return anyHit.payload;

    await new Promise((r) => setTimeout(r, 400));
  }

  const diagSummary = lastDiag
    .map((r) => {
      if (r.error) return `[err:${r.error}]`;
      const extra = r.iframes?.length ? ` iframes=${r.iframes.join(",")}` : "";
      const snip = r.snippet ? ` resp=${r.snippet}` : "";
      return `[${r.href || "?"} status=${r.status ?? "skip"}${extra}${snip}]`;
    })
    .join(" | ");
  throw new Error(`未能在钉钉文档标签页中读取到表格数据 (${diagSummary || "无frame返回"})`);
}

async function scanDingTalkDocTab(tabId, options = {}) {
  const payload = await fetchDingTalkDocumentPayloadInTab(tabId);
  return parseDingTalkDocumentPayload(payload, options);
}

async function sendCdpKeyEnter(tabId) {
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    text: "\r",
    unmodifiedText: "\r",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
}

async function sendCdpCtrlA(tabId) {
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyDown",
    modifiers: 2,
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    commands: ["selectAll"],
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers: 2,
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
  });
}

async function sendCdpCtrlC(tabId) {
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyDown",
    modifiers: 2,
    key: "c",
    code: "KeyC",
    windowsVirtualKeyCode: 67,
    nativeVirtualKeyCode: 67,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers: 2,
    key: "c",
    code: "KeyC",
    windowsVirtualKeyCode: 67,
    nativeVirtualKeyCode: 67,
  });
}

async function sendCdpCtrlV(tabId) {
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyDown",
    modifiers: 2,
    key: "v",
    code: "KeyV",
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers: 2,
    key: "v",
    code: "KeyV",
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
  });
}

async function armDingTalkCopyCapture(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: () => {
      const href = String(window.location.href || "");
      if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return null;
      window.__dingtalkClipCaptured = "";
      if (!window.__dingtalkCopyHooked) {
        window.__dingtalkCopyHooked = true;
        document.addEventListener("copy", (e) => {
          try {
            const origSet = e.clipboardData?.setData?.bind(e.clipboardData);
            if (origSet) {
              e.clipboardData.setData = function (type, val) {
                const lowerType = String(type || "").toLowerCase();
                if (lowerType === "text/plain" && val) {
                  window.__dingtalkClipCaptured = String(val);
                } else if (lowerType === "text/html" && val && !window.__dingtalkClipCaptured) {
                  const stripped = String(val)
                    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
                    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
                    .replace(/<!--[\s\S]*?-->/g, " ")
                    .replace(/<[^>]+>/g, " ")
                    .trim();
                  if (stripped && !stripped.startsWith("{")) {
                    window.__dingtalkClipCaptured = stripped;
                  }
                }
                return origSet(type, val);
              };
            }
          } catch (_) {}
        }, true);
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
          navigator.clipboard.writeText = async function (txt) {
            if (txt) window.__dingtalkClipCaptured = String(txt);
            return origWrite(txt);
          };
        }
        if (navigator.clipboard && typeof navigator.clipboard.write === "function") {
          const origWriteItems = navigator.clipboard.write.bind(navigator.clipboard);
          navigator.clipboard.write = async function (items) {
            try {
              for (const item of items || []) {
                if (item?.types?.includes("text/plain")) {
                  const blob = await item.getType("text/plain");
                  const txt = await blob.text();
                  if (txt) window.__dingtalkClipCaptured = String(txt);
                }
              }
            } catch (_) {}
            return origWriteItems(items);
          };
        }
      }
      return true;
    },
  }).catch(() => []);
}

async function readDingTalkCopyCapture(tabId, options = {}) {
  const ignoreSystemClipboard = Boolean(options?.ignoreSystemClipboard);
  const frameResults = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: async (skipSysClip) => {
      const href = String(window.location.href || "");
      if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return null;
      const captured = String(window.__dingtalkClipCaptured || "").trim();
      if (captured && !/^\{"cid":/.test(captured)) return captured;
      if (skipSysClip) return "";
      try {
        if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
          const txt = await Promise.race([
            navigator.clipboard.readText(),
            new Promise((resolve) => setTimeout(() => resolve(""), 2000)),
          ]);
          if (txt && txt.trim()) return txt.trim();
        }
      } catch (_) {}
      return "";
    },
    args: [ignoreSystemClipboard],
  }).catch(() => []);
  return (frameResults || []).map((r) => r?.result).find((v) => typeof v === "string" && v.trim()) || "";
}

async function ensureDingTalkNameBoxInput(tabId, targetAddr, options = {}) {
  const selectAll = Boolean(options?.selectAll);
  const clearFirst = Boolean(options?.clear);
  const frameResults = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: async (addr, shouldSelectAll, shouldClear) => {
      const href = String(window.location.href || "");
      if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return null;
      let inp = document.querySelector('input[data-testid="SelectionEditContainer"]');
      if (!inp) {
        const divBox = document.querySelector('div.sc-dcJsrY, [data-role="namebox"], [class*="namebox" i]');
        if (divBox) {
          divBox.click();
          await new Promise((r) => setTimeout(r, 150));
          inp = document.querySelector('input[data-testid="SelectionEditContainer"]');
        }
      }
      const active = document.activeElement;
      const activeTag = active ? `${active.tagName}.${String(active.getAttribute?.("data-testid") || active.className || "").slice(0, 24)}` : "none";
      if (!inp) {
        return { foundInp: false, activeTag, val: "", focused: false };
      }
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      if (shouldClear && inp.value) {
        if (setter) setter.call(inp, "");
        else inp.value = "";
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (addr && (inp.value || "").trim().toUpperCase() !== addr) {
        if (setter) setter.call(inp, addr);
        else inp.value = addr;
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (shouldSelectAll && inp.value) {
        try {
          if (typeof inp.select === "function") inp.select();
          if (typeof inp.setSelectionRange === "function") inp.setSelectionRange(0, inp.value.length);
        } catch (_) {}
      }
      return { foundInp: true, activeTag, val: String(inp.value || "").trim(), focused: document.activeElement === inp };
    },
    args: [targetAddr || "", selectAll, clearFirst],
  }).catch(() => []);
  return (frameResults || []).map((r) => r?.result).find(Boolean) || { foundInp: false, activeTag: "no-frame", val: "" };
}

async function inspectDingTalkSheetState(tabId) {
  const frameResults = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: () => {
      const href = String(window.location.href || "");
      if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return null;

      let currentAddr = "";
      const testIdInp = document.querySelector('input[data-testid="SelectionEditContainer"]');
      if (testIdInp && /^[A-Z]+\d+$/i.test((testIdInp.value || "").trim())) {
        currentAddr = testIdInp.value.trim().toUpperCase();
      } else {
        const selectors = ['div.sc-dcJsrY', '[data-role="namebox"]', '[class*="namebox"]', '[class*="NameBox"]', '[class*="name-box"]'];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          const txt = (el?.innerText || el?.textContent || "").trim().toUpperCase();
          if (/^[A-Z]+\d+$/.test(txt)) {
            currentAddr = txt;
            break;
          }
        }
      }

      // 尝试从钉钉顶部公式栏读回当前选中单元格内容（仅匹配真实可编辑输入节点，避开“公式”菜单按钮与名称框）
      let formulaValue = "";
      const formulaNodes = Array.from(document.querySelectorAll(
        '[class*="formula" i] [contenteditable="true"], [class*="formula" i] textarea, [class*="formula" i] input, [data-testid*="formula" i][contenteditable="true"], [data-testid*="formula" i] textarea, [data-testid*="formula" i] input, [aria-label*="公式" i] [contenteditable="true"], [aria-label*="公式" i] textarea, [aria-label*="公式" i] input'
      )).filter((node) => {
        if (node.getAttribute?.("data-testid") === "SelectionEditContainer") return false;
        if (typeof node.getBoundingClientRect === "function") {
          const rect = node.getBoundingClientRect();
          if (rect && rect.width === 0 && rect.height === 0) return false;
        }
        return true;
      });
      for (const node of formulaNodes) {
        const txt = String(node.value !== undefined ? node.value : (node.innerText || node.textContent || "")).trim();
        if (txt && txt !== "公式" && txt.toLowerCase() !== "fx") {
          formulaValue = txt;
          break;
        }
      }

      // 读取当前激活的子表 Tab 名称（用于防跨子表误写校验）
      let activeSheetTitle = "";
      const activeTabSelectors = [
        '[role="tab"][aria-selected="true"]',
        '[class*="sheet-tab" i][class*="active" i]',
        '[class*="sheet-tab" i][class*="selected" i]',
        '[class*="SheetTab"][class*="active"]',
        '[class*="tab-item" i][class*="active" i]',
        '[class*="tab" i][class*="active" i]',
        '[class*="tab" i][class*="selected" i]',
        '[aria-selected="true"]',
        '[data-active="true"]',
      ];
      for (const sel of activeTabSelectors) {
        const tabEl = document.querySelector(sel);
        const txt = String(tabEl?.innerText || tabEl?.textContent || "").trim();
        if (txt) {
          activeSheetTitle = txt;
          break;
        }
      }

      return { isSheetFrame: true, currentAddr, formulaValue, formulaReadable: formulaNodes.length >= 1, activeSheetTitle };
    },
  }).catch(() => []);
  return (frameResults || []).map((r) => r?.result).find(Boolean) || null;
}

async function sendCdpClick(tabId, x, y) {
  const px = Math.round(Number(x));
  const py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) {
    throw new Error(`CDP点击坐标无效: x=${String(x)}, y=${String(y)}`);
  }
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: px,
    y: py,
    button: "left",
    clickCount: 1,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: px,
    y: py,
    button: "left",
    clickCount: 1,
  });
}

async function getDingTalkNameBoxCoords(tabId) {
  const frameResults = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: () => {
      const href = String(window.location.href || "");
      const isTop = window.self === window.top;
      if (isTop && !href.includes("/spreadsheetv2/") && !href.includes("/sheet")) {
        const iframes = Array.from(document.querySelectorAll("iframe"));
        const sheetIframe = iframes.find((f) => String(f.src || f.getAttribute("src") || "").includes("/spreadsheetv2/"));
        if (sheetIframe) {
          const r = sheetIframe.getBoundingClientRect();
          return { kind: "topOffset", left: r.left, top: r.top };
        }
        return { kind: "topOffset", left: 0, top: 0 };
      }
      if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return null;

      const pickTarget = () => {
        const testIdInp = document.querySelector('input[data-testid="SelectionEditContainer"]');
        if (testIdInp && testIdInp.offsetParent !== null) return testIdInp;

        const selectors = [
          'div.sc-dcJsrY',
          '[data-role="namebox"]',
          '[data-testid*="namebox" i]',
          '[class*="namebox" i]',
          '[class*="name-box" i]',
          'input[type="text"]',
        ];
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (sel === 'input[type="text"]' && rect.top > 180) continue;
            const txt = String(el.value !== undefined ? el.value : (el.innerText || el.textContent || "")).trim();
            if (/^[A-Z]+\d+(?::[A-Z]+\d+)?$/i.test(txt) || sel !== 'input[type="text"]') {
              return el;
            }
          }
        }
        const candidates = Array.from(document.querySelectorAll("div, span, input"))
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.top > 0 && rect.top < 180 && rect.left < 280 && rect.width > 20 && rect.width < 180 && rect.height >= 14 && rect.height <= 45;
          })
          .filter((el) => {
            const txt = String(el.value !== undefined ? el.value : (el.innerText || el.textContent || "")).trim();
            return /^[A-Z]+\d+(?::[A-Z]+\d+)?$/i.test(txt);
          });
        return candidates[0] || null;
      };

      const target = pickTarget();
      if (!target) {
        const nearTopLeft = Array.from(document.querySelectorAll("div, span, input"))
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.top > 0 && rect.top < 160 && rect.left < 240 && rect.width > 15 && rect.height > 12;
          })
          .slice(0, 8)
          .map((el) => `${el.tagName}.${String(el.className || "").slice(0, 24)}=${String(el.value || el.innerText || "").trim().slice(0, 20)}`);
        return { kind: "sheet", found: false, diag: nearTopLeft.join(";") };
      }

      const rect = target.getBoundingClientRect();
      let frameOffsetX = 0;
      let frameOffsetY = 0;
      let hasFrameOffset = false;
      try {
        let win = window;
        while (win && win !== win.top && win.frameElement) {
          const fr = win.frameElement.getBoundingClientRect();
          frameOffsetX += fr.left;
          frameOffsetY += fr.top;
          hasFrameOffset = true;
          win = win.parent;
        }
      } catch (_) {
        hasFrameOffset = false;
      }
      target.focus?.();
      target.click?.();
      return {
        kind: "sheet",
        found: true,
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        frameOffsetX,
        frameOffsetY,
        hasFrameOffset,
        tag: target.tagName,
        text: String(target.value !== undefined ? target.value : (target.innerText || target.textContent || "")).trim(),
      };
    },
  }).catch(() => []);

  const results = (frameResults || []).map((r) => r?.result).filter(Boolean);
  const offset = results.find((r) => r.kind === "topOffset") || { left: 0, top: 0 };
  const sheet = results.find((r) => r.kind === "sheet");
  if (!sheet || !sheet.found) {
    return { found: false, diag: sheet?.diag || "no-sheet-frame" };
  }
  const baseLeft = sheet.hasFrameOffset ? Number(sheet.frameOffsetX || 0) : Number(offset.left || 0);
  const baseTop = sheet.hasFrameOffset ? Number(sheet.frameOffsetY || 0) : Number(offset.top || 0);
  const finalX = Math.round(baseLeft + Number(sheet.x));
  const finalY = Math.round(baseTop + Number(sheet.y));
  if (!Number.isFinite(finalX) || !Number.isFinite(finalY)) {
    return { found: false, diag: `invalid-coords(${offset.left},${offset.top},${sheet.x},${sheet.y})` };
  }
  return {
    found: true,
    x: finalX,
    y: finalY,
    diag: `${sheet.tag}:${sheet.text}`,
  };
}

async function dingTalkPointerAllowed(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.active) return false;
    if (tab.windowId == null || !chrome.windows || typeof chrome.windows.get !== "function") return false;
    const win = await chrome.windows.get(tab.windowId);
    return Boolean(win && win.focused === false);
  } catch (_) {
    return false;
  }
}

function validateDingTalkWriteSnapshot(payload, targetSheetId, coords, snapshot, linkValue, activeSheetTitle) {
  try {
    const missing = [];
    if (!targetSheetId) missing.push("目标子表ID");
    if (!snapshot?.account) missing.push("任务账号");
    if (!snapshot?.content) missing.push("任务正文");
    if (!activeSheetTitle) missing.push("当前激活子表");
    if (missing.length > 0) throw new Error(`缺少${missing.join("、")}`);
    if ((snapshot.sheetId && String(snapshot.sheetId) !== targetSheetId) || (snapshot.row && Number(snapshot.row) !== coords.rowNum)) throw new Error("任务快照子表或行号不一致");
    const root = typeof payload?.text === "string" && !payload?.data?.documentContent ? JSON.parse(payload.text) : payload;
    const doc = root?.data?.documentContent;
    const raw = doc?.checkpoint?.content || doc?.deltas?.snapshot;
    const workbook = typeof raw === "string" ? JSON.parse(raw) : structuredClone(raw);
    const meta = (workbook?.sheetsMeta || []).filter((m) => String(m?.id || "") === targetSheetId);
    const title = String(activeSheetTitle).trim();
    const metaTitle = String(meta[0]?.title || meta[0]?.name || "").trim();
    if (meta.length !== 1 || !metaTitle || metaTitle !== title ||
        workbook.sheetsMeta.filter((m) => String(m?.title || m?.name || "").trim() === title).length !== 1) throw new Error("无法确认当前子表与目标子表一致");
    const rows = workbook?.content?.[targetSheetId]?.rows;
    if (!Array.isArray(rows)) throw new Error("无法读取目标子表");
    const matches = rows.filter((r) => Array.isArray(r) && Number(r[0]) + 1 === coords.rowNum);
    if (matches.length !== 1 || !Array.isArray(matches[0][2])) throw new Error("无法确认目标行");
    const cells = matches[0][2].filter((c) => Array.isArray(c) && Number(c[0]) + 1 === coords.colNum);
    if (cells.length > 1) throw new Error("目标单元格不唯一");
    if (cells.length && (!cells[0][1] || typeof cells[0][1] !== "object" || cells[0][1].formula != null)) throw new Error("目标单元格内容无法验证");
    let existingValue = "";
    let isIncrementalSubset = false;
    if (cells.length) {
      const value = cells[0][1].value;
      const isEmptyStyledCell = value === undefined;
      if (!isEmptyStyledCell && value !== null && typeof value !== "string" && typeof value !== "number" && !(typeof value === "object" && value.type === "asl" && Array.isArray(value.data))) throw new Error("目标单元格内容无法验证");
      const parsed = extractDingTalkCellPayload(cells[0][1]);
      if (parsed.link && !dingTalkCellWriteMatches(parsed.link, linkValue) && !isDingTalkIncrementalUrlSubset(parsed.link, linkValue)) throw new Error("目标单元格已有不同链接，禁止覆盖");
      const actual = String(parsed.text || parsed.link || "").trim();
      const isEmptyAsl = Boolean(value && typeof value === "object" && value.type === "asl" && !actual && !parsed.link && (!parsed.images || parsed.images.length === 0));
      if (parsed.images?.length || (!actual && !isEmptyStyledCell && !isEmptyAsl && value !== null && typeof value === "object")) throw new Error("目标单元格内容无法验证");
      if (actual && !dingTalkCellWriteMatches(actual, linkValue)) {
        if (isDingTalkIncrementalUrlSubset(actual, linkValue)) {
          isIncrementalSubset = true;
        } else {
          throw new Error("目标单元格已有不同内容，禁止覆盖");
        }
      }
      existingValue = actual;
      if (actual) matches[0][2] = matches[0][2].filter((c) => c !== cells[0]);
    }
    const parsed = parseDingTalkDocumentPayload({ data: { documentContent: { checkpoint: { content: JSON.stringify(workbook) } } } }, { targetSheetId, linkColLetter: coords.normAddr.replace(/\d+$/, ""), forceLinkCol: true, teamFilter: "", maxRows: Number.MAX_SAFE_INTEGER });
    const task = parsed.ok && parsed.tasks.find((t) => t.targetCell === coords.normAddr);
    if (!task || task.account !== String(snapshot.account).trim() || task.content !== String(snapshot.content).trim()) throw new Error("目标行账号或正文与任务快照不一致");
    if (existingValue) {
      return isIncrementalSubset
        ? { ok: true, incremental: true, value: existingValue }
        : { ok: true, idempotent: true, value: existingValue };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `钉钉写前校验失败：${err?.message || String(err)}` };
  }
}

async function ensureDingTalkActiveSheet(tabId, targetSheetId, payload, currentTitle) {
  if (!targetSheetId || !payload) return false;
  try {
    const root = typeof payload?.text === "string" && !payload?.data?.documentContent ? JSON.parse(payload.text) : payload;
    const raw = root?.data?.documentContent?.checkpoint?.content || root?.data?.documentContent?.deltas?.snapshot;
    const workbook = typeof raw === "string" ? JSON.parse(raw) : raw;
    const meta = (workbook?.sheetsMeta || []).find((m) => String(m?.id || "") === String(targetSheetId));
    const targetTitle = String(meta?.title || meta?.name || "").trim();
    if (!targetTitle || String(currentTitle || "").trim() === targetTitle) return false;

    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: (expectedTitle) => {
        const href = String(window.location.href || "");
        if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return false;
        const selectors = [
          '[role="tab"]',
          '[class*="sheet-tab"]',
          '[class*="SheetTab"]',
          '[class*="tab-item"]',
        ];
        for (const sel of selectors) {
          const tabs = Array.from(document.querySelectorAll(sel));
          const hit = tabs.find((el) => String(el.innerText || el.textContent || "").trim() === expectedTitle);
          if (hit) {
            hit.click();
            return true;
          }
        }
        return false;
      },
      args: [targetTitle],
    }).catch(() => []);
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const st = await inspectDingTalkSheetState(tabId);
      if (st && String(st.activeSheetTitle || "").trim() === targetTitle) return true;
    }
  } catch (_) {}
  return false;
}

const dingTalkTabWriteQueues = new Map();
function releaseStuckDingTalkWriteTab(tabId) {
  const key = String(tabId || "default");
  dingTalkTabWriteQueues.delete(key);
  if (globalThis.__dingTalkDebuggerOwners && typeof globalThis.__dingTalkDebuggerOwners.delete === "function") {
    globalThis.__dingTalkDebuggerOwners.delete(tabId);
  }
  if (typeof chrome !== "undefined" && chrome?.debugger?.detach && tabId) {
    chrome.debugger.detach({ tabId }).catch(() => {});
  }
  for (const [docKey, managedId] of managedBackgroundDocTabs.entries()) {
    if (managedId === tabId || resolveLiveTabId(managedId) === tabId) {
      managedBackgroundDocTabs.delete(docKey);
    }
  }
}
function withDingTalkTabWriteLock(tabId, operation) {
  const key = String(tabId || "default");
  const prev = dingTalkTabWriteQueues.get(key) || Promise.resolve();
  const run = prev.then(operation, operation);
  const cleanup = run.then(() => undefined, () => undefined);
  dingTalkTabWriteQueues.set(key, cleanup);
  cleanup.finally(() => {
    if (dingTalkTabWriteQueues.get(key) === cleanup) dingTalkTabWriteQueues.delete(key);
  });
  return run;
}

// 当用户已打开腾讯文档时，改用插件专属后台托管页写入，让云端通过 WebSocket 实时推送到用户页面，无需手动刷新即可看到写回链接
const inFlightBackgroundTencentTabs = new Map();
const BG_TENCENT_TAB_CLEANUP_ALARM = "bgTencentTabCleanup";
const BG_TENCENT_TAB_STORAGE_KEY = "__bgTencentWriteTabs__";
const BG_TENCENT_TAB_IDLE_MS = 120000;
let bgTencentStorageQueue = Promise.resolve();

function withBgTencentStorageLock(operation) {
  const run = bgTencentStorageQueue.then(operation, operation);
  bgTencentStorageQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function scheduleBackgroundTencentTabCleanup(key, tabId, delayMs = BG_TENCENT_TAB_IDLE_MS) {
  const safeDelay = Math.max(1000, Number(delayMs) || BG_TENCENT_TAB_IDLE_MS);
  const expireAt = Date.now() + safeDelay;
  await withBgTencentStorageLock(async () => {
    const stored = await chrome.storage.local.get([BG_TENCENT_TAB_STORAGE_KEY]).catch(() => ({}));
    const map = stored?.[BG_TENCENT_TAB_STORAGE_KEY] && typeof stored[BG_TENCENT_TAB_STORAGE_KEY] === "object"
      ? { ...stored[BG_TENCENT_TAB_STORAGE_KEY] }
      : {};
    map[key] = { tabId, expireAt };
    await chrome.storage.local.set({ [BG_TENCENT_TAB_STORAGE_KEY]: map }).catch(() => {});
    const earliest = Object.values(map)
      .map((item) => Number(item?.expireAt || 0))
      .filter((ts) => ts > 0)
      .sort((a, b) => a - b)[0];
    if (earliest && typeof chrome?.alarms?.create === "function") {
      await Promise.resolve(chrome.alarms.create(BG_TENCENT_TAB_CLEANUP_ALARM, { when: Math.max(Date.now() + 1000, earliest) })).catch(() => {});
    }
  });
}

async function cleanupExpiredBackgroundTencentTabs(now = Date.now()) {
  if (typeof asyncWriteBackState !== "undefined" && asyncWriteBackState.pending > 0) {
    if (typeof chrome?.alarms?.create === "function") {
      await Promise.resolve(chrome.alarms.create(BG_TENCENT_TAB_CLEANUP_ALARM, { when: now + 60000 })).catch(() => {});
    }
    return { closed: 0, remaining: -1, reason: "writeback_busy" };
  }
  return withBgTencentStorageLock(async () => {
    const stored = await chrome.storage.local.get([BG_TENCENT_TAB_STORAGE_KEY]).catch(() => ({}));
    const map = stored?.[BG_TENCENT_TAB_STORAGE_KEY] && typeof stored[BG_TENCENT_TAB_STORAGE_KEY] === "object"
      ? { ...stored[BG_TENCENT_TAB_STORAGE_KEY] }
      : {};
    const keys = Object.keys(map);
    if (keys.length === 0) return { closed: 0, remaining: 0 };

    let closed = 0;
    let changed = false;
    let nextEarliest = Infinity;

    for (const key of keys) {
      const entry = map[key];
      const tabId = Number(entry?.tabId);
      const expireAt = Number(entry?.expireAt || 0);
      if (!tabId || !expireAt) {
        delete map[key];
        changed = true;
        continue;
      }
      if (expireAt > now) {
        if (expireAt < nextEarliest) nextEarliest = expireAt;
        continue;
      }

      const liveId = resolveLiveTabId(tabId);
      const tab = await chrome?.tabs?.get?.(liveId)?.catch?.(() => null);
      if (managedBackgroundDocTabs.get(key) === tabId || managedBackgroundDocTabs.get(key) === liveId) {
        managedBackgroundDocTabs.delete(key);
      }
      ephemeralDocTabIds.delete(tabId);
      ephemeralDocTabIds.delete(liveId);
      delete map[key];
      changed = true;

      // 仅关闭仍处于非激活状态的文档后台托管页；若用户已主动切过去查看或已跳离，不强关
      const expectedDomainRe = key.startsWith("dingtalk:") ? /dingtalk\.com/i : /docs\.qq\.com/i;
      if (tab?.id && !tab.active && expectedDomainRe.test(String(tab.url || ""))) {
        await chrome?.tabs?.remove?.(liveId)?.catch?.(() => {});
        closed += 1;
      }
    }

    if (changed) {
      if (Object.keys(map).length === 0) {
        await chrome.storage.local.remove?.([BG_TENCENT_TAB_STORAGE_KEY])?.catch?.(() => {});
      } else {
        await chrome.storage.local.set({ [BG_TENCENT_TAB_STORAGE_KEY]: map }).catch(() => {});
      }
    }
    if (Number.isFinite(nextEarliest) && typeof chrome?.alarms?.create === "function") {
      await Promise.resolve(chrome.alarms.create(BG_TENCENT_TAB_CLEANUP_ALARM, { when: Math.max(now + 1000, nextEarliest) })).catch(() => {});
    }
    return { closed, remaining: Object.keys(map).length };
  });
}

async function getOrCreateBackgroundTencentWriteTab(docUrl, existingTab) {
  if (!existingTab?.id || ephemeralDocTabIds.has(existingTab.id) || !docUrl || !docUrl.startsWith("http") || typeof chrome?.tabs?.create !== "function") {
    return existingTab;
  }
  const liveUserTab = await chrome.tabs.get(existingTab.id).catch(() => null);
  if (!liveUserTab?.id || liveUserTab.discarded || liveUserTab.status === "unloaded" || isDocLoginRedirectUrl(liveUserTab.url) || !/docs\.qq\.com/i.test(String(liveUserTab.url || ""))) {
    return existingTab;
  }
  const key = `tencent:${docUrl.split("#")[0]}`;
  if (inFlightBackgroundTencentTabs.has(key)) {
    return inFlightBackgroundTencentTabs.get(key);
  }
  const createOrReuse = (async () => {
    let prevId = managedBackgroundDocTabs.get(key);
    if (!prevId) {
      const stored = await chrome.storage.local.get([BG_TENCENT_TAB_STORAGE_KEY]).catch(() => ({}));
      const persistedId = Number(stored?.[BG_TENCENT_TAB_STORAGE_KEY]?.[key]?.tabId || 0);
      if (persistedId) prevId = persistedId;
    }
    if (prevId) {
      const liveId = resolveLiveTabId(prevId);
      const prevTab = await chrome.tabs.get(liveId).catch(() => null);
      if (prevTab?.id && prevTab.id !== existingTab.id && !prevTab.active && !prevTab.discarded && prevTab.status !== "unloaded" && !isDocLoginRedirectUrl(prevTab.url) && /docs\.qq\.com/i.test(String(prevTab.url || ""))) {
        managedBackgroundDocTabs.set(key, prevTab.id);
        ephemeralDocTabIds.add(prevTab.id);
        await scheduleBackgroundTencentTabCleanup(key, prevTab.id);
        return prevTab;
      }
      managedBackgroundDocTabs.delete(key);
      ephemeralDocTabIds.delete(prevId);
      ephemeralDocTabIds.delete(liveId);
    }
    const created = await chrome.tabs.create({ url: docUrl, active: false }).catch(() => null);
    if (!created?.id) return existingTab;
    ephemeralDocTabIds.add(created.id);
    managedBackgroundDocTabs.set(key, created.id);
    if (chrome?.tabs?.update) {
      await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => {});
    }
    const loaded = await waitForTabLoaded(created.id, 15000, true).catch(() => created);
    const finalId = loaded?.id ? resolveLiveTabId(loaded.id) : created.id;
    managedBackgroundDocTabs.set(key, finalId);
    ephemeralDocTabIds.add(finalId);
    await scheduleBackgroundTencentTabCleanup(key, finalId);
    await new Promise((r) => setTimeout(r, 500));
    return { ...(loaded || created), id: finalId };
  })();
  inFlightBackgroundTencentTabs.set(key, createOrReuse);
  try {
    return await createOrReuse;
  } finally {
    if (inFlightBackgroundTencentTabs.get(key) === createOrReuse) {
      inFlightBackgroundTencentTabs.delete(key);
    }
  }
}

// 静默发博后台托管页 5 分钟空闲自动回收（闹钟持久化，防 SW 休眠漏清）
const SILENT_WEIBO_TAB_CLEANUP_ALARM = "silentWeiboTabCleanup";
const SILENT_WEIBO_TAB_EXPIRE_KEY = "__silentWeiboTabExpireAt__";
const SILENT_WEIBO_TAB_IDLE_MS = 5 * 60 * 1000;

async function scheduleIdleSilentWeiboTabCleanup(tabId, delayMs = SILENT_WEIBO_TAB_IDLE_MS) {
  if (!tabId) return;
  const safeDelay = Math.max(1000, Number(delayMs) || SILENT_WEIBO_TAB_IDLE_MS);
  const expireAt = Date.now() + safeDelay;
  await chrome.storage.local.set({ [SILENT_WEIBO_TAB_EXPIRE_KEY]: { tabId, expireAt } }).catch(() => {});
  if (typeof chrome?.alarms?.create === "function") {
    await Promise.resolve(chrome.alarms.create(SILENT_WEIBO_TAB_CLEANUP_ALARM, { when: expireAt })).catch(() => {});
  }
}

async function cleanupIdleSilentWeiboTab(now = Date.now()) {
  if (state.isRunning || pipelineReservation || activeJob || pipelineQueue.length > 0 || pipelineQueueDraining) {
    if (managedSilentWeiboTabId) {
      await scheduleIdleSilentWeiboTabCleanup(managedSilentWeiboTabId, SILENT_WEIBO_TAB_IDLE_MS);
    }
    return { closed: false, reason: "pipeline_busy" };
  }
  const stored = await chrome.storage.local.get([SILENT_WEIBO_TAB_EXPIRE_KEY, "__managedSilentWeiboTabId__"]).catch(() => ({}));
  const info = stored?.[SILENT_WEIBO_TAB_EXPIRE_KEY];
  const targetId = Number(info?.tabId || managedSilentWeiboTabId || stored?.__managedSilentWeiboTabId__ || 0);
  const expireAt = Number(info?.expireAt || 0);
  if (!targetId || !expireAt) {
    await chrome.storage.local.remove?.([SILENT_WEIBO_TAB_EXPIRE_KEY])?.catch?.(() => {});
    return { closed: false, reason: "none" };
  }
  if (expireAt > now) {
    if (typeof chrome?.alarms?.create === "function") {
      await Promise.resolve(chrome.alarms.create(SILENT_WEIBO_TAB_CLEANUP_ALARM, { when: Math.max(now + 1000, expireAt) })).catch(() => {});
    }
    return { closed: false, reason: "not_expired" };
  }
  const liveId = resolveLiveTabId(targetId);
  const tab = await chrome?.tabs?.get?.(liveId)?.catch?.(() => null);
  clearManagedWeiboTabRef(targetId);
  clearManagedWeiboTabRef(liveId);
  await chrome.storage.local.remove?.([SILENT_WEIBO_TAB_EXPIRE_KEY])?.catch?.(() => {});
  if (tab?.id && !tab.active && /weibo\.com/i.test(String(tab.url || ""))) {
    await chrome?.tabs?.remove?.(liveId)?.catch?.(() => {});
    return { closed: true, tabId: liveId };
  }
  return { closed: false, reason: tab?.active ? "user_active" : "gone" };
}

// 当用户正在前台浏览/编辑钉钉文档时，改用插件专属后台托管页执行 CDP 写回，避免抢光标/打断用户，依靠钉钉云端实时同步回显到前台
const inFlightBackgroundDingTalkTabs = new Map();
async function getOrCreateBackgroundDingTalkWriteTab(docUrl, existingTab) {
  if (!existingTab?.active || !docUrl || !docUrl.startsWith("http") || typeof chrome?.tabs?.create !== "function") {
    return existingTab;
  }
  const key = docUrl.split("#")[0];
  const cleanupKey = `dingtalk:${key}`;
  if (inFlightBackgroundDingTalkTabs.has(key)) {
    return inFlightBackgroundDingTalkTabs.get(key);
  }
  const createOrReuse = (async () => {
    let prevId = managedBackgroundDocTabs.get(key);
    if (!prevId) {
      const stored = await chrome.storage.local.get([BG_TENCENT_TAB_STORAGE_KEY]).catch(() => ({}));
      const persistedId = Number(stored?.[BG_TENCENT_TAB_STORAGE_KEY]?.[cleanupKey]?.tabId || 0);
      if (persistedId) prevId = persistedId;
    }
    if (prevId) {
      const liveId = resolveLiveTabId(prevId);
      const prevTab = await chrome.tabs.get(liveId).catch(() => null);
      if (prevTab?.id && !prevTab.active && !prevTab.discarded && prevTab.status !== "unloaded" && !isDocLoginRedirectUrl(prevTab.url) && /dingtalk\.com/i.test(String(prevTab.url || ""))) {
        managedBackgroundDocTabs.set(key, prevTab.id);
        ephemeralDocTabIds.add(prevTab.id);
        await scheduleBackgroundTencentTabCleanup(cleanupKey, prevTab.id);
        return prevTab;
      }
      managedBackgroundDocTabs.delete(key);
      ephemeralDocTabIds.delete(prevId);
      ephemeralDocTabIds.delete(liveId);
    }
    const created = await chrome.tabs.create({ url: docUrl, active: false }).catch(() => null);
    if (!created?.id) return existingTab;
    ephemeralDocTabIds.add(created.id);
    managedBackgroundDocTabs.set(key, created.id);
    if (chrome?.tabs?.update) {
      await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => {});
    }
    const loaded = await waitForTabLoaded(created.id, 15000, true).catch(() => created);
    const finalId = loaded?.id ? resolveLiveTabId(loaded.id) : created.id;
    managedBackgroundDocTabs.set(key, finalId);
    ephemeralDocTabIds.add(finalId);
    await scheduleBackgroundTencentTabCleanup(cleanupKey, finalId);
    await new Promise((r) => setTimeout(r, 500));
    return { ...(loaded || created), id: finalId };
  })();
  inFlightBackgroundDingTalkTabs.set(key, createOrReuse);
  try {
    return await createOrReuse;
  } finally {
    if (inFlightBackgroundDingTalkTabs.get(key) === createOrReuse) {
      inFlightBackgroundDingTalkTabs.delete(key);
    }
  }
}

async function writeDingTalkCellInTab(tabId, cellAddr, linkValue, targetSheetId, options = {}) {
  return withDingTalkTabWriteLock(tabId, () => writeDingTalkCellInTabInner(tabId, cellAddr, linkValue, targetSheetId, options));
}

async function writeDingTalkCellInTabInner(tabId, cellAddr, linkValue, targetSheetId, options = {}) {
  const coords = parseCellAddrCoords(cellAddr);
  if (!coords) return { ok: false, error: "无效的钉钉单元格地址" };
  const cleanValue = String(linkValue || "").trim();
  if (!cleanValue) return { ok: false, error: "缺少写入链接" };
  const isAborted = () => Boolean(options?.signal?.aborted);

  // ── 通道 1：CDP 真实鼠标 + 真实键盘引擎 (100% 对齐原系统 Playwright 操作，绕过 Canvas 合成事件拦截) ──
  const canUseDebugger = typeof chrome !== "undefined" && chrome.debugger && typeof chrome.debugger.attach === "function";
  if (!canUseDebugger) return { ok: false, error: "钉钉写回无法验证当前子表和单元格，已阻断写入" };
  if (canUseDebugger) {
    let initialState = await inspectDingTalkSheetState(tabId);
    for (let waitIdx = 0; !initialState && waitIdx < 5; waitIdx++) {
      if (isAborted()) return { ok: false, error: "钉钉写回已超时中止" };
      await new Promise((r) => setTimeout(r, 500));
      if (isAborted()) return { ok: false, error: "钉钉写回已超时中止" };
      initialState = await inspectDingTalkSheetState(tabId);
    }
    if (!initialState) {
      return { ok: false, error: "钉钉表格编辑帧尚未就绪，请确认文档已加载完成并具备编辑权限" };
    }

    if (isAborted()) return { ok: false, error: "钉钉写回已超时中止" };

    let attached = false;
    const attachToken = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (!globalThis.__dingTalkDebuggerOwners) globalThis.__dingTalkDebuggerOwners = new Map();
    const dbgOwners = globalThis.__dingTalkDebuggerOwners;
    try {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (attachErr) {
        if (/already attached/i.test(String(attachErr?.message || attachErr))) {
          await chrome.debugger.detach({ tabId }).catch(() => {});
          await chrome.debugger.attach({ tabId }, "1.3");
        } else {
          throw attachErr;
        }
      }
      attached = true;
      dbgOwners.set(tabId, attachToken);
      await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" }).catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, "Browser.grantPermissions", {
        origin: "https://alidocs.dingtalk.com",
        permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      }).catch(() => {});

      let lastNavDiag = "";
      const navigateToTarget = async () => {
        const pointerAllowed = await dingTalkPointerAllowed(tabId);
        for (let attempt = 0; attempt < 3; attempt++) {
          if (isAborted()) return false;
          const st = await inspectDingTalkSheetState(tabId);
          if (st?.currentAddr === coords.normAddr) return true;
          let box = { found: false, diag: "skip-pointer" };
          if (pointerAllowed) {
            box = await getDingTalkNameBoxCoords(tabId);
            if (box.found) {
              await sendCdpClick(tabId, box.x, box.y);
              await new Promise((r) => setTimeout(r, 250));
            }
          }
          const inpBefore = await ensureDingTalkNameBoxInput(tabId, "", { selectAll: true, clear: true });
          lastNavDiag = `cur=${st?.currentAddr || "none"} box=${box.found ? `${box.x},${box.y}(${box.diag})` : box.diag} inp=${inpBefore.foundInp ? "1" : "0"}(${inpBefore.val}) focused=${inpBefore.focused ? "1" : "0"} active=${inpBefore.activeTag}`;
          if (!inpBefore.foundInp || !inpBefore.focused) continue;
          await sendCdpCtrlA(tabId);
          await chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text: coords.normAddr });
          await new Promise((r) => setTimeout(r, 120));
          let inpAfter = await ensureDingTalkNameBoxInput(tabId, "");
          if (!shouldCommitDingTalkNameBox(inpAfter, coords.normAddr)) {
            inpAfter = await ensureDingTalkNameBoxInput(tabId, coords.normAddr);
            await new Promise((r) => setTimeout(r, 80));
          }
          lastNavDiag = `cur=${st?.currentAddr || "none"} box=${box.found ? `${box.x},${box.y}(${box.diag})` : box.diag} inp=${inpBefore.foundInp ? "1" : "0"}->${inpAfter.foundInp ? "1" : "0"}(${inpAfter.val}) focused=${inpAfter.focused ? "1" : "0"} active=${inpAfter.activeTag}`;
          if (!shouldCommitDingTalkNameBox(inpAfter, coords.normAddr)) continue;
          await sendCdpKeyEnter(tabId);
          for (let w = 0; w < 12; w++) {
            await new Promise((r) => setTimeout(r, 200));
            const cur = await inspectDingTalkSheetState(tabId);
            if (cur?.currentAddr === coords.normAddr) return true;
          }
        }
        return false;
      };

      const navigated = await navigateToTarget();
      if (!navigated) {
        return { ok: false, error: `钉钉表格名称框未能定位到单元格 ${coords.normAddr} (${lastNavDiag})` };
      }

      const payload = await fetchDingTalkDocumentPayloadInTab(tabId, 8000, { signal: options?.signal, maxAttempts: 2 });
      let cellBeforeState = await inspectDingTalkSheetState(tabId);
      if (isAborted()) return { ok: false, error: "钉钉写回已超时中止" };
      const resolveActiveSheetTitle = async (beforeState) => {
        let resolved = String(beforeState?.activeSheetTitle || "").trim();
        if (payload) {
          try {
            const root = typeof payload?.text === "string" && !payload?.data?.documentContent ? JSON.parse(payload.text) : payload;
            const raw = root?.data?.documentContent?.checkpoint?.content || root?.data?.documentContent?.deltas?.snapshot;
            const wb = typeof raw === "string" ? JSON.parse(raw) : raw;
            const metas = Array.isArray(wb?.sheetsMeta) ? wb.sheetsMeta : [];
            const candidateTitles = metas.map((m) => String(m?.title || m?.name || "").trim()).filter(Boolean);
            // 若 DOM 通用选择器抓到的是工具栏/功能区标签（不在 sheetsMeta 中），丢弃并按真实子表标题复核
            if (resolved && candidateTitles.length > 0 && !candidateTitles.includes(resolved)) {
              resolved = "";
            }
            if (!resolved) {
              if (metas.length === 1 && String(metas[0]?.id || "") === String(targetSheetId)) {
                resolved = String(metas[0]?.title || metas[0]?.name || "").trim();
              } else if (metas.length > 1 && candidateTitles.length > 0 && typeof chrome?.scripting?.executeScript === "function") {
                const titleRes = await chrome.scripting.executeScript({
                  target: { tabId, allFrames: true },
                  world: "MAIN",
                  func: (titles) => {
                    const href = String(window.location.href || "");
                    if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return "";
                    const els = Array.from(document.querySelectorAll('[aria-selected="true"], [class*="active" i], [class*="selected" i], [data-active="true"]'));
                    for (const el of els) {
                      const t = String(el?.innerText || el?.textContent || "").trim();
                      if (t && titles.includes(t)) return t;
                    }
                    return "";
                  },
                  args: [candidateTitles],
                }).catch(() => []);
                resolved = (titleRes || []).map((r) => r?.result).find(Boolean) || "";
              }
            }
          } catch (_) {}
        }
        return resolved;
      };
      let resolvedSheetTitle = await resolveActiveSheetTitle(cellBeforeState);
      if (targetSheetId && resolvedSheetTitle) {
        const switched = await ensureDingTalkActiveSheet(tabId, targetSheetId, payload, resolvedSheetTitle);
        if (switched) {
          if (!(await navigateToTarget())) {
            return { ok: false, error: `切换钉钉子表后未能定位到单元格 ${coords.normAddr}` };
          }
          cellBeforeState = await inspectDingTalkSheetState(tabId);
          resolvedSheetTitle = await resolveActiveSheetTitle(cellBeforeState);
        }
      }
      if (cellBeforeState?.currentAddr !== coords.normAddr) {
        return { ok: false, error: `无法确认目标单元格（当前=${cellBeforeState?.currentAddr || "无"}，目标=${coords.normAddr}），已阻断写回` };
      }
      const guard = validateDingTalkWriteSnapshot(payload, targetSheetId, coords, options.snapshot, cleanValue, resolvedSheetTitle);
      if (!guard.ok) return guard;
      let beforeVal = String(cellBeforeState.formulaValue || "").trim();
      if (!cellBeforeState.formulaReadable) {
        // 公式栏节点未命中或被隐藏时，改用复制当前选中单元格内容作为写入前兜底核验
        await armDingTalkCopyCapture(tabId);
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          world: "MAIN",
          func: () => {
            const href = String(window.location.href || "");
            if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return;
            const inp = document.querySelector('input[data-testid="SelectionEditContainer"]');
            if (inp && document.activeElement === inp) inp.blur();
            const canvas = document.querySelector("canvas");
            if (canvas) {
              if (!canvas.hasAttribute("tabindex")) canvas.setAttribute("tabindex", "-1");
              canvas.focus?.();
            }
          },
        }).catch(() => {});
        await new Promise((r) => setTimeout(r, 100));
        await sendCdpCtrlC(tabId);
        await new Promise((r) => setTimeout(r, 300));
        beforeVal = String(await readDingTalkCopyCapture(tabId, { ignoreSystemClipboard: true })).trim();
      }
      const beforeIsIncremental = Boolean(guard.incremental && beforeVal && isDingTalkIncrementalUrlSubset(beforeVal, cleanValue));
      if (beforeVal && !dingTalkCellWriteMatches(beforeVal, cleanValue) && !beforeIsIncremental) {
        return { ok: false, error: `钉钉单元格 ${coords.normAddr} 已有不同内容（${beforeVal.slice(0, 30)}），已阻断覆盖写入` };
      }
      if (guard.idempotent && dingTalkCellWriteMatches(beforeVal, cleanValue)) {
        return { ok: true, cell: coords.normAddr, value: beforeVal, idempotent: true };
      }
      if (guard.idempotent || (beforeVal && !beforeIsIncremental)) return { ok: false, error: "钉钉单元格接口与公式栏不一致，已阻断写回" };

      const performCellWrite = async (preferInsertText = false) => {
        // 先确保离开名称框，避免链接拼在坐标后；仅在焦点停留在名称框或 body 时才把焦点交给画布，不抢走表格隐藏编辑框焦点
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          world: "MAIN",
          func: () => {
            const href = String(window.location.href || "");
            if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return;
            const inp = document.querySelector('input[data-testid="SelectionEditContainer"]');
            if (inp && document.activeElement === inp) inp.blur();
            if (!document.activeElement || document.activeElement === document.body || document.activeElement === inp) {
              const canvas = document.querySelector("canvas");
              if (canvas) {
                if (!canvas.hasAttribute("tabindex")) canvas.setAttribute("tabindex", "-1");
                canvas.focus?.();
              }
            }
          },
        }).catch(() => {});
        await new Promise((r) => setTimeout(r, 120));
        if (isAborted()) return false;
        let pastedReady = false;
        if (!preferInsertText) {
          // 多行链接按 RFC-4180 加引号，防止粘贴到画布时按换行拆到下一行覆写相邻单元格
          const clipboardPayload = cleanValue.includes("\n")
            ? `"${cleanValue.replace(/"/g, '""')}"`
            : cleanValue;
          const clipWriteResults = await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            world: "MAIN",
            func: async (v) => {
              const href = String(window.location.href || "");
              if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return false;
              try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                  const ok = await Promise.race([
                    navigator.clipboard.writeText(v).then(() => true, () => false),
                    new Promise((resolve) => setTimeout(() => resolve(false), 2500)),
                  ]);
                  return ok;
                }
              } catch (_) {}
              return false;
            },
            args: [clipboardPayload],
          }).catch(() => []);
          pastedReady = (clipWriteResults || []).some((r) => r?.result === true);
        }
        if (isAborted()) return false;
        if (pastedReady) {
          await sendCdpCtrlV(tabId);
        } else if (cleanValue.includes("\n")) {
          // 含多行链接时禁止裸 Input.insertText，防止换行符跨行污染下方单元格
          return false;
        } else {
          await chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text: cleanValue });
        }
        await new Promise((r) => setTimeout(r, 350));
        if (isAborted()) return false;
        await sendCdpKeyEnter(tabId);
        await new Promise((r) => setTimeout(r, 600));
        return true;
      };

      if (!(await performCellWrite(false))) {
        return { ok: false, error: isAborted() ? "钉钉写回已超时中止" : "钉钉多行链接剪贴板写入失败，请重试或手动补写" };
      }

      // 回读验证。公式栏和接口快照都会比真正落盘晚，不能只采样一次；即使重定位失败也继续通过接口快照核验，避免已落盘误报失败。
      const postWriteNavigated = await navigateToTarget();
      let afterState = null;
      let copiedVal = "";
      let retriedEmptyWrite = false;
      for (let verifyAttempt = 0; verifyAttempt < 8; verifyAttempt++) {
        if (isAborted()) return { ok: false, error: "钉钉写回已超时中止" };
        if (verifyAttempt > 0) await new Promise((r) => setTimeout(r, 700));
        afterState = await inspectDingTalkSheetState(tabId);
        const onTargetAddr = postWriteNavigated
          ? (!afterState?.currentAddr || afterState.currentAddr === coords.normAddr)
          : (afterState?.currentAddr === coords.normAddr);
        if (onTargetAddr && dingTalkCellWriteMatches(afterState?.formulaValue, cleanValue)) {
          return { ok: true, cell: coords.normAddr, value: String(afterState.formulaValue).trim() };
        }

        let didCopyCheck = false;
        if (onTargetAddr && (verifyAttempt === 0 || verifyAttempt === 3)) {
          didCopyCheck = true;
          await armDingTalkCopyCapture(tabId);
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            world: "MAIN",
            func: () => {
              const href = String(window.location.href || "");
              if (!href.includes("/spreadsheetv2/") && !href.includes("/sheet")) return;
              const inp = document.querySelector('input[data-testid="SelectionEditContainer"]');
              if (inp && document.activeElement === inp) inp.blur();
              if (!document.activeElement || document.activeElement === document.body || document.activeElement === inp) {
                const canvas = document.querySelector("canvas");
                if (canvas) {
                  if (!canvas.hasAttribute("tabindex")) canvas.setAttribute("tabindex", "-1");
                  canvas.focus?.();
                }
              }
            },
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 120));
          await sendCdpCtrlC(tabId);
          await new Promise((r) => setTimeout(r, 400));
          copiedVal = await readDingTalkCopyCapture(tabId, { ignoreSystemClipboard: true });
          if (onTargetAddr && dingTalkCellWriteMatches(copiedVal, cleanValue)) {
            return { ok: true, cell: coords.normAddr, value: String(copiedVal).trim() };
          }
        }

        let apiReadOk = false;
        let apiActual = "";
        try {
          const payload = await fetchDingTalkDocumentPayloadInTab(tabId, 8000, { signal: options?.signal, maxAttempts: 2 });
          if (payload) {
            apiReadOk = true;
            apiActual = String(readDingTalkCellFromPayload(payload, targetSheetId, coords.rowNum, coords.colNum) || "").trim();
            if (dingTalkCellWriteMatches(apiActual, cleanValue)) {
              return { ok: true, cell: coords.normAddr, value: apiActual };
            }
          }
        } catch (_) {}

        // 若前 2 轮回读至少有一条可靠通道（公式栏/剪贴板/接口）确认单元格确实为空，才自动补写 1 次
        const confirmedEmpty = Boolean(
          (onTargetAddr && afterState?.formulaReadable && !String(afterState?.formulaValue || "").trim()) ||
          (didCopyCheck && !String(copiedVal || "").trim()) ||
          (apiReadOk && !apiActual)
        );
        if (verifyAttempt === 1 && !retriedEmptyWrite && confirmedEmpty && !apiActual && !String(afterState?.formulaValue || "").trim() && !String(copiedVal || "").trim()) {
          retriedEmptyWrite = true;
          if (!(await navigateToTarget())) {
            return { ok: false, error: `钉钉空写补写前未能定位到单元格 ${coords.normAddr}，已阻断防止误写邻行` };
          }
          const preRetryState = await inspectDingTalkSheetState(tabId);
          if (preRetryState?.currentAddr !== coords.normAddr) {
            return { ok: false, error: `钉钉空写补写前选区不匹配（当前=${preRetryState?.currentAddr || "无"}，目标=${coords.normAddr}），已阻断` };
          }
          if (String(preRetryState?.formulaValue || "").trim() && !dingTalkCellWriteMatches(preRetryState.formulaValue, cleanValue)) {
            return { ok: false, error: `钉钉空写补写前发现单元格 ${coords.normAddr} 已有不同内容，已阻断` };
          }
          if (!(await performCellWrite(!cleanValue.includes("\n")))) {
            return { ok: false, error: isAborted() ? "钉钉写回已超时中止" : "钉钉空写补写未能执行粘贴写入" };
          }
          if (!(await navigateToTarget())) {
            return { ok: false, error: `钉钉补写后未能重新定位到单元格 ${coords.normAddr}` };
          }
        }
      }
      return {
        ok: false,
        error: `钉钉单元格 ${coords.normAddr} 写入后回读校验未生效 (formula=${afterState?.formulaValue || "空"}, copy=${copiedVal || "空"})`,
      };
    } catch (err) {
      return { ok: false, error: `钉钉写回异常: ${err?.message || String(err)}` };
    } finally {
      if (attached && dbgOwners.get(tabId) === attachToken) {
        dbgOwners.delete(tabId);
        await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
        await chrome.debugger.detach({ tabId }).catch(() => {});
      }
    }
  }

  // ── 通道 2：无 debugger 权限时的兜底注入通道（含单元测试兼容） ──
  const frameResults = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: async (targetAddr, val) => {
      const href = String(window.location.href || "");
      const isSheetFrame = href.includes("/spreadsheetv2/");
      if (!isSheetFrame) return null;

      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const readCurrentAddr = () => {
        const inp = document.querySelector('input[data-testid="SelectionEditContainer"]');
        if (inp && /^[A-Z]+\d+$/i.test((inp.value || "").trim())) return inp.value.trim().toUpperCase();
        const nameBox = document.querySelector('div.sc-dcJsrY, [data-role="namebox"], [class*="namebox"], [class*="NameBox"]');
        const txt = (nameBox?.innerText || nameBox?.textContent || "").trim().toUpperCase();
        return /^[A-Z]+\d+$/.test(txt) ? txt : "";
      };

      const focusNameBox = async () => {
        const active = document.activeElement;
        if (active && active.tagName === "INPUT" && (active.getAttribute("data-testid") === "SelectionEditContainer" || /^[A-Z]+\d+$/i.test((active.value || "").trim()))) {
          return true;
        }
        const selectors = ['div.sc-dcJsrY', '[data-role="namebox"]', '[class*="namebox"]', '[class*="NameBox"]', '[class*="name-box"]'];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el && /^[A-Z]+\d+$/i.test((el.innerText || el.textContent || "").trim())) {
            el.click();
            await sleep(250);
            return true;
          }
        }
        return false;
      };

      // 1. 定位目标单元格
      let navigated = readCurrentAddr() === targetAddr;
      for (let attempt = 0; attempt < 3 && !navigated; attempt++) {
        await focusNameBox();
        const inp = document.querySelector('input[data-testid="SelectionEditContainer"]') ||
          Array.from(document.querySelectorAll('input[type="text"]')).find((n) => n.offsetParent !== null);
        if (inp) {
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
          if (setter) setter.call(inp, targetAddr);
          else inp.value = targetAddr;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
          inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
          inp.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        }
        for (let w = 0; w < 12; w++) {
          await sleep(200);
          if (readCurrentAddr() === targetAddr) {
            navigated = true;
            break;
          }
        }
      }
      if (!navigated) {
        return { ok: false, error: `钉钉表格名称框未能定位到单元格 ${targetAddr}` };
      }

      // 2. 尝试通过公式栏 / 选区编辑器写入并回车提交
      const formulaEditors = Array.from(document.querySelectorAll(
        'textarea, [contenteditable="true"], input[class*="formula"], input[class*="Formula"], div[class*="formula"] [contenteditable="true"]'
      )).filter((el) => el.getAttribute("data-testid") !== "SelectionEditContainer" && el.offsetParent !== null);

      let written = false;
      const editor = formulaEditors[0] || document.activeElement;
      if (editor && editor.getAttribute?.("data-testid") !== "SelectionEditContainer") {
        editor.focus?.();
        if (editor.tagName === "INPUT" || editor.tagName === "TEXTAREA") {
          const proto = editor.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(editor, val);
          else editor.value = val;
          editor.dispatchEvent(new Event("input", { bubbles: true }));
          editor.dispatchEvent(new Event("change", { bubbles: true }));
          written = true;
        } else if (editor.isContentEditable) {
          editor.innerText = val;
          editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: val, inputType: "insertText" }));
          written = true;
        }
      }

      // 兜底：向当前选区派发 paste 事件
      if (!written) {
        try {
          const dt = new DataTransfer();
          dt.setData("text/plain", val);
          const pasteEvt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
          (document.activeElement || document.body).dispatchEvent(pasteEvt);
          written = true;
        } catch (_) {}
      }

      await sleep(250);
      const submitTarget = editor || document.activeElement || document.body;
      submitTarget.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      submitTarget.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      await sleep(800);
      return { ok: true, navigated: true, written };
    },
    args: [coords.normAddr, cleanValue],
  }).catch(() => []);

  const hit = (frameResults || []).map((r) => r?.result).find(Boolean);
  if (!hit) {
    // 非 spreadsheetv2（简单 HTML 表格）回退
    return await executeInTabDirect(tabId, directWriteCellToDoc, [coords.normAddr, cleanValue, targetSheetId], "MAIN", "", false);
  }
  if (!hit.ok) return hit;

  // 3. 通过 api/document/data 回读验证目标单元格是否写入成功
  for (let verifyAttempt = 0; verifyAttempt < 4; verifyAttempt++) {
    try {
      const payload = await fetchDingTalkDocumentPayloadInTab(tabId);
      const actual = readDingTalkCellFromPayload(payload, targetSheetId, coords.rowNum, coords.colNum);
      if (dingTalkCellWriteMatches(actual, cleanValue)) {
        return { ok: true, cell: coords.normAddr, value: actual };
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 600));
  }
  return { ok: false, error: `钉钉单元格 ${coords.normAddr} 写入后回读校验未生效` };
}

async function findOrCreateTab(urlMatch, createUrl, shouldActivate = false, onCreate = null) {
  const cleanMatch = String(urlMatch || "").trim();
  const cleanCreate = String(createUrl || "").trim();

  if (!cleanCreate || !cleanCreate.startsWith("http")) {
    throw new Error(`无效的目标地址 [${cleanCreate || "空"}]，必须是合法的 http/https 链接`);
  }

  let targetHost = "";
  let targetPathPrefix = "";
  let targetHash = "";
  let targetSearchParams = null;
  try {
    const parsedCreate = new URL(cleanCreate);
    targetHost = parsedCreate.hostname.toLowerCase();
    targetPathPrefix = parsedCreate.pathname;
    targetHash = parsedCreate.hash || "";
    targetSearchParams = parsedCreate.searchParams;
  } catch (_) {}

  const queryIdentityKeys = ["tab", "sheet", "sheetId", "sheet_id", "gid", "docId", "id", "nodeId"];
  const tabs = await chrome.tabs.query({});
  if (cleanMatch) {
    let fallbackTab = null;
    for (const t of tabs) {
      if (ephemeralDocTabIds.has(t.id)) continue;
      if (!t.url || isProtectedBrowserUrl(t.url)) continue;
      try {
        const u = new URL(t.url);
        const host = u.hostname.toLowerCase();
        // 必须真实域名匹配，绝不因为 ?service=xxx 参数误匹配到 cas.erp.sina.com.cn 登录页
        if (targetHost && host !== targetHost) continue;
        if (targetHost && host === targetHost && u.pathname === targetPathPrefix) {
          let hasConflict = false;
          let exactQueryMatch = true;
          if (targetSearchParams) {
            for (const key of queryIdentityKeys) {
              const wantedVal = targetSearchParams.get(key);
              if (!wantedVal) continue;
              const actualVal = u.searchParams.get(key);
              if (actualVal && actualVal !== wantedVal) {
                hasConflict = true;
                exactQueryMatch = false;
                break;
              }
              if (actualVal !== wantedVal) {
                exactQueryMatch = false;
              }
            }
          }
          if (hasConflict) continue;
          if (!exactQueryMatch) {
            if (!fallbackTab) fallbackTab = t;
            continue;
          }
          // 如果目标要求 #/post 发博页，但当前标签页停留在 #/wb-list（微博列表）等其他 hash 路由，主动切回 #/post
          const needHashRedirect = targetHash === "#/post" && (!u.hash.startsWith("#/post") || u.hash.includes("taskId="));
          let tabMissing = false;
          const throwIfMissing = (err) => {
            if (isMissingTabError(err)) {
              tabMissing = true;
              throw err;
            }
          };
          try {
            if (needHashRedirect) {
              appendLog(`检测到中台标签页当前位于 [${t.title || u.hash || "列表页"}]，正在自动跳转至 #/post 发博页...`, "info");
              await chrome.tabs.update(t.id, { url: cleanCreate }).catch(throwIfMissing);
              await new Promise((r) => setTimeout(r, 600));
            } else if (t.discarded || t.status === "unloaded") {
              await chrome.tabs.reload(t.id).catch(throwIfMissing);
            } else if (shouldActivate && !t.active) {
              await chrome.tabs.update(t.id, { active: true }).catch(throwIfMissing);
            }
            return t;
          } catch (tabErr) {
            if (tabMissing) continue;
            throw tabErr;
          }
        }
      } catch (_) {
        continue;
      }
    }
    if (fallbackTab) {
      let fallbackMissing = false;
      const throwIfFallbackMissing = (err) => {
        if (isMissingTabError(err)) {
          fallbackMissing = true;
          throw err;
        }
      };
      try {
        if (fallbackTab.discarded || fallbackTab.status === "unloaded") {
          await chrome.tabs.reload(fallbackTab.id).catch(throwIfFallbackMissing);
        } else if (shouldActivate && !fallbackTab.active) {
          await chrome.tabs.update(fallbackTab.id, { active: true }).catch(throwIfFallbackMissing);
        }
        return fallbackTab;
      } catch (fbErr) {
        if (!fallbackMissing) throw fbErr;
      }
    }
  }

  const createdTab = await chrome.tabs.create({ url: cleanCreate, active: shouldActivate });
  if (typeof onCreate === "function" && createdTab) {
    try { onCreate(createdTab); } catch (_) {}
  }
  return createdTab;
}

// ─────────────────────────────────────────────────────────────
// 跨域配图物料下载辅助 (由后台 ServiceWorker 统一抓取转 Base64，突破网页端 CORS 限制)
// ─────────────────────────────────────────────────────────────
function looksLikeImageBytes(bytes) {
  return Boolean(sniffImageMime(bytes));
}

function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 3) return "";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return "";
}

const LOCAL_IMG_URI_PREFIX = "localimg://";
const LOCAL_IMG_STORAGE_PREFIX = "localImgAsset:";
const LOCAL_IMG_INDEX_KEY = "__localImgAssetIndex__";
const LOCAL_IMG_ORPHAN_TTL_MS = 24 * 60 * 60 * 1000;

function extractLocalImgId(rawUrl) {
  const cleanUrl = String(rawUrl || "").trim();
  if (!cleanUrl.startsWith(LOCAL_IMG_URI_PREFIX)) return "";
  const id = cleanUrl.slice(LOCAL_IMG_URI_PREFIX.length);
  return /^[A-Za-z0-9_-]{4,80}$/.test(id) ? id : "";
}

function parseDataImageUrl(rawUrl) {
  const cleanUrl = String(rawUrl || "").trim();
  const match = cleanUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match || !String(match[2] || "").replace(/\s+/g, "")) return null;
  const mime = match[1].toLowerCase();
  const ext = mime.includes("jpeg") ? "jpg" : mime.includes("gif") ? "gif" : mime.includes("webp") ? "webp" : "png";
  return {
    url: cleanUrl,
    mime,
    dataUrl: cleanUrl,
    filename: `manual_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`,
  };
}

async function loadLocalImageAsset(imageUrl) {
  const cleanUrl = String(imageUrl || "").trim();
  const id = extractLocalImgId(cleanUrl);
  if (!id) return null;
  const storageKey = LOCAL_IMG_STORAGE_PREFIX + id;
  try {
    const stored = await chrome.storage.local.get([storageKey]);
    const asset = stored?.[storageKey];
    if (!asset || typeof asset.dataUrl !== "string") return null;
    const match = asset.dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
    if (!match) return null;
    const mime = match[1].toLowerCase();
    const ext = mime.includes("jpeg") ? "jpg" : mime.includes("gif") ? "gif" : mime.includes("webp") ? "webp" : "png";
    return {
      url: cleanUrl,
      mime,
      dataUrl: asset.dataUrl,
      filename: String(asset.filename || "").trim() || `manual_${id}.${ext}`,
    };
  } catch (err) {
    console.warn(`[ImageFetch] Failed to load local image ${cleanUrl}:`, err);
    return null;
  }
}

async function fetchImageAsBase64(imageUrl, timeoutMs = 20000) {
  const rawTrimmed = String(imageUrl || "").trim();
  if (rawTrimmed.startsWith(LOCAL_IMG_URI_PREFIX)) {
    return await loadLocalImageAsset(rawTrimmed);
  }
  if (/^data:image\//i.test(rawTrimmed)) {
    return parseDataImageUrl(rawTrimmed);
  }
  const controller = typeof AbortController === "function" && timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const cleanUrl = rawTrimmed.replace(/&amp;/g, "&");
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) return null;

    const fetchInit = {
      method: "GET",
      credentials: "include",
    };
    if (controller) fetchInit.signal = controller.signal;
    const resp = await fetch(cleanUrl, fetchInit);

    if (!resp.ok) {
      console.warn(`[ImageFetch] HTTP ${resp.status} for ${cleanUrl}`);
      return null;
    }

    const blob = await resp.blob();
    const buffer = await blob.arrayBuffer();
    if (!buffer || buffer.byteLength === 0) return null;
    const bytes = new Uint8Array(buffer);
    const mime = sniffImageMime(bytes);
    if (!mime) {
      console.warn(`[ImageFetch] Rejected non-image bytes for ${cleanUrl}`);
      return null;
    }
    let binary = "";
    const len = bytes.byteLength;
    const chunk = 8192;
    for (let i = 0; i < len; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, len)));
    }
    const base64 = btoa(binary);
    const ext = mime.includes("jpeg") ? "jpg" : mime.includes("gif") ? "gif" : mime.includes("webp") ? "webp" : "png";

    return {
      url: cleanUrl,
      mime: mime,
      dataUrl: `data:${mime};base64,${base64}`,
      filename: `mat_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`,
    };
  } catch (err) {
    console.warn(`[ImageFetch] Failed to fetch image ${imageUrl}:`, err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────
// 微博完整复制跨页图文桥接（不修改油猴脚本，旁路监听「完整」按钮 + ajax/statuses/show 原图提取）
// ─────────────────────────────────────────────────────────────
const WEIBO_COPY_BRIDGE_KEY = "__weiboCopyBridgeCache__";
const WEIBO_COPY_BRIDGE_TTL_MS = 5 * 60 * 1000;
let weiboCopyBridgeSeq = 0;
let inFlightWeiboCopyBridgePromise = null;

function normalizeWeiboBridgeImageUrl(rawUrl) {
  try {
    const clean = String(rawUrl || "").trim().replace(/^\/\//, "https://");
    const u = new URL(clean);
    const host = u.hostname.toLowerCase();
    if (!/(?:^|\.)sinaimg\.cn$/i.test(host)) return "";
    if (/^(?:tvax?\d*|h5|face|img)\./i.test(host)) return "";
    if (/emoticon|face|avatar|icon|vip|badge/i.test(u.pathname)) return "";
    if (!/\.(?:jpe?g|png|gif|webp)(?:$|[?#])/i.test(u.pathname)) return "";
    u.pathname = u.pathname.replace(
      /^\/(?:orj360|orj480|mw690|thumb150|thumb180|wap360|wap720|bmiddle|small|square)\//i,
      "/large/"
    );
    return u.href;
  } catch (_) {
    return "";
  }
}

function dedupeBridgeImageUrls(urls) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(urls) ? urls : []) {
    const norm = normalizeWeiboBridgeImageUrl(raw);
    if (!norm) continue;
    const key = norm.replace(/^https?:\/\/[^/]+/i, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    if (out.length >= 9) break;
  }
  return out;
}

const WEIBO_COPY_BRIDGE_SCHEMA_VERSION = 3;

function isStrongVideoStatusObj(statusObj) {
  if (!statusObj || typeof statusObj !== "object") return false;
  const pageInfo = statusObj.page_info && typeof statusObj.page_info === "object" ? statusObj.page_info : null;
  const pt = String(pageInfo?.type || pageInfo?.object_type || "").toLowerCase();
  if (pt === "video" || pt === "story" || pt === "live") return true;
  if (pageInfo?.media_info?.stream_url || pageInfo?.media_info?.mp4_hd_url || pageInfo?.media_info?.h5_url) return true;
  if (statusObj.video_info || statusObj.media_info?.stream_url) return true;
  const mixItems = Array.isArray(statusObj.mix_media_info?.items) ? statusObj.mix_media_info.items : [];
  if (mixItems.length > 0 && mixItems.every((it) => String(it?.type || "").toLowerCase() === "video")) return true;
  return false;
}

function collectVideoCoverKeysFromStatus(statusObj) {
  const keys = new Set();
  if (!statusObj || typeof statusObj !== "object") return keys;
  const candidates = [
    statusObj.page_info?.page_pic,
    statusObj.page_info?.page_pic?.url,
    statusObj.page_info?.media_info?.big_pic_info?.pic_big?.url,
    statusObj.page_info?.media_info?.big_pic_info?.pic_small?.url,
    statusObj.video_info?.cover,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const norm = normalizeWeiboBridgeImageUrl(raw);
    if (!norm) continue;
    keys.add(norm.replace(/^https?:\/\/[^/]+/i, "").toLowerCase());
  }
  return keys;
}

function extractImagesFromStatusObj(statusObj) {
  if (!statusObj || typeof statusObj !== "object") return [];
  const picInfos = statusObj.pic_infos && typeof statusObj.pic_infos === "object" ? statusObj.pic_infos : {};
  const picIds = Array.isArray(statusObj.pic_ids) && statusObj.pic_ids.length > 0
    ? statusObj.pic_ids
    : Object.keys(picInfos);
  const coverKeys = isStrongVideoStatusObj(statusObj) ? collectVideoCoverKeysFromStatus(statusObj) : new Set();
  const urls = [];
  for (const pid of picIds) {
    const info = picInfos[pid];
    if (String(info?.type || "").toLowerCase() === "video") continue;
    const candidate =
      info?.largest?.url ||
      info?.original?.url ||
      info?.mw2000?.url ||
      info?.large?.url ||
      info?.bmiddle?.url ||
      (pid ? `https://wx1.sinaimg.cn/large/${pid}.jpg` : "");
    if (!candidate) continue;
    if (coverKeys.size > 0) {
      const norm = normalizeWeiboBridgeImageUrl(candidate);
      const key = norm ? norm.replace(/^https?:\/\/[^/]+/i, "").toLowerCase() : "";
      if (key && coverKeys.has(key)) continue;
    }
    urls.push(candidate);
  }
  return dedupeBridgeImageUrls(urls);
}

async function getWeiboXsrfTokenSafe() {
  try {
    if (!chrome?.cookies?.get) return "";
    const c = await chrome.cookies.get({ url: "https://weibo.com/", name: "XSRF-TOKEN" });
    return String(c?.value || "").trim();
  } catch (_) {
    return "";
  }
}

function isVoteStatusObj(statusObj) {
  if (!statusObj || typeof statusObj !== "object") return false;
  const pi = statusObj.page_info;
  if (pi && typeof pi === "object") {
    const t1 = String(pi.object_type || "").toLowerCase();
    const t2 = String(pi.type || "").toLowerCase();
    const t3 = String(pi.card_type_name || "").toLowerCase();
    if (t1.includes("vote") || t1.includes("poll") || t2.includes("vote") || t2.includes("poll") || t3.includes("投票")) {
      return true;
    }
    if (pi.vote_info || pi.card_info?.vote_info) return true;
    const objId = String(pi.object_id || "");
    if (/:231716\b/.test(objId)) return true;
    const piUrls = [pi.page_url, pi.url_ori, pi.short_url].map((u) => String(u || ""));
    if (piUrls.some((u) => /vote\.weibo\.com/i.test(u))) return true;
  }
  if (statusObj.vote_info) return true;
  if (Array.isArray(statusObj.url_struct)) {
    for (const u of statusObj.url_struct) {
      if (!u || typeof u !== "object") continue;
      const ot = String(u.object_type || "").toLowerCase();
      if (ot.includes("vote") || ot.includes("poll")) return true;
      if (/微博投票/.test(String(u.url_title || ""))) return true;
      const candUrls = [u.ori_url, u.long_url, u.short_url, u.page_url].map((v) => String(v || ""));
      if (candUrls.some((v) => /vote\.weibo\.com/i.test(v))) return true;
    }
  }
  const rawTxt = String(statusObj.text_raw || statusObj.raw_text || statusObj.text || "");
  if (/https?:\/\/vote\.weibo\.com\/\S+/i.test(rawTxt)) return true;
  return false;
}

function cleanVotePostBodyText(rawText, pollOptions = [], pollTitle = "") {
  let text = String(rawText || "")
    .replace(/https?:\/\/t\.cn\/\S+/gi, "")
    .replace(/\s*的?微博投票\s*$/g, "")
    .trim();
  if (!text) return "";

  const optSet = new Set(
    (Array.isArray(pollOptions) ? pollOptions : [])
      .map((o) => String(o || "").trim())
      .filter((o) => o.length >= 2)
  );
  const cleanTitle = String(pollTitle || "").trim();
  const isVoteStatOrUiLine = (line) => {
    const s = String(line || "").trim();
    if (!s) return true;
    if (/^\d+(?:,\d+)*(?:\.\d+)?%?$/.test(s)) return true;
    if (/^\d+(?:,\d+)*票$/.test(s)) return true;
    if (/^(?:单选|多选|已投票|参与人数|发起投票|已结束|查看全部|查看结果|进行中|微博投票|投票|最多(?:可)?选\s*\d+\s*项)$/.test(s)) return true;
    if (/(?:人参与|已投票|参与人数|距结束|已过期)/.test(s) && s.length <= 24) return true;
    return false;
  };

  if (optSet.size > 0 || cleanTitle) {
    const lines = text.split(/\r?\n/);
    let cutIdx = -1;
    for (let idx = 1; idx < lines.length; idx++) {
      const cur = String(lines[idx] || "").trim();
      if (optSet.has(cur)) {
        cutIdx = idx;
        break;
      }
    }
    if (cutIdx > 0) {
      // 向上回溯剥离紧贴选项前面的参与人数/票数/单选多选及重复投票标题行
      while (cutIdx > 1) {
        const prev = String(lines[cutIdx - 1] || "").trim();
        const isDupTitle = Boolean(
          prev &&
          (
            (cleanTitle && prev === cleanTitle) ||
            String(lines[0] || "").includes(prev)
          )
        );
        if (isVoteStatOrUiLine(prev) || isDupTitle) {
          cutIdx--;
        } else {
          break;
        }
      }
      text = lines.slice(0, cutIdx).join("\n").trim();
    }
  }
  return text;
}

function extractPollInfoFromStatusObj(root) {
  if (!root || typeof root !== "object") return null;
  const visited = new Set();
  const stack = [{ obj: root, parentKey: "" }];
  const candidates = [];

  const extractOptText = (o) => {
    if (typeof o === "string") return o.trim();
    if (o && typeof o === "object") {
      const direct =
        o.option_name ||
        o.option ||
        o.text ||
        o.title ||
        o.content ||
        o.name ||
        o.desc ||
        o.label ||
        o.choice ||
        o.item ||
        o.item_title ||
        o.item_name ||
        o.vote_title ||
        o.desc_raw ||
        "";
      if (typeof direct === "string") return direct.trim();
      if (direct && typeof direct === "object") {
        return String(direct.text || direct.content || direct.title || direct.name || "").trim();
      }
    }
    return "";
  };

  while (stack.length > 0) {
    const { obj: cur, parentKey } = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (visited.has(cur)) continue;
    visited.add(cur);

    if (!Array.isArray(cur)) {
      const strongOpts =
        cur.vote_options ||
        cur.vote_list ||
        cur.choice_list ||
        cur.option_list ||
        cur.choices ||
        cur.options;
      const weakOpts = cur.items || cur.list;
      const pairs = [
        { arr: strongOpts, isStrong: true },
        { arr: weakOpts, isStrong: false },
      ];
      const lowerParentKey = String(parentKey || "").toLowerCase();
      for (const { arr, isStrong } of pairs) {
        if (!Array.isArray(arr) || arr.length < 2) continue;
        const parsedOpts = [];
        for (const o of arr) {
          const txt = extractOptText(o);
          if (txt && !parsedOpts.includes(txt)) parsedOpts.push(txt);
        }
        if (parsedOpts.length >= 2) {
          const hasVoteSemantics =
            isStrong ||
            lowerParentKey.includes("vote") ||
            lowerParentKey.includes("poll") ||
            Boolean(
              cur.question ||
                cur.vote_title ||
                cur.partic_num ||
                cur.total_num ||
                cur.end_time ||
                cur.vote_id ||
                String(cur.type || "").toLowerCase().includes("vote") ||
                String(cur.object_type || "").toLowerCase().includes("vote")
            );
          if (!hasVoteSemantics) continue;
          const title = String(
            cur.question || cur.vote_title || cur.title || cur.subject || cur.name || cur.desc || "参与投票"
          ).trim();
          const score = (isStrong ? 100 : 0) + (cur.question || cur.vote_title ? 20 : 0) + parsedOpts.length * 10;
          candidates.push({ title, options: parsedOpts, score });
        }
      }
      for (const k of Object.keys(cur)) {
        if (cur[k] && typeof cur[k] === "object") stack.push({ obj: cur[k], parentKey: k });
      }
    } else {
      for (const item of cur) {
        if (item && typeof item === "object") stack.push({ obj: item, parentKey });
      }
    }
  }

  let voteUrl = "";
  try {
    const jsonStr = JSON.stringify(root).replace(/\\\//g, "/");
    const vMatch = jsonStr.match(/(?:https?:)?\/\/vote\.weibo\.com\/[^\s"'<>\\]+/i);
    if (vMatch) {
      voteUrl = vMatch[0].startsWith("//") ? "https:" + vMatch[0] : vMatch[0];
    }
  } catch (_) {}

  if (!candidates.length) {
    return voteUrl ? { title: "", options: [], voteUrl } : null;
  }
  candidates.sort((a, b) => b.options.length - a.options.length || b.score - a.score);
  let resolvedTitle = String(candidates[0].title || "").trim();
  if (!resolvedTitle || resolvedTitle === "参与投票" || /的?微博投票$/.test(resolvedTitle)) {
    const fallbackTitles = [
      root?.page_info?.content1,
      root?.page_info?.card_info?.title,
      root?.page_info?.title,
      root?.page_info?.page_title,
      root?.retweeted_status?.page_info?.content1,
      root?.retweeted_status?.page_info?.page_title,
    ]
      .map((s) => String(s || "").trim())
      .filter((s) => s && s !== "参与投票" && !/的?微博投票$/.test(s) && s.length <= 80);
    if (fallbackTitles.length > 0) {
      resolvedTitle = fallbackTitles[0];
    }
  }
  return {
    title: resolvedTitle || "参与投票",
    options: candidates[0].options,
    voteUrl,
  };
}

function buildCanonicalWeiboUrlFromStatus(statusObj, fallbackId = "") {
  if (statusObj && typeof statusObj === "object") {
    const uid = String(statusObj.user?.id || statusObj.user?.idstr || "").trim();
    const mblogid = String(statusObj.mblogid || statusObj.bid || "").trim();
    if (/^\d{5,15}$/.test(uid) && /^[A-Za-z0-9]{6,20}$/.test(mblogid)) {
      return `https://weibo.com/${uid}/${mblogid}`;
    }
    const mid = String(statusObj.idstr || statusObj.mid || statusObj.id || "").trim();
    if (/^\d{10,22}$/.test(mid)) {
      return `https://weibo.com/detail/${mid}`;
    }
  }
  const fb = String(fallbackId || "").trim();
  if (/^\d{10,22}$/.test(fb)) return `https://weibo.com/detail/${fb}`;
  return "";
}

function extractWeiboVisibleInfo(statusObj) {
  if (!statusObj || typeof statusObj !== "object") {
    return { visibleType: null, visibleListId: 0 };
  }
  const v = statusObj.visible;
  if (v && typeof v === "object") {
    const t = v.type != null && v.type !== "" ? Number(v.type) : null;
    const listId = v.list_id != null && v.list_id !== "" ? Number(v.list_id) : 0;
    return {
      visibleType: Number.isFinite(t) ? t : null,
      visibleListId: Number.isFinite(listId) ? listId : 0,
    };
  }
  if (v != null && v !== "") {
    const t = Number(v);
    return { visibleType: Number.isFinite(t) ? t : null, visibleListId: 0 };
  }
  return { visibleType: null, visibleListId: 0 };
}

function decodeWeiboHtmlEntities(text) {
  let out = String(text || "");
  if (!out || !out.includes("&")) return out;
  for (let pass = 0; pass < 2 && /&(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/i.test(out); pass++) {
    out = out
      .replace(/&#(\d+);/g, (m, code) => {
        const cp = Number(code);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
        try { return String.fromCodePoint(cp); } catch (_) { return m; }
      })
      .replace(/&#x([0-9a-fA-F]+);/gi, (m, hex) => {
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
        try { return String.fromCodePoint(cp); } catch (_) { return m; }
      })
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&");
  }
  return out;
}

function stripWeiboHtmlKeepNewlines(raw) {
  return decodeWeiboHtmlEntities(
    String(raw || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  ).trim();
}

function appendVideoShortUrlIfMissing(content, videoShortUrl) {
  const body = String(content || "").trim();
  const shortUrl = String(videoShortUrl || "").trim();
  if (!body || !shortUrl) return body;
  const codeMatch = shortUrl.match(/t\.cn\/([A-Za-z0-9]+)/i);
  if (codeMatch && codeMatch[1]) {
    const codeRe = new RegExp(`t\\.cn\\/${codeMatch[1]}(?![A-Za-z0-9])`, "i");
    if (codeRe.test(body)) return body;
  } else if (body.includes(shortUrl)) {
    return body;
  }
  return `${body} ${shortUrl}`;
}

async function fetchWeiboStatusForCopyBridge(idOrBid, fallbackId = "") {
  const candidates = Array.from(new Set([String(idOrBid || "").trim(), String(fallbackId || "").trim()].filter(Boolean)));
  if (!candidates.length) return null;
  const xsrfToken = await getWeiboXsrfTokenSafe();
  const desktopHeaders = {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    ...(xsrfToken ? { "X-XSRF-TOKEN": xsrfToken } : {}),
  };

  for (const cleanId of candidates) {
    try {
      const resp = await fetch(`https://weibo.com/ajax/statuses/show?id=${encodeURIComponent(cleanId)}&locale=zh-CN&isGetLongText=true`, {
        method: "GET",
        credentials: "include",
        headers: desktopHeaders,
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        if (data && typeof data === "object" && data.ok !== 0 && (data.id || data.mid || data.mblogid || data.text_raw || data.text)) {
          const inlineLongText = stripWeiboHtmlKeepNewlines(data.longText?.longTextContent || data.longTextContent_raw || "");
          const baseText = stripWeiboHtmlKeepNewlines(data.text_raw || data.text || "");
          let textRaw = inlineLongText.length > baseText.length ? inlineLongText : baseText;
          if (data.isLongText && !inlineLongText && (data.mblogid || cleanId)) {
            try {
              const ltResp = await fetch(`https://weibo.com/ajax/statuses/longtext?id=${encodeURIComponent(data.mblogid || cleanId)}`, {
                method: "GET",
                credentials: "include",
                headers: desktopHeaders,
              });
              if (ltResp.ok) {
                const ltJson = await ltResp.json().catch(() => null);
                const lt = stripWeiboHtmlKeepNewlines(ltJson?.data?.longTextContent || "");
                if (lt.length > textRaw.length) textRaw = lt;
              }
            } catch (_) {}
          }

          const outerIsVideo = isStrongVideoStatusObj(data);
          const isVote = Boolean(
            isVoteStatusObj(data) ||
            (data.retweeted_status && typeof data.retweeted_status === "object" && isVoteStatusObj(data.retweeted_status))
          );
          const weiboUrl = buildCanonicalWeiboUrlFromStatus(data, cleanId);
          const pollInfo = isVote ? extractPollInfoFromStatusObj(data) : null;
          let imageUrls = extractImagesFromStatusObj(data);
          let videoShortUrl = "";
          if (outerIsVideo) {
            const rawShort =
              String(data.page_info?.short_url || "").trim() ||
              String((Array.isArray(data.url_struct) ? data.url_struct.find((u) => /t\.cn\//i.test(String(u?.short_url || "")))?.short_url : "") || "").trim();
            if (/^https?:\/\/t\.cn\/[A-Za-z0-9]+/i.test(rawShort)) {
              videoShortUrl = rawShort.replace(/^https:/i, "http:");
            }
          }
          let retweetTextRaw = "";
          if (data.retweeted_status && typeof data.retweeted_status === "object") {
            const rtLong = stripWeiboHtmlKeepNewlines(data.retweeted_status.longText?.longTextContent || data.retweeted_status.longTextContent_raw || "");
            const rtBase = stripWeiboHtmlKeepNewlines(data.retweeted_status.text_raw || data.retweeted_status.text || "");
            retweetTextRaw = rtLong.length > rtBase.length ? rtLong : rtBase;
            if (imageUrls.length === 0 && !outerIsVideo && !isStrongVideoStatusObj(data.retweeted_status)) {
              imageUrls = extractImagesFromStatusObj(data.retweeted_status);
            }
          }
          const author = String(data.user?.screen_name || "").trim();
          const isRetweet = Boolean(data.retweeted_status && typeof data.retweeted_status === "object");
          const { visibleType, visibleListId } = extractWeiboVisibleInfo(data);
          return { textRaw, retweetTextRaw, imageUrls, isVideo: outerIsVideo, videoShortUrl, isVote, weiboUrl, pollInfo, author, isRetweet, visibleType, visibleListId };
        }
      }
    } catch (_) {}
  }

  // 兜底尝试 m.weibo.cn/statuses/show
  for (const cleanId of candidates) {
    try {
      const mResp = await fetch(`https://m.weibo.cn/statuses/show?id=${encodeURIComponent(cleanId)}`, {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json, text/plain, */*" },
      });
      if (!mResp.ok) continue;
      const mJson = await mResp.json().catch(() => null);
      const mData = mJson?.data;
      if (!mData || typeof mData !== "object") continue;
      const mLong = stripWeiboHtmlKeepNewlines(mData.longText?.longTextContent || "");
      const mBase = stripWeiboHtmlKeepNewlines(mData.raw_text || mData.text || "");
      const textRaw = mLong.length > mBase.length ? mLong : mBase;
      const outerIsVideo = isStrongVideoStatusObj(mData);
      const isVote = Boolean(
        isVoteStatusObj(mData) ||
        (mData.retweeted_status && typeof mData.retweeted_status === "object" && isVoteStatusObj(mData.retweeted_status))
      );
      const weiboUrl = buildCanonicalWeiboUrlFromStatus(mData, cleanId);
      const pollInfo = isVote ? extractPollInfoFromStatusObj(mData) : null;
      const coverKeys = outerIsVideo ? collectVideoCoverKeysFromStatus(mData) : new Set();
      const picUrls = (Array.isArray(mData.pics) ? mData.pics : [])
        .map((p) => p?.large?.url || p?.url || "")
        .filter((u) => {
          if (!u) return false;
          if (!coverKeys.size) return true;
          const norm = normalizeWeiboBridgeImageUrl(u);
          const key = norm ? norm.replace(/^https?:\/\/[^/]+/i, "").toLowerCase() : "";
          return !(key && coverKeys.has(key));
        });
      let imageUrls = dedupeBridgeImageUrls(picUrls);
      let retweetTextRaw = "";
      if (mData.retweeted_status && typeof mData.retweeted_status === "object") {
        const mRtLong = stripWeiboHtmlKeepNewlines(mData.retweeted_status.longText?.longTextContent || "");
        const mRtBase = stripWeiboHtmlKeepNewlines(mData.retweeted_status.raw_text || mData.retweeted_status.text || "");
        retweetTextRaw = mRtLong.length > mRtBase.length ? mRtLong : mRtBase;
        if (imageUrls.length === 0 && !outerIsVideo && !isStrongVideoStatusObj(mData.retweeted_status) && Array.isArray(mData.retweeted_status.pics)) {
          imageUrls = dedupeBridgeImageUrls(mData.retweeted_status.pics.map((p) => p?.large?.url || p?.url || "").filter(Boolean));
        }
      }
      const author = String(mData.user?.screen_name || "").trim();
      const isRetweet = Boolean(mData.retweeted_status && typeof mData.retweeted_status === "object");
      const { visibleType, visibleListId } = extractWeiboVisibleInfo(mData);
      return { textRaw, retweetTextRaw, imageUrls, isVideo: outerIsVideo, isVote, weiboUrl, pollInfo, author, isRetweet, visibleType, visibleListId };
    } catch (_) {}
  }
  return null;
}

function normalizeBridgeMatchStr(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, "")
    .toLowerCase();
}

function doesPastedTextMatchBridge(pastedText, record, now = Date.now()) {
  if (!record || typeof record !== "object") return false;
  if (!Number.isFinite(record.expiresAt) || now >= record.expiresAt) return false;
  const pNorm = normalizeBridgeMatchStr(pastedText);
  if (!pNorm) return false;

  const candidates = [record.textRaw, record.cardText, record.retweetTextRaw]
    .map(normalizeBridgeMatchStr)
    .filter(Boolean);
  if (!candidates.length) return false;

  for (const cand of candidates) {
    if (cand === pNorm) return true;
    const minLen = Math.min(pNorm.length, cand.length);
    if (minLen >= 6 && (cand.includes(pNorm) || pNorm.includes(cand))) return true;
    if (minLen >= 16 && cand.slice(0, 16) === pNorm.slice(0, 16)) return true;
    if (pNorm.length >= 16 && cand.length >= 16) {
      const chunkLen = 8;
      const chunks = [];
      for (let i = 0; i <= pNorm.length - chunkLen; i += chunkLen) {
        chunks.push(pNorm.slice(i, i + chunkLen));
      }
      if (chunks.length >= 2) {
        const hits = chunks.filter((c) => cand.includes(c)).length;
        if (hits >= 2 && hits / chunks.length >= 0.45) return true;
      }
    }
    if (pNorm.length >= 2 && (cand.includes(pNorm) || pNorm.includes(cand)) && (now - Number(record.createdAt || 0) <= 90000)) {
      return true;
    }
  }
  return false;
}

async function handleWeiboCopyCapture(payload = {}) {
  const seq = ++weiboCopyBridgeSeq;
  const now = Date.now();
  const bid = String(payload.bid || "").trim();
  const mid = String(payload.mid || "").trim();
  const isVideoCard = Boolean(payload.isVideoCard);
  const domImageUrls = isVideoCard ? [] : dedupeBridgeImageUrls(payload.domImageUrls);
  const cardText = String(payload.cardText || "").slice(0, 3000).trim();

  const lookupId = bid || mid;
  const fallbackId = bid && mid && bid !== mid ? mid : "";
  const initialRecord = {
    schemaVersion: WEIBO_COPY_BRIDGE_SCHEMA_VERSION,
    seq,
    bid,
    mid,
    isVideoCard,
    cardText,
    textRaw: "",
    retweetTextRaw: "",
    // 有 bid/mid 时等待接口权威 pic_ids/pic_infos 结果，不先暴露可能含视频封面的 DOM 兜底图
    imageUrls: lookupId ? [] : domImageUrls,
    fallbackDomImageUrls: domImageUrls,
    phase: lookupId ? "pending" : "dom-only",
    createdAt: now,
    expiresAt: now + WEIBO_COPY_BRIDGE_TTL_MS,
  };
  await chrome.storage.local.set({ [WEIBO_COPY_BRIDGE_KEY]: initialRecord }).catch(() => {});

  if (!lookupId) {
    inFlightWeiboCopyBridgePromise = null;
    return { seq, images: domImageUrls.length, phase: "dom-only" };
  }

  const enrichPromise = (async () => {
    const apiData = await fetchWeiboStatusForCopyBridge(lookupId, fallbackId);
    if (seq !== weiboCopyBridgeSeq) return;
    // 接口成功时以 apiData.imageUrls 为唯一真源（纯视频/纯文本微博合法为空数组 []，绝不回退 DOM 封面图）
    const mergedUrls = apiData ? apiData.imageUrls : (isVideoCard ? [] : domImageUrls);
    const finalRecord = {
      ...initialRecord,
      textRaw: apiData?.textRaw || "",
      retweetTextRaw: apiData?.retweetTextRaw || "",
      isVideoCard: isVideoCard || Boolean(apiData?.isVideo),
      imageUrls: mergedUrls,
      phase: apiData ? "ready" : "dom-fallback",
    };
    await chrome.storage.local.set({ [WEIBO_COPY_BRIDGE_KEY]: finalRecord }).catch(() => {});
  })().catch(() => {}).finally(() => {
    if (inFlightWeiboCopyBridgePromise === enrichPromise) {
      inFlightWeiboCopyBridgePromise = null;
    }
  });
  inFlightWeiboCopyBridgePromise = enrichPromise;
  return { seq, images: domImageUrls.length, phase: initialRecord.phase };
}

async function saveBridgeImagesToLocalAssets(fetchedList) {
  const valid = (Array.isArray(fetchedList) ? fetchedList : []).filter((it) => it && it.dataUrl);
  if (!valid.length) return [];
  const now = Date.now();
  const payload = {};
  const newEntries = [];
  const saved = [];
  for (let i = 0; i < valid.length; i++) {
    const item = valid[i];
    const id = `img_wb_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`;
    const url = `${LOCAL_IMG_URI_PREFIX}${id}`;
    const storageKey = `${LOCAL_IMG_STORAGE_PREFIX}${id}`;
    const ext = item.mime?.includes("png") ? "png" : item.mime?.includes("gif") ? "gif" : item.mime?.includes("webp") ? "webp" : "jpg";
    const filename = `weibo_${String(i + 1).padStart(2, "0")}.${ext}`;
    payload[storageKey] = {
      id,
      filename,
      mime: item.mime || "image/jpeg",
      dataUrl: item.dataUrl,
      createdAt: now,
    };
    newEntries.push({ id, createdAt: now });
    saved.push({ url, filename, mime: item.mime || "image/jpeg", dataUrl: item.dataUrl });
  }
  const existingRes = await chrome.storage.local.get([LOCAL_IMG_INDEX_KEY]).catch(() => ({}));
  const existingIndex = Array.isArray(existingRes?.[LOCAL_IMG_INDEX_KEY]) ? existingRes[LOCAL_IMG_INDEX_KEY] : [];
  const seenIds = new Set(existingIndex.map((e) => e?.id).filter(Boolean));
  payload[LOCAL_IMG_INDEX_KEY] = [...existingIndex, ...newEntries.filter((e) => !seenIds.has(e.id))];
  await chrome.storage.local.set(payload);
  return saved;
}

async function handleMatchWeiboCopyBridge(pastedText) {
  const cleanText = String(pastedText || "").trim();
  if (!cleanText) return { ok: true, matched: false, images: [] };

  if (inFlightWeiboCopyBridgePromise) {
    await Promise.race([
      inFlightWeiboCopyBridgePromise,
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
  }

  const stored = await chrome.storage.local.get([WEIBO_COPY_BRIDGE_KEY]).catch(() => ({}));
  let record = stored?.[WEIBO_COPY_BRIDGE_KEY];
  if (record && record.schemaVersion !== WEIBO_COPY_BRIDGE_SCHEMA_VERSION) {
    // 丢弃旧版本缓存（避免重载插件后继续命中修复前混入视频封面的旧缓存）
    await chrome.storage.local.remove([WEIBO_COPY_BRIDGE_KEY]).catch(() => {});
    record = null;
  }
  if (record && record.phase === "pending" && (record.bid || record.mid)) {
    const apiData = await fetchWeiboStatusForCopyBridge(record.bid || record.mid, record.bid && record.mid ? record.mid : "");
    const fallbackDom = !record.isVideoCard && Array.isArray(record.fallbackDomImageUrls) ? record.fallbackDomImageUrls : [];
    record = {
      ...record,
      textRaw: apiData?.textRaw || record.textRaw || "",
      retweetTextRaw: apiData?.retweetTextRaw || record.retweetTextRaw || "",
      isVideoCard: Boolean(record.isVideoCard || apiData?.isVideo),
      imageUrls: apiData ? apiData.imageUrls : fallbackDom,
      phase: apiData ? "ready" : "dom-fallback",
    };
    await chrome.storage.local.set({ [WEIBO_COPY_BRIDGE_KEY]: record }).catch(() => {});
  }
  if (!record || !doesPastedTextMatchBridge(cleanText, record)) {
    // 若尚未注入到用户之前已打开的微博页，后台静默补注入一次，确保下次点击「完整」即刻生效
    injectWeiboCopyBridgeIntoOpenTabs().catch(() => {});
    return { ok: true, matched: false, images: [] };
  }
  // 非接口权威兜底模式（dom-only / dom-fallback）下，若粘贴文本自身带视频链接或视频卡标记，拒绝导入未校验的 DOM 图片
  const pastedLooksLikeVideoOnly =
    record.phase !== "ready" &&
    (record.isVideoCard || /(?:video\.weibo\.com|weibo\.com\/tv\/show\/|https?:\/\/t\.cn\/[A-Za-z0-9]+)/i.test(cleanText));
  const urls = pastedLooksLikeVideoOnly ? [] : dedupeBridgeImageUrls(record.imageUrls);
  if (!urls.length) {
    return { ok: true, matched: true, images: [] };
  }

  const results = new Array(urls.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(3, urls.length);
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= urls.length) return;
      results[idx] = await fetchImageAsBase64(urls[idx], 15000);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const fetched = results.filter(Boolean);
  if (!fetched.length) {
    return { ok: false, matched: true, images: [], error: "匹配到微博原图但下载失败，请检查网络或微博登录态" };
  }
  const savedImages = await saveBridgeImagesToLocalAssets(fetched);
  return { ok: true, matched: true, images: savedImages };
}

async function handleSendWeiboToQuickPost(payload = {}, sender = null) {
  const bid = String(payload.bid || "").trim();
  const mid = String(payload.mid || "").trim();
  const rawPostUrl = String(payload.postUrl || "").trim();
  const isVideoCard = Boolean(payload.isVideoCard);
  const isVoteCard = Boolean(payload.isVoteCard);
  const domImageUrls = isVideoCard ? [] : dedupeBridgeImageUrls(payload.domImageUrls);
  const copiedText = String(payload.copiedText || "").trim();
  const cardText = String(payload.cardText || "").slice(0, 3000).trim();

  const lookupId = bid || mid;
  const fallbackId = bid && mid && bid !== mid ? mid : "";
  const apiData = lookupId ? await fetchWeiboStatusForCopyBridge(lookupId, fallbackId) : null;

  let finalContent = copiedText;
  if (!finalContent) {
    let fallbackText = String(apiData?.textRaw || "").trim();
    if (!fallbackText && apiData?.retweetTextRaw) {
      fallbackText = String(apiData.retweetTextRaw || "").trim();
    }
    if (fallbackText && apiData?.videoShortUrl) {
      fallbackText = appendVideoShortUrlIfMissing(fallbackText, apiData.videoShortUrl);
    }
    finalContent = fallbackText || cardText;
  }

  const isVotePost = Boolean(
    apiData?.isVote ||
    isVoteCard ||
    /https?:\/\/vote\.weibo\.com\/\S+/i.test(finalContent)
  );

  // 决定配图：有接口权威结果时严格以 apiData.imageUrls 为准（视频帖为 []，绝不带视频封面）
  const looksLikeVideoOnly =
    Boolean(apiData?.isVideo) ||
    isVideoCard ||
    (!apiData && /(?:video\.weibo\.com|weibo\.com\/tv\/show\/|https?:\/\/t\.cn\/[A-Za-z0-9]+)/i.test(finalContent));
  const candidateImageUrls = apiData
    ? dedupeBridgeImageUrls(apiData.imageUrls)
    : (looksLikeVideoOnly ? [] : domImageUrls);

  if (!isVotePost && !finalContent && !candidateImageUrls.length) {
    return { ok: false, error: "未提取到有效微博正文或配图" };
  }

  let savedImages = [];
  if (candidateImageUrls.length > 0) {
    const results = new Array(candidateImageUrls.length).fill(null);
    let cursor = 0;
    const workerCount = Math.min(3, candidateImageUrls.length);
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= candidateImageUrls.length) return;
        results[idx] = await fetchImageAsBase64(candidateImageUrls[idx], 15000);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const fetched = results.filter(Boolean);
    if (fetched.length > 0) {
      savedImages = await saveBridgeImagesToLocalAssets(fetched);
    }
  }

  const tryOpenPopup = async () => {
    if (typeof chrome?.action?.openPopup !== "function") return false;
    try {
      const winId = sender?.tab?.windowId;
      if (Number.isInteger(winId)) {
        await chrome.action.openPopup({ windowId: winId });
      } else {
        await chrome.action.openPopup();
      }
      return true;
    } catch (_) {
      return false;
    }
  };

  // 投票微博自动分流至「任务解析」并直接解析出投票任务卡片（失败时优雅降级填输入框，不覆盖快捷直发草稿）
  if (isVotePost) {
    const canonicalPostUrl =
      String(apiData?.weiboUrl || "").trim() ||
      (/^https?:\/\/(?:www\.|m\.)?(?:weibo\.com|weibo\.cn)\/\S+$/i.test(rawPostUrl) ? rawPostUrl : "") ||
      (/^\d{10,22}$/.test(mid) ? `https://weibo.com/detail/${mid}` : "");
    const parserInputText = canonicalPostUrl || finalContent;
    if (!parserInputText) {
      return { ok: false, error: "未提取到有效的投票微博链接或正文" };
    }
    const storedSharedImages = savedImages.map((item) => ({
      url: item.url,
      filename: item.filename || "weibo.jpg",
      mime: item.mime || "image/jpeg",
    }));

    let resolvedPoll = null;
    const apiPoll = apiData?.pollInfo;
    const rawApiBodyText = String(apiData?.textRaw || apiData?.retweetTextRaw || "").trim();
    if (apiPoll && Array.isArray(apiPoll.options) && apiPoll.options.length >= 2) {
      const apiCleanBody = cleanVotePostBodyText(rawApiBodyText, apiPoll.options, apiPoll.title);
      const fallbackCleanBody = apiCleanBody || cleanVotePostBodyText(finalContent, apiPoll.options, apiPoll.title);
      resolvedPoll = {
        content: fallbackCleanBody,
        pollTitle: String(apiPoll.title || "参与投票").trim() || "参与投票",
        pollOptions: apiPoll.options.slice(),
      };
    }

    // 若接口未拿到选项，或疑似 3 项预览截断且存在独立 vote.weibo.com 地址，则调用完整投票克隆引擎补全
    const needDeepClone =
      Boolean(canonicalPostUrl) &&
      (
        !resolvedPoll ||
        (resolvedPoll.pollOptions.length === 3 && Boolean(apiPoll?.voteUrl))
      );
    if (needDeepClone) {
      try {
        const cloned = await extractPollFromWeiboUrl(canonicalPostUrl);
        if (cloned && Array.isArray(cloned.pollOptions) && cloned.pollOptions.length >= 2) {
          if (!resolvedPoll || cloned.pollOptions.length >= resolvedPoll.pollOptions.length) {
            const clonedTitle = String(cloned.pollTitle || "参与投票").trim() || "参与投票";
            const clonedBody =
              cleanVotePostBodyText(cloned.content || "", cloned.pollOptions, clonedTitle) ||
              cleanVotePostBodyText(rawApiBodyText, cloned.pollOptions, clonedTitle) ||
              cleanVotePostBodyText(finalContent, cloned.pollOptions, clonedTitle);
            resolvedPoll = {
              content: clonedBody,
              pollTitle: clonedTitle,
              pollOptions: cloned.pollOptions.slice(),
            };
          }
        }
      } catch (cloneErr) {
        console.warn("直发自动克隆投票降级:", cloneErr?.message || cloneErr);
      }
    }

    const parsedTasks = resolvedPoll && resolvedPoll.pollOptions.length >= 2
      ? [
          {
            id: `parsed_${Date.now()}_clone`,
            account: "",
            content: resolvedPoll.content || parserInputText,
            poll: {
              title: resolvedPoll.pollTitle || "参与投票",
              options: resolvedPoll.pollOptions,
              days: 30,
            },
            repostUrl: "",
            commentOriginal: false,
            scatterPublish: false,
            imgUrls: storedSharedImages.map((it) => it.url).filter(Boolean),
            docName: "投票克隆",
            row: "1",
            targetCell: "-",
          },
        ]
      : [];

    await chrome.storage.local.set({
      cachedParsedInput: parserInputText,
      cachedParsedTasks: parsedTasks,
      cachedParsedSharedImages: storedSharedImages,
      cachedParsedAt: Date.now(),
      lastActivePopupTab: "parser",
    });

    const pollParsed = parsedTasks.length > 0;
    chrome.runtime.sendMessage({
      action: "TASK_PARSER_INPUT_UPDATED",
      payload: {
        inputText: parserInputText,
        parsedTasks,
        images: savedImages,
        switchToParser: true,
        isVote: true,
        pollParsed,
        pollTitle: pollParsed ? parsedTasks[0].poll.title : "",
        pollOptionCount: pollParsed ? parsedTasks[0].poll.options.length : 0,
      },
    }).catch(() => {});

    const popupOpened = await tryOpenPopup();
    return {
      ok: true,
      targetTab: "parser",
      isVote: true,
      pollParsed,
      pollTitle: pollParsed ? parsedTasks[0].poll.title : "",
      pollOptionCount: pollParsed ? parsedTasks[0].poll.options.length : 0,
      parserInput: parserInputText,
      contentLength: parserInputText.length,
      imageCount: savedImages.length,
      popupOpened,
    };
  }

  // 读取现有快捷直发草稿，保留已选账号，直接覆盖正文与配图
  const stored = await chrome.storage.local.get(["quickPostDraft"]).catch(() => ({}));
  const existingAccounts = Array.isArray(stored?.quickPostDraft?.accounts)
    ? stored.quickPostDraft.accounts.map((a) => String(a || "").trim()).filter(Boolean)
    : [];

  const nextDraft = {
    accounts: existingAccounts,
    content: finalContent,
    repostUrl: "",
    commentOriginal: false,
    imgUrls: savedImages.map((item) => ({
      url: item.url,
      filename: item.filename || "weibo.jpg",
      mime: item.mime || "image/jpeg",
    })),
    updatedAt: Date.now(),
  };

  await chrome.storage.local.set({
    quickPostDraft: nextDraft,
    lastActivePopupTab: "quickPost",
  });

  chrome.runtime.sendMessage({
    action: "QUICK_POST_DRAFT_UPDATED",
    payload: {
      draft: nextDraft,
      images: savedImages,
      switchToQuickPost: true,
    },
  }).catch(() => {});

  const popupOpened = await tryOpenPopup();

  return {
    ok: true,
    targetTab: "quickPost",
    isVote: false,
    contentLength: finalContent.length,
    imageCount: savedImages.length,
    preservedAccounts: existingAccounts.length,
    popupOpened,
  };
}

// ─────────────────────────────────────────────────────────────
// PC 微博网页版发博自动散列直发（仅监听指定源账号如「新浪热点」，复用快捷直发分组与散列链路）
// ─────────────────────────────────────────────────────────────
const DEFAULT_AUTO_RELAY_CONFIG = {
  enabled: false,
  sourceAccount: "新浪热点",
  presetId: "",
  mode: "countdown", // "countdown" | "instant" | "manual"
  delaySec: 8,
  timeWindowEnabled: false,
  startTime: "08:00",
  endTime: "23:00",
};
const AUTO_RELAY_SEEN_KEY = "__autoRelaySeenIds__";
const AUTO_RELAY_MUTED_TOPICS_KEY = "__autoRelayMutedTopics__";
const AUTO_RELAY_SENT_TOPICS_KEY = "__autoRelaySentTopics__";
const AUTO_RELAY_MUTED_TOPIC_TTL_MS = 24 * 60 * 60 * 1000;
const AUTO_RELAY_SENT_TOPIC_TTL_MS = 24 * 60 * 60 * 1000;
const AUTO_RELAY_MUTED_TOPIC_LIMIT = 100;
const AUTO_RELAY_SENT_TOPIC_LIMIT = 200;
const pendingAutoRelays = new Map();
let autoRelaySeenQueue = Promise.resolve();
let autoRelayMutedTopicQueue = Promise.resolve();
let autoRelaySentTopicQueue = Promise.resolve();

function normalizeAutoRelayTime(raw, fallback) {
  const s = String(raw || "").trim();
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function isWithinAutoRelayTimeWindow(cfg, now = Date.now()) {
  if (!cfg || !cfg.timeWindowEnabled) return true;
  const startStr = normalizeAutoRelayTime(cfg.startTime, DEFAULT_AUTO_RELAY_CONFIG.startTime);
  const endStr = normalizeAutoRelayTime(cfg.endTime, DEFAULT_AUTO_RELAY_CONFIG.endTime);
  const [sh, sm] = startStr.split(":").map(Number);
  const [eh, em] = endStr.split(":").map(Number);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return true;
  const d = new Date(now);
  const curMin = d.getHours() * 60 + d.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin <= endMin;
  }
  // 跨午夜时段（如 22:00 ~ 02:00）
  return curMin >= startMin || curMin <= endMin;
}

function normalizeAutoRelayConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const validModes = new Set(["countdown", "instant", "manual"]);
  const mode = validModes.has(src.mode) ? src.mode : DEFAULT_AUTO_RELAY_CONFIG.mode;
  const rawDelay = Number(src.delaySec);
  const delaySec = Number.isFinite(rawDelay) ? Math.max(3, Math.min(60, Math.round(rawDelay))) : DEFAULT_AUTO_RELAY_CONFIG.delaySec;
  return {
    enabled: Boolean(src.enabled),
    sourceAccount: String(src.sourceAccount || DEFAULT_AUTO_RELAY_CONFIG.sourceAccount).trim() || DEFAULT_AUTO_RELAY_CONFIG.sourceAccount,
    presetId: String(src.presetId || "").trim(),
    mode,
    delaySec,
    timeWindowEnabled: Boolean(src.timeWindowEnabled),
    startTime: normalizeAutoRelayTime(src.startTime, DEFAULT_AUTO_RELAY_CONFIG.startTime),
    endTime: normalizeAutoRelayTime(src.endTime, DEFAULT_AUTO_RELAY_CONFIG.endTime),
  };
}

function resolveAutoRelayPresets(rawPresets, disabledAccounts, sourceAccount) {
  const disabledSet = new Set(
    (Array.isArray(disabledAccounts) ? disabledAccounts : [])
      .map((a) => String(a || "").replace(/\s+/g, "").toLowerCase())
      .filter(Boolean)
  );
  const sourceNorm = String(sourceAccount || "").replace(/\s+/g, "").toLowerCase();
  const out = [];
  for (const preset of (Array.isArray(rawPresets) ? rawPresets : [])) {
    if (!preset || !preset.name || !Array.isArray(preset.accounts)) continue;
    const seen = new Set();
    const accounts = [];
    for (const rawAcct of preset.accounts) {
      const acct = String(rawAcct || "").trim();
      const norm = acct.replace(/\s+/g, "").toLowerCase();
      if (!acct || !norm || norm === sourceNorm || disabledSet.has(norm) || seen.has(norm)) continue;
      seen.add(norm);
      accounts.push(acct);
    }
    if (accounts.length === 0) continue;
    out.push({
      id: String(preset.id || preset.name),
      name: String(preset.name),
      accounts,
      count: accounts.length,
    });
  }
  return out;
}

function prunePendingAutoRelays(now = Date.now()) {
  for (const [k, v] of pendingAutoRelays.entries()) {
    if (!v || now - Number(v.createdAt || 0) > 5 * 60 * 1000) {
      pendingAutoRelays.delete(k);
    }
  }
  while (pendingAutoRelays.size > 20) {
    const oldestKey = pendingAutoRelays.keys().next().value;
    if (!oldestKey) break;
    pendingAutoRelays.delete(oldestKey);
  }
}

async function claimAutoRelaySeenKey(seenKey) {
  const key = String(seenKey || "").trim();
  if (!key) return false;
  let claimed = false;
  autoRelaySeenQueue = autoRelaySeenQueue.then(async () => {
    const stored = await chrome.storage.local.get([AUTO_RELAY_SEEN_KEY]).catch(() => ({}));
    const list = Array.isArray(stored?.[AUTO_RELAY_SEEN_KEY]) ? stored[AUTO_RELAY_SEEN_KEY] : [];
    if (list.includes(key)) {
      claimed = false;
      return;
    }
    const next = [key, ...list].slice(0, 100);
    await chrome.storage.local.set({ [AUTO_RELAY_SEEN_KEY]: next }).catch(() => {});
    claimed = true;
  }).catch(() => {});
  await autoRelaySeenQueue;
  return claimed;
}

async function dispatchAutoRelayScatter({ content, imgUrls, accounts, presetName, silentMode = true }) {
  await stateReady;
  const nowTs = Date.now();
  const cleanAccounts = Array.isArray(accounts) ? accounts.filter(Boolean) : [];
  if (!cleanAccounts.length) {
    throw new Error(`分组「${presetName || "未命名"}」剔除源账号后无可用目标账号`);
  }
  const tasks = cleanAccounts.map((acct, idx) => ({
    id: `ar_${nowTs}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    row: idx + 1,
    account: acct,
    content,
    targetCell: "-",
    docId: "auto_relay",
    docName: `自动散列(${presetName || "分组"})`,
    docUrl: "",
    targetSheetId: "",
    poll: null,
    repostUrl: "",
    commentOriginal: false,
    scatterPublish: true,
    publishFirstSolo: false,
    imgUrls: Array.isArray(imgUrls) ? imgUrls : [],
    dryRun: false,
  }));

  const runConfig = {
    docs: [],
    dryRun: false,
    silentMode: silentMode !== false,
    allowDuplicateBypass: false,
    asyncWriteBack: true,
    selectedTasks: tasks,
  };

  if (state.isRunning || pipelineReservation || pipelineQueue.length > 0) {
    const entry = {
      id: `q_autorelay_${nowTs}_${Math.random().toString(36).slice(2, 6)}`,
      kind: "manual",
      config: runConfig,
      clearParserCacheOnSuccess: false,
      createdAt: nowTs,
    };
    pipelineQueue.push(entry);
    const pos = pipelineQueue.length;
    syncPipelineQueueProgress();
    appendLog(`[自动散列] 当前有任务运行中，已将【${presetName}(${cleanAccounts.length}号)】排入队列第 ${pos} 位`, "info");
    return { ok: true, queued: true, queuePosition: pos, presetName, accountCount: cleanAccounts.length };
  }

  const resv = {};
  pipelineReservation = resv;
  appendLog(`[自动散列] 开始静默散列发布至【${presetName}(${cleanAccounts.length}号)】...`, "info");
  startPipeline(runConfig, resv)
    .then((summary) => {
      appendLog(`[自动散列] 【${presetName}】完成：已发布 ${summary?.published || 0} 条`, "success");
    })
    .catch((err) => {
      appendLog(`[自动散列] 【${presetName}】执行异常: ${err?.message || err}`, "error");
    })
    .finally(() => {
      if (pipelineReservation === resv) pipelineReservation = null;
      scheduleNextPipelineDrain();
    });

  return { ok: true, queued: false, presetName, accountCount: cleanAccounts.length };
}

function normalizeAutoRelayTopicKey(topic) {
  return String(topic || "")
    .replace(/^#+|#+$/g, "")
    .replace(/\s+/g, "")
    .toLowerCase()
    .trim();
}

function rememberAutoRelayMutedTopic(topic, now = Date.now()) {
  const cleanTopic = String(topic || "").replace(/^#+|#+$/g, "").trim();
  const key = normalizeAutoRelayTopicKey(cleanTopic);
  if (!key) return Promise.resolve(null);
  const op = autoRelayMutedTopicQueue.then(async () => {
    const stored = await chrome.storage.local.get([AUTO_RELAY_MUTED_TOPICS_KEY]).catch(() => ({}));
    const rawList = Array.isArray(stored?.[AUTO_RELAY_MUTED_TOPICS_KEY]) ? stored[AUTO_RELAY_MUTED_TOPICS_KEY] : [];
    const valid = rawList.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        entry.key &&
        entry.key !== key &&
        now - Number(entry.mutedAt || 0) < AUTO_RELAY_MUTED_TOPIC_TTL_MS
    );
    const next = [{ key, topic: cleanTopic, mutedAt: now }, ...valid].slice(0, AUTO_RELAY_MUTED_TOPIC_LIMIT);
    await chrome.storage.local.set({ [AUTO_RELAY_MUTED_TOPICS_KEY]: next }).catch(() => {});
    return cleanTopic;
  });
  autoRelayMutedTopicQueue = op.then(() => {}, () => {});
  return op;
}

function rememberAutoRelaySentTopic(topicOrTopics, now = Date.now()) {
  const rawInput = Array.isArray(topicOrTopics) ? topicOrTopics : [topicOrTopics];
  const pairs = [];
  const seenKeys = new Set();
  for (const item of rawInput) {
    const cleanTopic = String(item || "").replace(/^#+|#+$/g, "").trim();
    const key = normalizeAutoRelayTopicKey(cleanTopic);
    if (key && !seenKeys.has(key)) {
      seenKeys.add(key);
      pairs.push({ key, topic: cleanTopic, sentAt: now });
    }
  }
  if (!pairs.length) return Promise.resolve(null);
  const op = autoRelaySentTopicQueue.then(async () => {
    const stored = await chrome.storage.local.get([AUTO_RELAY_SENT_TOPICS_KEY]).catch(() => ({}));
    const rawList = Array.isArray(stored?.[AUTO_RELAY_SENT_TOPICS_KEY]) ? stored[AUTO_RELAY_SENT_TOPICS_KEY] : [];
    const valid = rawList.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        entry.key &&
        !seenKeys.has(entry.key) &&
        now - Number(entry.sentAt || 0) < AUTO_RELAY_SENT_TOPIC_TTL_MS
    );
    const next = [...pairs, ...valid].slice(0, AUTO_RELAY_SENT_TOPIC_LIMIT);
    await chrome.storage.local.set({ [AUTO_RELAY_SENT_TOPICS_KEY]: next }).catch(() => {});
    return Array.isArray(topicOrTopics) ? pairs.map((p) => p.topic) : pairs[0].topic;
  });
  autoRelaySentTopicQueue = op.then(() => {}, () => {});
  return op;
}

async function fetchAndSaveAutoRelayImages(candidateImageUrls = []) {
  const urls = Array.isArray(candidateImageUrls) ? candidateImageUrls.filter(Boolean) : [];
  if (!urls.length) return [];
  const results = new Array(urls.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(3, urls.length);
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= urls.length) return;
      results[idx] = await fetchImageAsBase64(urls[idx], 15000);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const fetched = results.filter(Boolean);
  if (!fetched.length) return [];
  const saved = await saveBridgeImagesToLocalAssets(fetched);
  return saved.map((it) => it.url).filter(Boolean);
}

async function findAutoRelayExcludedTopic(postTags = [], now = Date.now()) {
  const tagPairs = [];
  const seenInputKeys = new Set();
  for (const t of Array.isArray(postTags) ? postTags : []) {
    const raw = String(t || "").replace(/^#+|#+$/g, "").trim();
    const key = normalizeAutoRelayTopicKey(raw);
    if (key && !seenInputKeys.has(key)) {
      seenInputKeys.add(key);
      tagPairs.push({ raw, key });
    }
  }
  if (!tagPairs.length) return null;

  const stored = await chrome.storage.local.get([
    AUTO_RELAY_MUTED_TOPICS_KEY,
    AUTO_RELAY_SENT_TOPICS_KEY,
    "scheduledTasks",
    "cachedScannedTasks",
    "cachedParsedTasks",
    "publishLedger",
    "hotsearchHistory",
  ]).catch(() => ({}));

  const collectKeysFromTaskList = (list) => {
    const keys = new Set();
    if (!Array.isArray(list)) return keys;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const texts = [
        item.fullContent,
        item.content,
        item.localOverrides?.content,
        item.originalContent,
        item.contentSummary,
        item.contentPreview,
      ];
      for (const txt of texts) {
        if (!txt) continue;
        for (const tag of extractAutoRelayHashtags(txt)) {
          const k = normalizeAutoRelayTopicKey(tag);
          if (k) keys.add(k);
        }
      }
    }
    return keys;
  };

  // === 1. 严格一票否决（ANY）：商业 / 待发排期 / 手动取消，命中任意一个话题即跳过 ===
  const mutedList = Array.isArray(stored?.[AUTO_RELAY_MUTED_TOPICS_KEY]) ? stored[AUTO_RELAY_MUTED_TOPICS_KEY] : [];
  const activeMutedKeys = new Set();
  for (const entry of mutedList) {
    if (!entry || typeof entry !== "object") continue;
    const k = normalizeAutoRelayTopicKey(entry.key || entry.topic);
    if (k && now - Number(entry.mutedAt || 0) < AUTO_RELAY_MUTED_TOPIC_TTL_MS) {
      activeMutedKeys.add(k);
    }
  }
  for (const pair of tagPairs) {
    if (activeMutedKeys.has(pair.key)) {
      return { reason: "muted_topic", topic: pair.raw, sourceLabel: "已取消记住的话题(24h)" };
    }
  }

  const pendingScheduledTasks = (Array.isArray(stored?.scheduledTasks) ? stored.scheduledTasks : []).filter(
    (item) => item && typeof item === "object" && item.status !== "done" && item.status !== "cancelled"
  );
  const bizHotKeys = new Set();
  const hsHistory = Array.isArray(stored?.hotsearchHistory) ? stored.hotsearchHistory : [];
  for (const item of hsHistory) {
    if (!item || typeof item !== "object") continue;
    if (String(item.topicType || "").trim() !== "商业" && item.business !== true) continue;
    const directKey = normalizeAutoRelayTopicKey(item.topic);
    if (directKey) bizHotKeys.add(directKey);
    if (item.rawText) {
      for (const tag of extractAutoRelayHashtags(item.rawText)) {
        const k = normalizeAutoRelayTopicKey(tag);
        if (k) bizHotKeys.add(k);
      }
    }
  }

  const strictSources = [
    { reason: "doc_topic", label: "定时管理", keys: collectKeysFromTaskList(pendingScheduledTasks) },
    { reason: "doc_topic", label: "云文档扫描缓存", keys: collectKeysFromTaskList(stored?.cachedScannedTasks) },
    { reason: "doc_topic", label: "任务解析缓存", keys: collectKeysFromTaskList(stored?.cachedParsedTasks) },
    { reason: "doc_topic", label: "热搜商业记录", keys: bizHotKeys },
  ];
  for (const src of strictSources) {
    if (!src.keys.size) continue;
    for (const pair of tagPairs) {
      if (src.keys.has(pair.key)) {
        return { reason: src.reason, topic: pair.raw, sourceLabel: src.label };
      }
    }
  }

  // === 2. 宽松排重（ALL + 24h窗口）：仅当博文所有话题都在近24h已发/待确认时拦截；有任意新话题即放行 ===
  const recentTopicSourceMap = new Map();
  const markRecentKey = (key, label) => {
    if (key && !recentTopicSourceMap.has(key)) {
      recentTopicSourceMap.set(key, label);
    }
  };

  // 2a. 正在待确认/倒计时中的自动散列队列
  prunePendingAutoRelays();
  for (const pending of pendingAutoRelays.values()) {
    if (!pending || typeof pending !== "object") continue;
    const pTags = [
      pending.verifiedTopic,
      ...(Array.isArray(pending.topics) ? pending.topics : []),
    ];
    for (const pt of pTags) {
      markRecentKey(normalizeAutoRelayTopicKey(pt), "待确认自动散列队列");
    }
  }

  // 2b. 24小时内已触发自动散列过的话题
  const sentList = Array.isArray(stored?.[AUTO_RELAY_SENT_TOPICS_KEY]) ? stored[AUTO_RELAY_SENT_TOPICS_KEY] : [];
  for (const entry of sentList) {
    if (!entry || typeof entry !== "object") continue;
    const k = normalizeAutoRelayTopicKey(entry.key || entry.topic);
    if (k && now - Number(entry.sentAt || 0) < AUTO_RELAY_SENT_TOPIC_TTL_MS) {
      markRecentKey(k, "24h内已自动散列");
    }
  }

  // 2c. 近24小时已发账本（区分文档/定时与快捷直发/散列，不再按 row > 0 误判快捷发博）
  const recentRealLedger = (Array.isArray(stored?.publishLedger) ? stored.publishLedger : []).filter((item) => {
    if (!item || typeof item !== "object") return false;
    if (item.dryRun || item.mode === "安全演练" || item.status === "error") return false;
    const ts = Number(item.timestamp || item.createdAt || item.publishedAt || 0);
    if (ts > 0 && now - ts >= AUTO_RELAY_SENT_TOPIC_TTL_MS) return false;
    return true;
  });
  const isDocOrScheduleLedger = (item) =>
    Boolean(String(item.docUrl || "").trim() || item.fromSchedule || item.scheduleId || item.trigger === "定时触发");

  for (const k of collectKeysFromTaskList(recentRealLedger.filter(isDocOrScheduleLedger))) {
    markRecentKey(k, "文档/定时已发记录");
  }
  for (const k of collectKeysFromTaskList(recentRealLedger.filter((item) => !isDocOrScheduleLedger(item)))) {
    markRecentKey(k, "近期已发账本");
  }

  if (tagPairs.length > 0 && tagPairs.every((pair) => recentTopicSourceMap.has(pair.key))) {
    const matchedLabels = Array.from(
      new Set(tagPairs.map((pair) => recentTopicSourceMap.get(pair.key)).filter(Boolean))
    );
    const topics = tagPairs.map((p) => p.raw);
    return {
      reason: "duplicate_topic",
      topic: topics.join("、"),
      topics,
      sourceLabel: matchedLabels.join("/") || "近期已发账本",
    };
  }
  return null;
}

function extractAutoRelayHashtags(text) {
  if (typeof extractHashtagsFromText === "function") {
    try {
      const list = extractHashtagsFromText(text);
      if (Array.isArray(list)) return list;
    } catch (_) {}
  }
  const raw = decodeWeiboHtmlEntities(text);
  const matches = raw.match(/#([^#\r\n]{1,50}?)#/g) || [];
  const seen = new Set();
  const out = [];
  for (const m of matches) {
    const clean = String(m || "").replace(/^#+|#+$/g, "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function extractExactTopicOtherAuthorsFromMobileCards(cards, tag, hostName) {
  const targetNorm = normalizeAutoRelayTopicKey(tag);
  if (!targetNorm || !Array.isArray(cards)) return [];
  const otherAuthors = [];
  const seen = new Set();
  const inspectBlog = (mblog) => {
    if (!mblog || typeof mblog !== "object") return;
    const rawHtml = String(mblog.raw_text || mblog.text || "");
    const plain = decodeWeiboHtmlEntities(rawHtml.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "));
    const blogTags = extractAutoRelayHashtags(plain);
    const hasExact = blogTags.some((bt) => normalizeAutoRelayTopicKey(bt) === targetNorm);
    if (!hasExact) return;
    const author = String(mblog.user?.screen_name || "").trim();
    if (author && author !== hostName && !seen.has(author)) {
      seen.add(author);
      otherAuthors.push(author);
    }
  };
  for (const card of cards) {
    if (!card || typeof card !== "object") continue;
    if (card.mblog) inspectBlog(card.mblog);
    if (Array.isArray(card.card_group)) {
      for (const g of card.card_group) {
        if (g?.mblog) inspectBlog(g.mblog);
      }
    }
  }
  return otherAuthors;
}

async function fetchMobileTopicContainerJson(tag, typeCode = "1") {
  if (typeof fetch !== "function") return null;
  const cid = encodeURIComponent(`231522type=${typeCode}&q=#${tag}#`);
  const url = `https://m.weibo.cn/api/container/getIndex?containerid=${cid}`;
  let controller = null;
  let timer = null;
  try {
    if (typeof AbortController === "function") {
      controller = new AbortController();
      timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, 8000);
    }
    const resp = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json, text/plain, */*" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp || !resp.ok) return null;
    const json = await resp.json().catch(() => null);
    if (!json || json.ok !== 1 || !json.data || typeof json.data !== "object") return null;
    return json.data;
  } catch (_) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function inspectTopicHostViaMobileJson(hashtag, hostAccountName = "新浪热点") {
  const tag = String(hashtag || "").replace(/^#+|#+$/g, "").trim();
  if (!tag) return null;
  const hostName = String(hostAccountName || "新浪热点").trim() || "新浪热点";
  const hotData = await fetchMobileTopicContainerJson(tag, "1");
  if (!hotData) return null;

  let detectedHost = "";
  const headCards = Array.isArray(hotData.cardlistInfo?.cardlist_head_cards)
    ? hotData.cardlistInfo.cardlist_head_cards
    : [];
  for (const hc of headCards) {
    const dt = String(hc?.head_data?.downtext || "").trim();
    const m = dt.match(/主持人[：:]\s*([^\s|｜]+)/);
    if (m && m[1]) {
      detectedHost = m[1].trim();
      break;
    }
  }
  if (!detectedHost && Array.isArray(hotData.cards)) {
    for (const card of hotData.cards) {
      const grp = Array.isArray(card?.card_group) ? card.card_group : [];
      const hasHostHeader = grp.some((g) => String(g?.desc || "").includes("话题主持人"));
      if (!hasHostHeader) continue;
      const hostItem = grp.find((g) => g?.user?.screen_name);
      if (hostItem?.user?.screen_name) {
        detectedHost = String(hostItem.user.screen_name).trim();
        break;
      }
    }
  }

  if (detectedHost && detectedHost === hostName) {
    return { hostStatus: "self", hostName: detectedHost, otherAuthors: [], otherAuthorsChecked: false };
  }
  if (detectedHost && !/暂无|申请|虚位/.test(detectedHost)) {
    return { hostStatus: "other", hasOtherHost: true, hostName: detectedHost, otherAuthors: [], otherAuthorsChecked: false };
  }

  // 暂无主持人时，同时检查话题下是否有其他账号发过带精确 #话题# 的博文（先查综合，再查实时 type=61 复核）
  const hotOtherAuthors = extractExactTopicOtherAuthorsFromMobileCards(hotData.cards, tag, hostName);
  if (hotOtherAuthors.length > 0) {
    return { hostStatus: "none", hostName: "", otherAuthors: hotOtherAuthors, otherAuthorsChecked: true };
  }
  const rtData = await fetchMobileTopicContainerJson(tag, "61");
  if (!rtData) {
    return { hostStatus: "none", hostName: "", otherAuthors: [], otherAuthorsChecked: false };
  }
  const rtOtherAuthors = extractExactTopicOtherAuthorsFromMobileCards(rtData.cards, tag, hostName);
  return {
    hostStatus: "none",
    hostName: "",
    otherAuthors: rtOtherAuthors,
    otherAuthorsChecked: true,
  };
}

async function verifyAutoRelayTopicHost(content, expectedHost = "新浪热点") {
  const tags = extractAutoRelayHashtags(content);
  if (!tags.length) {
    return { ok: false, reason: "no_topic", detail: "博文未包含 #话题#", checkedTags: [] };
  }
  const hostName = String(expectedHost || "新浪热点").trim() || "新浪热点";
  const hasHttpInspector = typeof inspectTopicViaHttp === "function";
  const hasMobileInspector = typeof inspectTopicHostViaMobileJson === "function";
  if (!hasHttpInspector && !hasMobileInspector) {
    return { ok: false, reason: "topic_host_unavailable", detail: "主持人校验模块未就绪", checkedTags: tags.slice(0, 3) };
  }
  const candidates = tags.slice(0, 3);
  let lastDetail = "非目标主持人";
  let needWarn = false;
  for (const tag of candidates) {
    let httpInspected = null;
    if (hasHttpInspector) {
      try {
        httpInspected = await inspectTopicViaHttp(tag, hostName);
      } catch (err) {
        lastDetail = `查询异常(${err?.message || err})`;
        needWarn = true;
      }
    }
    if (
      httpInspected &&
      !httpInspected.loginRequired &&
      (httpInspected.hostStatus === "self" || httpInspected.reason === "host_self_without_manage_href")
    ) {
      return { ok: true, topic: tag, checkedTags: candidates, passMode: "host_self" };
    }
    if (httpInspected && !httpInspected.loginRequired && (httpInspected.hostStatus === "other" || httpInspected.hasOtherHost)) {
      lastDetail = "其他账号主持";
      continue;
    }

    // s.weibo.com 为暂无主持人/受限/异常时，用 m.weibo.cn JSON 复核主持人 + 检查是否有其他账号发博
    let mobileInspected = null;
    if (hasMobileInspector) {
      mobileInspected = await inspectTopicHostViaMobileJson(tag, hostName).catch(() => null);
    }
    if (mobileInspected?.hostStatus === "self") {
      return { ok: true, topic: tag, checkedTags: candidates, passMode: "host_self" };
    }
    if (mobileInspected?.hostStatus === "other") {
      lastDetail = `其他账号主持(${mobileInspected.hostName || "未知"})`;
      continue;
    }
    if (mobileInspected?.hostStatus === "none") {
      if (mobileInspected.otherAuthorsChecked && Array.isArray(mobileInspected.otherAuthors) && mobileInspected.otherAuthors.length === 0) {
        return { ok: true, topic: tag, checkedTags: candidates, passMode: "exclusive_new_topic" };
      }
      if (Array.isArray(mobileInspected.otherAuthors) && mobileInspected.otherAuthors.length > 0) {
        const sample = mobileInspected.otherAuthors.slice(0, 2).join("、");
        lastDetail = `暂无主持人且已有其他账号发博(${sample})`;
        needWarn = false;
        continue;
      }
      lastDetail = "暂无主持人且无法确认是否独家首发";
      needWarn = true;
      continue;
    }

    if (httpInspected?.loginRequired) {
      lastDetail = "s.weibo.com未登录";
      needWarn = true;
    } else if (httpInspected?.hostStatus === "none" || httpInspected?.canApply) {
      lastDetail = "暂无主持人且无法确认是否独家首发";
      needWarn = true;
    } else if (httpInspected?.needTabFallback) {
      lastDetail = `校验受限(${httpInspected.reason || "need_tab"})`;
      needWarn = true;
    }
  }
  return {
    ok: false,
    reason: "topic_host_mismatch",
    detail: lastDetail,
    checkedTags: candidates,
    needWarn,
  };
}

async function handleAutoRelayDetected(payload = {}) {
  const stored = await chrome.storage.local.get([
    "autoRelayConfig",
    "quickPostAccountPresets",
    "disabledAccounts",
    "silentMode",
  ]).catch(() => ({}));
  const cfg = normalizeAutoRelayConfig(stored?.autoRelayConfig);
  if (!cfg.enabled) {
    return { ok: true, ignored: true, reason: "disabled" };
  }
  if (!isWithinAutoRelayTimeWindow(cfg, Number(payload.now) || Date.now())) {
    appendLog(`[自动散列] 当前不在生效时段 (${cfg.startTime}-${cfg.endTime}) 内，已跳过自动散列`, "info");
    return { ok: true, ignored: true, reason: "outside_time_window" };
  }
  if (payload.isRetweet) {
    return { ok: true, ignored: true, reason: "retweet" };
  }
  if (
    payload.visibleType != null &&
    (Number(payload.visibleType) !== 0 || Number(payload.visibleListId || 0) > 0)
  ) {
    appendLog(`[自动散列] 检测到非公开微博(visible.type=${payload.visibleType})，已跳过自动散列`, "info");
    return { ok: true, ignored: true, reason: "non_public" };
  }

  const bid = String(payload.bid || "").trim();
  const mid = String(payload.mid || "").trim();
  const rawAuthor = String(payload.author || "").trim();
  if (!bid && !mid) {
    return { ok: true, ignored: true, reason: "missing_id" };
  }
  if (rawAuthor && rawAuthor !== cfg.sourceAccount) {
    return { ok: true, ignored: true, reason: "other_author" };
  }

  const presets = resolveAutoRelayPresets(stored?.quickPostAccountPresets, stored?.disabledAccounts, cfg.sourceAccount);
  if (!presets.length) {
    appendLog(`[自动散列] 检测到发博，但「快捷直发」中暂无可用分组（或剔除 ${cfg.sourceAccount} 后为空），已跳过`, "warn");
    return { ok: true, ignored: true, reason: "no_preset" };
  }
  const selectedPreset = presets.find((p) => p.id === cfg.presetId || p.name === cfg.presetId) || presets[0];

  const seenKey = mid || bid;
  const claimed = await claimAutoRelaySeenKey(seenKey);
  if (!claimed) {
    return { ok: true, ignored: true, reason: "duplicate" };
  }

  const lookupId = bid || mid;
  const fallbackId = bid && mid && bid !== mid ? mid : "";
  let apiData = await fetchWeiboStatusForCopyBridge(lookupId, fallbackId);
  if (!apiData) {
    await new Promise((r) => setTimeout(r, 600));
    apiData = await fetchWeiboStatusForCopyBridge(lookupId, fallbackId);
  }

  const effectiveAuthor = String(apiData?.author || rawAuthor || "").trim();
  if (effectiveAuthor !== cfg.sourceAccount) {
    return { ok: true, ignored: true, reason: "author_mismatch" };
  }
  if (apiData?.isRetweet) {
    return { ok: true, ignored: true, reason: "retweet" };
  }

  const effectiveVisibleType =
    apiData?.visibleType != null
      ? Number(apiData.visibleType)
      : (payload.visibleType != null ? Number(payload.visibleType) : null);
  const effectiveVisibleListId =
    apiData?.visibleListId != null
      ? Number(apiData.visibleListId)
      : Number(payload.visibleListId || 0);
  if (effectiveVisibleType !== 0 || effectiveVisibleListId > 0) {
    const visDesc =
      effectiveVisibleType === null
        ? "可见性未知"
        : `visible.type=${effectiveVisibleType}${effectiveVisibleListId > 0 ? `,list_id=${effectiveVisibleListId}` : ""}`;
    appendLog(`[自动散列] 检测到「${cfg.sourceAccount}」非公开微博(${visDesc})，已跳过自动散列`, "info");
    return { ok: true, ignored: true, reason: "non_public" };
  }

  let finalContent = String(apiData?.textRaw || payload.textRaw || "").trim();
  if (finalContent && apiData?.videoShortUrl) {
    finalContent = appendVideoShortUrlIfMissing(finalContent, apiData.videoShortUrl);
  }
  const isVotePost = Boolean(apiData?.isVote || /https?:\/\/vote\.weibo\.com\/\S+/i.test(finalContent));
  if (isVotePost) {
    appendLog(`[自动散列] 检测到「${cfg.sourceAccount}」发布投票微博，已跳过自动散列（请使用投票克隆流程）`, "info");
    return { ok: true, ignored: true, reason: "vote" };
  }

  const candidateImageUrls = apiData ? dedupeBridgeImageUrls(apiData.imageUrls) : [];
  if (!finalContent && !candidateImageUrls.length) {
    return { ok: true, ignored: true, reason: "empty_content" };
  }

  const postTags = extractAutoRelayHashtags(finalContent);
  if (!postTags.length) {
    appendLog(`[自动散列] 博文未包含 #话题#，已跳过自动散列`, "info");
    return { ok: true, ignored: true, reason: "no_topic", detail: "博文未包含 #话题#" };
  }

  const excludedHit = await findAutoRelayExcludedTopic(postTags, Number(payload.now) || Date.now());
  if (excludedHit) {
    const topicDisplay = Array.isArray(excludedHit.topics) && excludedHit.topics.length > 1
      ? `全部话题（#${excludedHit.topics.join("#、#")}#）均`
      : `博文话题 #${excludedHit.topic}# `;
    appendLog(
      `[自动散列] ${topicDisplay}命中「${excludedHit.sourceLabel}」，已跳过自动散列`,
      "info"
    );
    return {
      ok: true,
      ignored: true,
      reason: excludedHit.reason,
      topic: excludedHit.topic,
      source: excludedHit.sourceLabel,
    };
  }

  const topicHostCheck = await verifyAutoRelayTopicHost(finalContent, cfg.sourceAccount);
  if (!topicHostCheck.ok) {
    const tagHint = topicHostCheck.checkedTags?.length
      ? `（#${topicHostCheck.checkedTags.join("#、#")}#）`
      : "";
    appendLog(
      `[自动散列] 博文话题${tagHint}校验未通过（要求「${cfg.sourceAccount}」主持或无主持独家首发，结果：${topicHostCheck.detail}），已跳过自动散列`,
      topicHostCheck.needWarn ? "warn" : "info"
    );
    return { ok: true, ignored: true, reason: topicHostCheck.reason, detail: topicHostCheck.detail };
  }
  if (topicHostCheck.passMode === "exclusive_new_topic") {
    appendLog(
      `[自动散列] 博文话题 #${topicHostCheck.topic}# 暂无主持人且无其他账号发博（独家首发），直接放行自动散列`,
      "info"
    );
  }

  const savedImgUrls = await fetchAndSaveAutoRelayImages(candidateImageUrls);

  if (cfg.mode === "instant") {
    const dispatchRes = await dispatchAutoRelayScatter({
      content: finalContent,
      imgUrls: savedImgUrls,
      accounts: selectedPreset.accounts,
      presetName: selectedPreset.name,
      silentMode: stored?.silentMode !== false,
    });
    if (dispatchRes?.ok) {
      const sentTopics = Array.from(new Set([topicHostCheck.topic, ...postTags].filter(Boolean)));
      if (sentTopics.length) await rememberAutoRelaySentTopic(sentTopics);
    }
    return {
      ok: true,
      firedImmediately: true,
      queued: Boolean(dispatchRes.queued),
      presetName: selectedPreset.name,
      accountCount: selectedPreset.count,
    };
  }

  prunePendingAutoRelays();
  const relayId = `relay_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  pendingAutoRelays.set(relayId, {
    relayId,
    content: finalContent,
    imgUrls: savedImgUrls,
    presets,
    defaultPresetId: selectedPreset.id,
    silentMode: stored?.silentMode !== false,
    topics: postTags,
    verifiedTopic: topicHostCheck.topic || postTags[0] || "",
    createdAt: Date.now(),
  });

  return {
    ok: true,
    shouldPrompt: true,
    relayId,
    summary: finalContent.replace(/\s+/g, " ").slice(0, 36),
    presetId: selectedPreset.id,
    presetName: selectedPreset.name,
    accountCount: selectedPreset.count,
    presets: presets.map((p) => ({ id: p.id, name: p.name, count: p.count })),
    mode: cfg.mode,
    delaySec: cfg.delaySec,
  };
}

async function handleAutoRelayExecute(relayId, chosenPresetId = "") {
  const id = String(relayId || "").trim();
  const pending = id ? pendingAutoRelays.get(id) : null;
  if (!pending) {
    return { ok: false, error: "该自动散列任务已过期、取消或已执行" };
  }
  pendingAutoRelays.delete(id);
  const targetId = String(chosenPresetId || pending.defaultPresetId || "").trim();
  const preset = pending.presets.find((p) => p.id === targetId || p.name === targetId) || pending.presets[0];
  if (!preset || !preset.accounts.length) {
    return { ok: false, error: "目标分组无可用账号" };
  }
  const dispatchRes = await dispatchAutoRelayScatter({
    content: pending.content,
    imgUrls: pending.imgUrls,
    accounts: preset.accounts,
    presetName: preset.name,
    silentMode: pending.silentMode,
  });
  if (dispatchRes?.ok) {
    const sentTopics = Array.from(
      new Set([pending.verifiedTopic, ...(Array.isArray(pending.topics) ? pending.topics : [])].filter(Boolean))
    );
    if (sentTopics.length) await rememberAutoRelaySentTopic(sentTopics);
  }
  return dispatchRes;
}

function resolveManualScatterPresets(rawPresets = [], disabledAccounts = []) {
  const disabledSet = new Set((Array.isArray(disabledAccounts) ? disabledAccounts : []).map((a) => String(a || "").trim()));
  const out = [];
  for (const p of Array.isArray(rawPresets) ? rawPresets : []) {
    if (!p || typeof p !== "object") continue;
    const name = String(p.name || "").trim();
    const id = String(p.id || name).trim();
    if (!name || !id) continue;
    const accounts = Array.from(
      new Set(
        (Array.isArray(p.accounts) ? p.accounts : [])
          .map((a) => String(a || "").trim())
          .filter((a) => a && !disabledSet.has(a))
      )
    );
    if (!accounts.length) continue;
    out.push({ id, name, accounts, count: accounts.length });
  }
  return out;
}

async function handlePrepareCardScatterRelay(payload = {}) {
  const stored = await chrome.storage.local.get([
    "autoRelayConfig",
    "quickPostAccountPresets",
    "disabledAccounts",
    "silentMode",
  ]).catch(() => ({}));
  const cfg = normalizeAutoRelayConfig(stored?.autoRelayConfig);
  const presets = resolveManualScatterPresets(stored?.quickPostAccountPresets, stored?.disabledAccounts);
  if (!presets.length) {
    return { ok: false, error: "「快捷直发」中暂无可用账号分组，请先在插件中保存分组" };
  }
  const chosenId = String(payload.presetId || "").trim();
  const selectedPreset = presets.find((p) => p.id === chosenId || p.name === chosenId) || presets[0];

  const bid = String(payload.bid || "").trim();
  const mid = String(payload.mid || "").trim();
  const isVideoCard = Boolean(payload.isVideoCard);
  const isVoteCard = Boolean(payload.isVoteCard);
  const domImageUrls = isVideoCard ? [] : dedupeBridgeImageUrls(payload.domImageUrls);

  let apiData = null;
  if (bid || mid) {
    apiData = await fetchWeiboStatusForCopyBridge(bid || mid, bid && mid && bid !== mid ? mid : "").catch(() => null);
  }
  const copiedText = String(payload.copiedText || "").trim();
  const cardText = String(payload.cardText || "").trim();
  let finalContent = String(apiData?.textRaw || copiedText || cardText || "").trim();
  if (copiedText.length > finalContent.length) finalContent = copiedText;
  if (finalContent && apiData?.videoShortUrl) {
    finalContent = appendVideoShortUrlIfMissing(finalContent, apiData.videoShortUrl);
  }

  const isVote = Boolean(isVoteCard || apiData?.isVote || /https?:\/\/vote\.weibo\.com\/\S+/i.test(finalContent));
  if (isVote) {
    return { ok: false, error: "投票微博请点击「直发」走投票克隆流程" };
  }

  const candidateImageUrls = apiData
    ? dedupeBridgeImageUrls(apiData.imageUrls)
    : (isVideoCard ? [] : domImageUrls);
  if (!finalContent && !candidateImageUrls.length) {
    return { ok: false, error: "未能提取到正文或图片" };
  }

  const savedImgUrls = await fetchAndSaveAutoRelayImages(candidateImageUrls);
  const postTags = extractAutoRelayHashtags(finalContent);
  if (payload.rememberDefault !== false && selectedPreset?.id) {
    await chrome.storage.local.set({ __cardScatterDefaultPresetId__: selectedPreset.id }).catch(() => {});
  }

  if (cfg.mode === "instant") {
    const dispatchRes = await dispatchAutoRelayScatter({
      content: finalContent,
      imgUrls: savedImgUrls,
      accounts: selectedPreset.accounts,
      presetName: selectedPreset.name,
      silentMode: stored?.silentMode !== false,
    });
    if (!dispatchRes?.ok) {
      return { ok: false, error: dispatchRes?.error || "立即散列调度失败" };
    }
    if (postTags.length) await rememberAutoRelaySentTopic(postTags);
    return {
      ok: true,
      firedImmediately: true,
      queued: Boolean(dispatchRes.queued),
      presetId: selectedPreset.id,
      presetName: selectedPreset.name,
      accountCount: selectedPreset.count,
      mode: "instant",
      delaySec: 0,
    };
  }

  prunePendingAutoRelays();
  const relayId = `relay_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  pendingAutoRelays.set(relayId, {
    relayId,
    content: finalContent,
    imgUrls: savedImgUrls,
    presets,
    defaultPresetId: selectedPreset.id,
    silentMode: stored?.silentMode !== false,
    topics: postTags,
    verifiedTopic: postTags[0] || "",
    skipMuteOnCancel: true,
    createdAt: Date.now(),
  });

  return {
    ok: true,
    shouldPrompt: true,
    relayId,
    summary: finalContent.replace(/\s+/g, " ").slice(0, 36),
    presetId: selectedPreset.id,
    presetName: selectedPreset.name,
    accountCount: selectedPreset.count,
    presets: presets.map((p) => ({ id: p.id, name: p.name, count: p.count })),
    mode: cfg.mode,
    delaySec: cfg.delaySec,
  };
}

async function handleAutoRelayCancel(relayId) {
  const id = String(relayId || "").trim();
  const pending = id ? pendingAutoRelays.get(id) : null;
  if (!pending) {
    return { ok: true, mutedTopics: [] };
  }
  pendingAutoRelays.delete(id);
  const mutedTopics = [];
  const topicToMute = pending.skipMuteOnCancel
    ? ""
    : String(pending.verifiedTopic || (Array.isArray(pending.topics) ? pending.topics[0] : "") || "").trim();
  if (topicToMute) {
    const savedTopic = await rememberAutoRelayMutedTopic(topicToMute);
    if (savedTopic) mutedTopics.push(savedTopic);
  }
  if (mutedTopics.length > 0) {
    appendLog(`[自动散列] 用户已取消本次自动散列，并记住跳过话题 #${mutedTopics[0]}#（24小时内同话题不再自动散列）`, "info");
  } else {
    appendLog("[自动散列] 用户已取消本次散列发布", "info");
  }
  return { ok: true, mutedTopics };
}

async function resolveDriveUrlsInDocTab(tabId, docUrl, objKeys) {
  const keys = Array.from(new Set((objKeys || []).map((k) => String(k || "").trim().toLowerCase()).filter(Boolean)));
  if (!tabId || !keys.length) return {};
  try {
    const res = await executeInTabDirect(
      tabId,
      async (targetKeys, pageUrl) => {
        const out = {};
        const xsrfMatch = String(document.cookie || "").match(/(?:^|;\s*)(?:xsrf|TOK)=([^;]+)/);
        const xsrf = xsrfMatch ? decodeURIComponent(xsrfMatch[1]) : "";
        let fileId = String(window.clientVars?.globalPadId || window.clientVars?.padId || window.padId || window.__INITIAL_STATE__?.padInfo?.padId || "").trim();
        if (!fileId) {
          try {
            const u = new URL(pageUrl || window.location.href);
            const seg = u.pathname.split("/").filter(Boolean).pop() || "";
            if (seg.length > 4 && /^[A-Za-z0-9+/=_-]+$/.test(seg)) {
              const b64 = seg.slice(1).replace(/-/g, "+").replace(/_/g, "/");
              const decoded = atob(b64);
              if (/^[A-Za-z0-9_$-]{6,48}$/.test(decoded)) fileId = decoded;
            }
          } catch (_) {}
        }
        if (!fileId) return out;

        await Promise.all(
          targetKeys.map(async (objKey) => {
            try {
              const resp = await fetch(`/v2/drive/preview/query?xsrf=${encodeURIComponent(xsrf)}`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  file_id: fileId,
                  obj_key: objKey,
                  file_url: "",
                  password: "",
                  should_retry: false,
                }),
              });
              if (!resp.ok) return;
              const data = await resp.json().catch(() => null);
              const raw = JSON.stringify(data || "");
              const m = raw.match(/https?:\/\/drive\.docs\.qq\.com\/[^"\\]+/i);
              if (m) {
                out[objKey] = m[0].replace(/\\u0026/g, "&");
              } else if (data?.result?.preview_url || data?.result?.url) {
                out[objKey] = String(data.result.preview_url || data.result.url);
              }
            } catch (_) {}
          })
        );
        return out;
      },
      [keys, docUrl || ""],
      "MAIN",
      docUrl || "",
      true,
      null,
      20000
    );
    return (res && typeof res === "object") ? res : {};
  } catch (_) {
    return {};
  }
}

async function resolveSheetResourceUrlsInDocTab(tabId, docUrl, resourceKeys) {
  const keys = Array.from(new Set((resourceKeys || []).map((k) => String(k || "").trim()).filter(Boolean)));
  if (!tabId || !keys.length) return {};
  try {
    const res = await executeInTabDirect(
      tabId,
      async (targetKeys, pageUrl) => {
        const out = {};
        let padId = String(
          window.clientVars?.globalPadId ||
          window.clientVars?.padId ||
          window.padId ||
          window.__INITIAL_STATE__?.padInfo?.padId ||
          ""
        ).trim();
        if (!padId) {
          try {
            const u = new URL(pageUrl || window.location.href);
            const seg = u.pathname.split("/").filter(Boolean).pop() || "";
            if (seg.length > 4 && /^[A-Za-z0-9+/=_-]+$/.test(seg)) {
              const b64 = seg.slice(1).replace(/-/g, "+").replace(/_/g, "/");
              const decoded = atob(b64);
              if (/^[A-Za-z0-9_-]{6,32}$/.test(decoded)) padId = decoded;
            }
          } catch (_) {}
        }
        if (!padId) return out;
        for (let i = 0; i < targetKeys.length; i += 10) {
          const batch = targetKeys.slice(i, i + 10);
          try {
            const apiUrl = `/api/sheet/${encodeURIComponent(padId)}/resources?resource_ids=${encodeURIComponent(JSON.stringify(batch))}`;
            const resp = await fetch(apiUrl, { method: "GET", credentials: "include" });
            if (!resp.ok) continue;
            const data = await resp.json().catch(() => null);
            const resourceData = data?.data?.resourceData;
            if (!resourceData || typeof resourceData !== "object") continue;
            for (const key of batch) {
              const raw = String(resourceData[key] || "").trim();
              if (!raw) continue;
              if (/^https?:\/\//i.test(raw)) out[key] = raw;
              else if (raw.startsWith("//")) out[key] = "https:" + raw;
              else if (raw.startsWith("/")) out[key] = `${window.location.origin}${raw}`;
            }
          } catch (_) {}
        }
        return out;
      },
      [keys, docUrl || ""],
      "MAIN",
      docUrl || "",
      true,
      null,
      20000
    );
    return (res && typeof res === "object") ? res : {};
  } catch (_) {
    return {};
  }
}

async function applyResolvedDriveUrlsToTasks(tabId, docUrl, tasks) {
  if (!tabId || !Array.isArray(tasks) || !tasks.length) return;
  const extractObjKey = (u) => {
    const m = String(u || "").match(/^https?:\/\/drive\.docs\.qq\.com\/([a-f0-9]{16,})(?:$|\?)/i);
    return m ? m[1].toLowerCase() : "";
  };
  const extractTdResourceKey = (u) => {
    const s = String(u || "").trim();
    return s.startsWith("tdimg://") ? s.slice("tdimg://".length) : "";
  };
  const missingKeys = [];
  const missingTdResources = [];
  for (const t of tasks) {
    for (const u of (t?.imgUrls || [])) {
      const k = extractObjKey(u);
      if (k && !String(u).includes("sign=") && !missingKeys.includes(k)) {
        missingKeys.push(k);
      }
      const rk = extractTdResourceKey(u);
      if (rk && !missingTdResources.includes(rk)) {
        missingTdResources.push(rk);
      }
    }
  }
  const resolvedMap = missingKeys.length ? await resolveDriveUrlsInDocTab(tabId, docUrl, missingKeys) : {};
  const resolvedResMap = missingTdResources.length ? await resolveSheetResourceUrlsInDocTab(tabId, docUrl, missingTdResources) : {};
  if (!Object.keys(resolvedMap).length && !Object.keys(resolvedResMap).length) return;
  for (const t of tasks) {
    if (!Array.isArray(t?.imgUrls)) continue;
    t.imgUrls = t.imgUrls.map((u) => {
      const rk = extractTdResourceKey(u);
      if (rk && resolvedResMap[rk]) return resolvedResMap[rk];
      const k = extractObjKey(u);
      return (k && !String(u).includes("sign=") && resolvedMap[k]) ? resolvedMap[k] : u;
    });
  }
}

// ─────────────────────────────────────────────────────────────
// 云文档原生环境配图提取器 (直接在 docs.qq.com 页面上下文中下载，天然携带 Referer 与 Cookie，100% 避免 403 鉴权拦截)
// ─────────────────────────────────────────────────────────────
async function downloadImagesViaDocTab(tabId, docUrl, imageUrls) {
  if (!imageUrls || !imageUrls.length) return [];
  try {
    const items = await executeInTabDirect(
      tabId,
      async (urls) => {
        const out = [];
        for (let idx = 0; idx < urls.length; idx++) {
          const u = urls[idx];
          if (!u) continue;
          let dataUrl = "";
          let mime = "image/png";

          // 方法 1: 在文档域内原生 fetch，携带文档自身 Cookie 与 Referer
          try {
            const ctrl = typeof AbortController === "function" ? new AbortController() : null;
            const fetchTimer = ctrl ? setTimeout(() => ctrl.abort(), 15000) : null;
            try {
              const resp = await fetch(u, { credentials: "include", signal: ctrl ? ctrl.signal : undefined });
              if (resp.ok) {
                const rawCt = String(resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
                if (!rawCt || /^image\/[a-z0-9.+-]+$/i.test(rawCt) || rawCt === "application/octet-stream") {
                  mime = rawCt || "image/png";
                  const buf = await resp.arrayBuffer();
                  if (buf && buf.byteLength > 0) {
                    const bytes = new Uint8Array(buf);
                    const sniffed = (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) ? "image/png"
                      : (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ? "image/jpeg"
                      : (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) ? "image/gif"
                      : (bytes[0] === 0x42 && bytes[1] === 0x4d) ? "image/bmp"
                      : (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) ? "image/webp"
                      : "";
                    if (sniffed) {
                      mime = sniffed;
                      let binary = "";
                      const len = bytes.byteLength;
                      const chunk = 8192;
                      for (let j = 0; j < len; j += chunk) {
                        binary += String.fromCharCode.apply(null, bytes.subarray(j, Math.min(j + chunk, len)));
                      }
                      dataUrl = `data:${mime};base64,${btoa(binary)}`;
                    }
                  }
                }
              }
            } finally {
              if (fetchTimer) clearTimeout(fetchTimer);
            }
          } catch (_) {}

          // 方法 2: 兜底通过 Image 标签 + Canvas 导出 Base64
          if (!dataUrl) {
            try {
              dataUrl = await new Promise((resolve) => {
                let done = false;
                let imgTimer = null;
                const finish = (val) => {
                  if (done) return;
                  done = true;
                  if (imgTimer) clearTimeout(imgTimer);
                  resolve(val);
                };
                const img = new Image();
                img.crossOrigin = "anonymous";
                img.onload = () => {
                  try {
                    const w = img.naturalWidth || img.width;
                    const h = img.naturalHeight || img.height;
                    if (!w || !h) return finish("");
                    const canvas = document.createElement("canvas");
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext("2d");
                    ctx.drawImage(img, 0, 0);
                    const exported = canvas.toDataURL("image/png");
                    finish(exported && exported.startsWith("data:image/") ? exported : "");
                  } catch (_) {
                    finish("");
                  }
                };
                img.onerror = () => finish("");
                img.src = u;
                imgTimer = setTimeout(() => finish(""), 5000);
              });
              if (dataUrl) mime = "image/png";
            } catch (_) {}
          }

          if (dataUrl) {
            const ext = mime.includes("jpeg") || mime.includes("jpg")
              ? "jpg"
              : mime.includes("gif")
                ? "gif"
                : mime.includes("webp")
                  ? "webp"
                  : mime.includes("bmp")
                    ? "bmp"
                    : "png";
            out.push({
              url: u,
              mime: mime,
              dataUrl: dataUrl,
              filename: `material_${Date.now()}_${idx + 1}.${ext}`,
            });
          }
        }
        return out;
      },
      [imageUrls],
      "MAIN",
      docUrl
    );
    return Array.isArray(items) ? items : [];
  } catch (err) {
    console.warn("downloadImagesViaDocTab failed:", err);
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// 业务调度流程 (支持多文档卡槽联动扫描与发布)
// ─────────────────────────────────────────────────────────────
async function verifyCurrentDocumentTasks(docTab, batchItems, resolveAccountName, verifySession = null) {
  const pending = batchItems.filter((item) => item.taskDocUrl && item.task.targetCell && item.task.targetCell !== "-");
  if (!pending.length) return;
  if (!docTab?.id) throw new Error("无法打开云文档复核任务，未提交发布");

  const firstDocUrl = pending[0].taskDocUrl;
  const isFirstDingTalk = isDingTalkDocUrl(firstDocUrl);
  const docKey = `${firstDocUrl.split("#")[0]}|${pending[0].taskSheetId || ""}`;
  let verifyTabId = resolveLiveTabId(docTab.id);
  let localTempVerifyTabId = null;
  let activeTempTabId = null;

  try {
    const ensureFallbackTempTab = async (targetUrl) => {
      if (verifySession?.tempTabs?.has(docKey)) {
        const existingId = resolveLiveTabId(verifySession.tempTabs.get(docKey));
        const alive = typeof chrome?.tabs?.get === "function"
          ? await chrome.tabs.get(existingId).catch(() => null)
          : { id: existingId };
        if (alive?.id) {
          activeTempTabId = alive.id;
          verifyTabId = alive.id;
          return { tabId: alive.id, reused: true };
        }
        ephemeralDocTabIds.delete(verifySession.tempTabs.get(docKey));
        ephemeralDocTabIds.delete(existingId);
        verifySession.tempTabs.delete(docKey);
      }
      if (typeof chrome?.tabs?.create !== "function") return null;
      const tempTab = await chrome.tabs.create({ url: targetUrl, active: false });
      if (!tempTab?.id) return null;
      ephemeralDocTabIds.add(tempTab.id);
      if (verifySession?.tempTabs) {
        verifySession.tempTabs.set(docKey, tempTab.id);
      } else {
        localTempVerifyTabId = tempTab.id;
      }
      activeTempTabId = tempTab.id;
      verifyTabId = tempTab.id;
      return { tabId: tempTab.id, reused: false };
    };

    const reopenVerifyTab = async (targetDocUrl, reasonErr) => {
      if (typeof findOrCreateTab !== "function" && typeof chrome?.tabs?.create !== "function") {
        throw reasonErr;
      }
      let lastErr = reasonErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        let created = false;
        let reopened = null;
        if (attempt === 0 && typeof findOrCreateTab === "function") {
          reopened = await findOrCreateTab(targetDocUrl.split("?")[0], targetDocUrl, false, () => {
            created = true;
          });
        } else if (typeof chrome?.tabs?.create === "function") {
          created = true;
          reopened = await chrome.tabs.create({ url: targetDocUrl, active: false });
        } else {
          reopened = await findOrCreateTab(targetDocUrl.split("?")[0], targetDocUrl, false, () => {
            created = true;
          });
        }
        if (!reopened?.id) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        verifyTabId = resolveLiveTabId(reopened.id);
        const expectNav = created || Boolean(reopened.discarded || reopened.status === "unloaded");
        let goneDuringLoad = false;
        try {
          const loaded = await waitForTabLoaded(verifyTabId, 15000, expectNav);
          if (loaded?.id) verifyTabId = loaded.id;
        } catch (waitErr) {
          if (isTabGoneError(waitErr)) {
            goneDuringLoad = true;
            lastErr = waitErr;
          }
        }
        if (goneDuringLoad) {
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        await new Promise((r) => setTimeout(r, 600));
        return reopened;
      }
      throw lastErr || reasonErr;
    };

    let needsInitialWait = true;
    let liveTab = docTab;
    let skippedInitialReload = false;
    let usedLiveActiveDirectly = false;
    if (typeof chrome?.tabs?.get === "function") {
      try {
        liveTab = await chrome.tabs.get(verifyTabId);
      } catch (getErr) {
        if (!isTabGoneError(getErr)) throw getErr;
        liveTab = await reopenVerifyTab(firstDocUrl, getErr);
        needsInitialWait = false;
      }
    }
    if (needsInitialWait) {
      try {
        if (!isFirstDingTalk) {
          const freshEntry = verifySession?.freshDocs?.get(docKey);
          const isSessionFresh = Boolean(
            freshEntry &&
            resolveLiveTabId(freshEntry.tabId) === verifyTabId &&
            Date.now() - freshEntry.ts < 90000
          );
          const isLiveTabReady = Boolean(
            liveTab &&
            liveTab.status === "complete" &&
            !liveTab.discarded &&
            !liveTab.pendingUrl &&
            (!liveTab.url || !isProtectedBrowserUrl(liveTab.url))
          );
          if (liveTab?.active && verifySession?.tempTabs?.has(docKey)) {
            const existingTemp = await ensureFallbackTempTab(firstDocUrl);
            if (existingTemp?.tabId) {
              const loadedShared = await waitForTabLoaded(existingTemp.tabId, 20000, !existingTemp.reused);
              if (loadedShared?.id) verifyTabId = loadedShared.id;
            } else {
              if (!isLiveTabReady) {
                const loadedActive = await waitForTabLoaded(verifyTabId, 15000, false);
                if (loadedActive?.id) verifyTabId = loadedActive.id;
              }
              usedLiveActiveDirectly = true;
            }
          } else if (liveTab?.active || isLiveTabReady) {
            if (!isLiveTabReady) {
              const loadedActive = await waitForTabLoaded(verifyTabId, 15000, false);
              if (loadedActive?.id) verifyTabId = loadedActive.id;
            }
            // 不原地强刷用户已打开的腾讯文档标签页；直接读取实时协同内存，失败时再走临时后台页兜底
            usedLiveActiveDirectly = true;
            skippedInitialReload = true;
          } else {
            // 原标签页处于休眠或未就绪状态时，不原地强刷用户文档页；优先启用临时后台页复核，失败再等待原页就绪
            const fallbackTemp = await ensureFallbackTempTab(firstDocUrl);
            if (fallbackTemp?.tabId) {
              const loadedTemp = await waitForTabLoaded(fallbackTemp.tabId, 20000, !fallbackTemp.reused);
              if (loadedTemp?.id) verifyTabId = loadedTemp.id;
              await new Promise((r) => setTimeout(r, 400));
            } else {
              const loadedWait = await waitForTabLoaded(verifyTabId, 15000);
              if (loadedWait?.id) verifyTabId = loadedWait.id;
              await new Promise((r) => setTimeout(r, 400));
            }
          }
        } else {
          const loadedDt = await waitForTabLoaded(verifyTabId, 15000);
          if (loadedDt?.id) verifyTabId = loadedDt.id;
        }
      } catch (prepErr) {
        if (isTabGoneError(prepErr)) {
          await reopenVerifyTab(firstDocUrl, prepErr);
        } else if (
          activeTempTabId &&
          liveTab?.id &&
          liveTab.id !== activeTempTabId &&
          /加载超时|尚未就绪/.test(String(prepErr?.message || prepErr || ""))
        ) {
          verifyTabId = resolveLiveTabId(liveTab.id);
          await new Promise((r) => setTimeout(r, 300));
        } else {
          throw prepErr;
        }
      }
    }

    for (const item of pending) {
      const match = /^([A-Z]+)([1-9]\d*)$/i.exec(String(item.task.targetCell));
      if (!match || Number(match[2]) !== Number(item.task.row)) throw new Error("文档任务坐标无效，未提交发布");
      const options = { targetSheetId: item.taskSheetId, linkColLetter: match[1].toUpperCase(), filterAccount: "", forceLinkCol: true, maxRows: Number.MAX_SAFE_INTEGER };
      let result;
      if (isDingTalkDocUrl(item.taskDocUrl)) {
        try {
          result = await scanDingTalkDocTab(verifyTabId, options);
        } catch (dtErr) {
          if (!isTabGoneError(dtErr)) throw dtErr;
          await reopenVerifyTab(item.taskDocUrl, dtErr);
          result = await scanDingTalkDocTab(verifyTabId, options);
        }
      } else {
        let transientExtractRetries = 0;
        let fallbackEscalated = false;
        const escalateDocTabFallback = async (targetUrl) => {
          if (usedLiveActiveDirectly && !fallbackEscalated) {
            fallbackEscalated = true;
            const tempInfo = await ensureFallbackTempTab(targetUrl);
            if (tempInfo?.tabId) {
              await waitForTabLoaded(tempInfo.tabId, 20000, !tempInfo.reused).catch(() => {});
              await new Promise((r) => setTimeout(r, 400));
              return true;
            }
          }
          if (skippedInitialReload && !fallbackEscalated && typeof chrome?.tabs?.reload === "function") {
            fallbackEscalated = true;
            await chrome.tabs.reload(verifyTabId, { bypassCache: true }).catch(() => {});
            const loaded = await waitForTabLoaded(verifyTabId, 20000, true).catch(() => null);
            if (loaded?.id) verifyTabId = loaded.id;
            verifySession?.freshDocs?.set(docKey, { tabId: verifyTabId, ts: Date.now() });
            await new Promise((r) => setTimeout(r, 400));
            return true;
          }
          return false;
        };
        for (let attempt = 0; attempt < 15; attempt++) {
          try {
            result = await executeInTabDirect(verifyTabId, directExtractDocTasks,
              [item.taskSheetId, options.linkColLetter, "", true, true], "MAIN", item.taskDocUrl, true, null, 25000);
          } catch (extractErr) {
            if (isTabGoneError(extractErr)) {
              if (activeTempTabId && verifyTabId === activeTempTabId) {
                if (verifySession?.tempTabs?.get(docKey) === activeTempTabId) verifySession.tempTabs.delete(docKey);
                ephemeralDocTabIds.delete(activeTempTabId);
              }
              await reopenVerifyTab(item.taskDocUrl, extractErr);
              continue;
            }
            if (isTransientDocInjectError(extractErr) && transientExtractRetries < 3) {
              transientExtractRetries += 1;
              const isTimeoutErr = /页面脚本执行超时/.test(String(extractErr?.message || extractErr || ""));
              if (isTimeoutErr && activeTempTabId && verifyTabId === activeTempTabId) {
                const deadTempId = resolveLiveTabId(activeTempTabId);
                if (verifySession?.tempTabs?.get(docKey) === activeTempTabId) verifySession.tempTabs.delete(docKey);
                ephemeralDocTabIds.delete(activeTempTabId);
                ephemeralDocTabIds.delete(deadTempId);
                if (typeof chrome?.tabs?.remove === "function") {
                  await chrome.tabs.remove(deadTempId).catch(() => {});
                }
                activeTempTabId = null;
                fallbackEscalated = false;
              }
              if (await escalateDocTabFallback(item.taskDocUrl)) {
                continue;
              }
              if (isTimeoutErr) {
                const freshTemp = await ensureFallbackTempTab(item.taskDocUrl);
                if (freshTemp?.tabId) {
                  await waitForTabLoaded(freshTemp.tabId, 20000, !freshTemp.reused).catch(() => {});
                  await new Promise((r) => setTimeout(r, 400));
                  continue;
                }
              }
              if (activeTempTabId && verifyTabId === activeTempTabId && liveTab?.id && liveTab.id !== activeTempTabId) {
                verifyTabId = resolveLiveTabId(liveTab.id);
                await new Promise((r) => setTimeout(r, 300));
              } else if (transientExtractRetries >= 2) {
                await reopenVerifyTab(item.taskDocUrl, extractErr);
              } else {
                await waitForTabLoaded(verifyTabId, 15000, false).catch(() => {});
                await new Promise((r) => setTimeout(r, 600));
              }
              continue;
            }
            throw extractErr;
          }
          const errText = String(result?.error || "");
          if (result?.ok || (!errText.includes("运行时尚未就绪") && !errText.includes("无法验证指定子表"))) {
            break;
          }
          if (attempt === 1 && (usedLiveActiveDirectly || skippedInitialReload) && !fallbackEscalated) {
            if (await escalateDocTabFallback(item.taskDocUrl)) {
              continue;
            }
          }
          if (attempt < 14) {
            await new Promise((r) => setTimeout(r, 600));
          }
        }
      }
      if (!result?.ok || !Array.isArray(result.tasks)) throw new Error("无法读取云文档当前内容，未提交发布");
      if (!isDingTalkDocUrl(item.taskDocUrl) && verifyTabId) {
        await applyResolvedDriveUrlsToTasks(verifyTabId, item.taskDocUrl, result.tasks);
      }
      const current = result.tasks.find((row) => Number(row.row) === Number(item.task.row) &&
        String(row.targetCell).toUpperCase() === String(item.task.targetCell).toUpperCase() &&
        (!item.taskSheetId || String(row.targetSheetId || "") === String(item.taskSheetId || "")));
      const normImgKey = (url) => {
        const s = String(url || "");
        const m = s.match(/^https?:\/\/drive\.docs\.qq\.com\/([a-f0-9]{16,})(?:$|\?)/i);
        if (m) return `drive-obj:${m[1].toLowerCase()}`;
        try {
          const u = new URL(s);
          if (/(?:docs\.qq\.com|myqcloud\.com|dingtalk\.com|alicdn\.com|aliyuncs\.com)$/i.test(u.hostname)) {
            const normHost = /^docimg\d*\.docs\.qq\.com$/i.test(u.hostname) ? "docimg.docs.qq.com" : u.hostname.toLowerCase();
            return `${u.protocol}//${normHost}${u.pathname}`;
          }
        } catch (_) {}
        return s;
      };
      const localOverrides = (item.task.localOverrides && typeof item.task.localOverrides === "object")
        ? item.task.localOverrides
        : null;
      const currentImages = Array.isArray(current?.imgUrls) ? current.imgUrls.slice(0, 9) : [];
      const taskImages = (localOverrides?.imgUrls && Array.isArray(item.task.originalImgUrls))
        ? item.task.originalImgUrls.slice(0, 9)
        : (Array.isArray(item.task.imgUrls) ? item.task.imgUrls.slice(0, 9) : []);
      const normDocContent = (val) => String(val || "").replace(/\r\n/g, "\n").trim();
      const expectedRawContent = localOverrides?.content
        ? (item.task.writeSnapshot?.content ?? item.task.originalContent ?? item.task.content)
        : ((item.task.poll && item.task.writeSnapshot?.content)
          ? item.task.writeSnapshot.content
          : item.task.content);
      const curContentNorm = normDocContent(current?.content);
      const expContentNorm = normDocContent(expectedRawContent);
      const pollBodyMatch = Boolean(
        current &&
        item.task.poll &&
        Array.isArray(item.task.poll.options) &&
        item.task.poll.options.length >= 2 &&
        !item.task.writeSnapshot?.content &&
        !localOverrides?.content &&
        curContentNorm.startsWith(expContentNorm)
      );
      const contentChanged = Boolean(current) && curContentNorm !== expContentNorm && !pollBodyMatch;
      const currentAcctResolved = current ? resolveAccountName(current.account) : "";
      const expectedAcctResolved = localOverrides?.account
        ? resolveAccountName(item.task.writeSnapshot?.account ?? item.task.originalAccount ?? item.task.account)
        : item.resolvedAccount;
      const accountChanged = Boolean(current) && currentAcctResolved !== expectedAcctResolved;
      const imagesChanged = Boolean(current) && (
        currentImages.length !== taskImages.length ||
        currentImages.some((url, index) => normImgKey(url) !== normImgKey(taskImages[index]))
      );
      if (!current || contentChanged || accountChanged || imagesChanged) {
        let contentDiffDetail = "正文已变化";
        if (contentChanged) {
          let diffAt = 0;
          const minLen = Math.min(curContentNorm.length, expContentNorm.length);
          while (diffAt < minLen && curContentNorm[diffAt] === expContentNorm[diffAt]) diffAt++;
          const start = Math.max(0, diffAt - 8);
          const curSlice = curContentNorm.slice(start, start + 24).replace(/\n/g, "↵");
          const expSlice = expContentNorm.slice(start, start + 24).replace(/\n/g, "↵");
          contentDiffDetail = `正文已变化：文档${curContentNorm.length}字[…${curSlice}…] vs 任务${expContentNorm.length}字[…${expSlice}…]`;
        }
        const reason = !current
          ? "该行链接列可能已有内容、被删除或子表不匹配"
          : contentChanged
            ? contentDiffDetail
            : accountChanged
              ? `账号已变化：文档为「${currentAcctResolved || "空"}」，任务为「${expectedAcctResolved || "空"}」`
              : "配图数量或链接已变化";
        throw new Error(`文档第 ${item.task.row} 行的正文、账号或链接状态已变化（${reason}），请重新扫描；未提交发布`);
      }
      if (!isDingTalkDocUrl(item.taskDocUrl) && (!current.writeSnapshot || !String(current.writeSnapshot.account || "").trim() ||
          !Number.isInteger(current.writeSnapshot.accountCol) || current.writeSnapshot.accountCol < 0)) {
        throw new Error("无法获取文档写回快照，未提交发布");
      }
      if (current.writeSnapshot) item.task.writeSnapshot = current.writeSnapshot;
    }
    if (!isFirstDingTalk && verifySession?.freshDocs && verifyTabId && !ephemeralDocTabIds.has(verifyTabId)) {
      verifySession.freshDocs.set(docKey, { tabId: verifyTabId, ts: Date.now() });
    }
    if (verifyTabId && verifyTabId !== localTempVerifyTabId && !ephemeralDocTabIds.has(verifyTabId)) {
      return { tabId: verifyTabId };
    }
  } finally {
    if (localTempVerifyTabId) {
      const removeId = resolveLiveTabId(localTempVerifyTabId);
      ephemeralDocTabIds.delete(localTempVerifyTabId);
      ephemeralDocTabIds.delete(removeId);
      if (typeof chrome.tabs?.remove === "function") {
        await chrome.tabs.remove(removeId).catch(() => {});
      }
    }
  }
}

function cleanCloudDocTitle(rawTitle) {
  const cleaned = String(rawTitle || "")
    .replace(/\s*[-–—|]\s*(?:腾讯在线文档|腾讯文档|钉钉文档|钉钉).*$/i, "")
    .trim();
  if (!cleaned || /^(?:腾讯在线文档|腾讯文档|钉钉文档|加载中\.{0,3}|无标题)$/i.test(cleaned)) {
    return "";
  }
  return cleaned;
}

async function scanDocTasks(config, docTitlesOut = null, docLinkColsOut = null) {
  // 支持多文档数组 (config.docs) 或单文档 (config.docUrl)
  const docList = Array.isArray(config.docs) && config.docs.length > 0
    ? config.docs.filter((d) => d && d.url && d.url.trim().startsWith("http"))
    : (config.docUrl && config.docUrl.trim().startsWith("http")
        ? [{ id: "doc_1", name: "文档 1", url: config.docUrl.trim(), linkCol: config.linkCol || "H" }]
        : []);

  if (docList.length === 0) {
    throw new Error("请先提供至少一个有效的云文档链接");
  }

  appendLog(`正在准备扫描 ${docList.length} 个文档卡槽...`, "info");
  const allTasks = [];
  const scanErrors = [];

  for (let idx = 0; idx < docList.length; idx++) {
    const docItem = docList[idx];
    const dUrl = docItem.url.trim();
    const dName = docItem.name || `文档 ${idx + 1}`;
    const dLinkCol = (docItem.linkCol || config.linkCol || "H").toUpperCase();
    const targetSheetId = parseTabSheetId(dUrl);

    appendLog(`[${idx + 1}/${docList.length}] 正在连接并扫描 ${dName}...`, "info");

    let tempTabId = null;
    try {
      const isDingTalk = isDingTalkDocUrl(dUrl);
      let wasCreated = false;
      let docTab = await findOrCreateTab(dUrl.split("?")[0], dUrl, false, () => {
        wasCreated = true;
      });
      try {
        const expectNav = wasCreated || Boolean(docTab?.discarded || docTab?.status === "unloaded");
        await waitForTabLoaded(docTab.id, 15000, expectNav);
      } catch (loadError) {
        if (!/加载超时|已关闭或不存在/.test(String(loadError?.message || loadError))) throw loadError;
        appendLog(`${dName} 的文档标签页未能就绪，正在新开页面重试`, "warn");
        if (tempTabId) {
          const rmId = resolveLiveTabId(tempTabId);
          ephemeralDocTabIds.delete(tempTabId);
          ephemeralDocTabIds.delete(rmId);
          await chrome.tabs.remove(rmId).catch(() => {});
          tempTabId = null;
        } else if (wasCreated && docTab?.id) {
          await chrome.tabs.remove(resolveLiveTabId(docTab.id)).catch(() => {});
        }
        docTab = await chrome.tabs.create({ url: dUrl, active: false });
        if (docTab?.id && !wasCreated) {
          ephemeralDocTabIds.add(docTab.id);
          tempTabId = docTab.id;
        }
        await waitForTabLoaded(docTab.id, 15000, true);
      }
      await new Promise((r) => setTimeout(r, !wasCreated && !tempTabId ? 150 : 600));

      let res;
      if (isDingTalk) {
        const dtOpts = {
          targetSheetId,
          linkColLetter: dLinkCol,
          forceLinkCol: Boolean(docItem.manualLinkCol),
          filterAccount: config.filterAccount || "",
          filterTeam: config.filterTeam || "",
        };
        try {
          res = await scanDingTalkDocTab(docTab.id, dtOpts);
        } catch (firstDtErr) {
          if (wasCreated || !docTab?.id) throw firstDtErr;
          res = { ok: false, error: firstDtErr?.message || String(firstDtErr) };
        }
        if (!res?.ok && !wasCreated && docTab?.id) {
          appendLog(`${dName} 钉钉接口直拉未命中最新数据，正在刷新标签页重试...`, "info");
          await chrome.tabs.reload(docTab.id, { bypassCache: true }).catch(() => {});
          await waitForTabLoaded(docTab.id, 15000, true);
          await new Promise((r) => setTimeout(r, 600));
          res = await scanDingTalkDocTab(docTab.id, dtOpts);
        }
      } else {
        let scanReopens = 0;
        let transientScanRetries = 0;
        for (let attempt = 0; attempt < 15; attempt++) {
          try {
            res = await executeInTabDirect(
              docTab.id,
              directExtractDocTasks,
              [targetSheetId, dLinkCol, config.filterAccount || "", false, Boolean(docItem.manualLinkCol), config.filterTeam || ""],
              "MAIN",
              dUrl,
              true,
              null,
              25000
            );
          } catch (extractErr) {
            if (!isTabGoneError(extractErr)) {
              if (isTransientDocInjectError(extractErr) && transientScanRetries < 2) {
                transientScanRetries += 1;
                const isTimeoutErr = /页面脚本执行超时/.test(String(extractErr?.message || extractErr || ""));
                if (isTimeoutErr && typeof chrome?.tabs?.create === "function") {
                  if (tempTabId) {
                    const oldRmId = resolveLiveTabId(tempTabId);
                    ephemeralDocTabIds.delete(tempTabId);
                    ephemeralDocTabIds.delete(oldRmId);
                    await chrome.tabs.remove(oldRmId).catch(() => {});
                    tempTabId = null;
                  }
                  const freshTab = await chrome.tabs.create({ url: dUrl, active: false }).catch(() => null);
                  if (freshTab?.id) {
                    docTab = freshTab;
                    ephemeralDocTabIds.add(freshTab.id);
                    tempTabId = freshTab.id;
                    await waitForTabLoaded(docTab.id, 20000, true).catch(() => {});
                    await new Promise((r) => setTimeout(r, 600));
                    continue;
                  }
                }
                await waitForTabLoaded(docTab.id, 15000, false).catch(() => {});
                await new Promise((r) => setTimeout(r, 600));
                continue;
              }
              throw extractErr;
            }
            if (scanReopens >= 2) {
              throw extractErr;
            }
            scanReopens += 1;
            let reopenedCreated = false;
            if (scanReopens === 1 && !tempTabId) {
              docTab = await findOrCreateTab(dUrl.split("?")[0], dUrl, false, () => {
                reopenedCreated = true;
              });
            } else {
              if (tempTabId) {
                const oldRmId = resolveLiveTabId(tempTabId);
                ephemeralDocTabIds.delete(tempTabId);
                ephemeralDocTabIds.delete(oldRmId);
                await chrome.tabs.remove(oldRmId).catch(() => {});
                tempTabId = null;
              }
              docTab = await chrome.tabs.create({ url: dUrl, active: false });
              reopenedCreated = true;
              if (docTab?.id && !wasCreated) {
                ephemeralDocTabIds.add(docTab.id);
                tempTabId = docTab.id;
              }
            }
            if (docTab?.id) {
              const expectNav = reopenedCreated || Boolean(docTab.discarded || docTab.status === "unloaded");
              await waitForTabLoaded(docTab.id, 15000, expectNav).catch(() => {});
            }
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          const errText = String(res?.error || "");
          if (res?.ok || (!errText.includes("运行时尚未就绪") && !errText.includes("无法验证指定子表"))) {
            break;
          }
          if (attempt < 14) {
            await new Promise((r) => setTimeout(r, 600));
          }
        }
      }

      if (res && res.ok && Array.isArray(res.tasks)) {
        if (!isDingTalk && docTab?.id) {
          await applyResolvedDriveUrlsToTasks(docTab.id, dUrl, res.tasks);
        }
        const liveTab = await chrome.tabs.get(docTab.id).catch(() => docTab);
        const resolvedDocTitle = cleanCloudDocTitle(res.docTitle || liveTab?.title || "");
        if (resolvedDocTitle && docTitlesOut && docItem.id) {
          docTitlesOut[docItem.id] = resolvedDocTitle;
        }
        const effectiveDocName = (!docItem.manualName && resolvedDocTitle) ? resolvedDocTitle : dName;
        const skippedDeprecated = [];
        const activeResTasks = res.tasks.filter((t) => {
          const acct = String(t?.account || "").trim();
          if (acct === "新浪运动") {
            skippedDeprecated.push(t.row || acct);
            return false;
          }
          return true;
        });
        if (skippedDeprecated.length) {
          appendLog(`ℹ ${effectiveDocName} 已默认跳过已下线账号 [新浪运动] (${skippedDeprecated.length} 条)`, "info");
        }
        const taggedTasks = activeResTasks.map((t) =>
          Object.assign({}, t, {
            docId: docItem.id || `doc_${idx + 1}`,
            docName: effectiveDocName,
            docTitle: resolvedDocTitle || "",
            docUrl: dUrl,
            docIndex: idx + 1,
            targetSheetId: t.targetSheetId || targetSheetId,
          })
        );
        allTasks.push(...taggedTasks);
        if (docLinkColsOut && res.linkColLetterUsed) {
          const slotKey = docItem.id || `doc_${idx + 1}`;
          docLinkColsOut[slotKey] = {
            docName: effectiveDocName,
            col: res.linkColLetterUsed,
            source: res.linkColSource || "",
            warning: res.linkColWarning || "",
          };
        }
        const colNote = res.linkColLetterUsed
          ? ` [回写列: ${res.linkColLetterUsed}${res.linkColSource ? `（${res.linkColSource}）` : ""}]`
          : "";
        const summaryNote = res.scanSummary ? `（${res.scanSummary}）` : "";
        appendLog(`✓ ${effectiveDocName} 扫描完成${colNote}：发现 ${taggedTasks.length} 条待发任务${summaryNote}`, taggedTasks.length ? "success" : "info");
        if (res.linkColWarning) {
          appendLog(`⚠ ${effectiveDocName}：${res.linkColWarning}`, "warn");
        }
        if (res.imageDiag) {
          appendLog(`🔍 ${effectiveDocName} 识图诊断: ${res.imageDiag}`, "info");
        }
      } else {
        scanErrors.push(`${dName}: ${res?.error || "解析未成功"}`);
        appendLog(`⚠ ${dName} 扫描结果: ${res?.error || "未发现待发任务"}`, "warn");
      }
    } catch (err) {
      scanErrors.push(`${dName}: ${err.message}`);
      appendLog(`✗ ${dName} 连接或解析失败: ${err.message}`, "error");
    } finally {
      if (tempTabId) {
        const rmId = resolveLiveTabId(tempTabId);
        ephemeralDocTabIds.delete(tempTabId);
        ephemeralDocTabIds.delete(rmId);
        if (typeof chrome.tabs?.remove === "function") {
          await chrome.tabs.remove(rmId).catch(() => {});
        }
      }
    }
  }
  if (scanErrors.length === docList.length) throw new Error(`所有文档扫描失败：${scanErrors.join("；")}`);

  appendLog(`全部文档扫描完成！累计汇总 ${allTasks.length} 条待发布任务`, allTasks.length ? "success" : "warn");
  return allTasks;
}

async function clearQuickPostDraftContentIfMatches(expectedContent, expectedRepostUrl = "") {
  try {
    const stored = await chrome.storage.local.get(["quickPostDraft"]).catch(() => ({}));
    const draft = stored?.quickPostDraft;
    if (!draft || typeof draft !== "object") return false;
    const expText = String(expectedContent || "").trim();
    const expRepost = String(expectedRepostUrl || "").trim();
    if (String(draft.content || "").trim() !== expText) return false;
    if (String(draft.repostUrl || "").trim() !== expRepost) return false;
    const accounts = Array.isArray(draft.accounts) ? draft.accounts : [];
    const nextDraft = accounts.length > 0
      ? {
          accounts,
          content: "",
          repostUrl: "",
          commentOriginal: false,
          imgUrls: [],
          updatedAt: Date.now(),
        }
      : null;
    await chrome.storage.local.set({ quickPostDraft: nextDraft }).catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

async function startPipeline(config, reservation = null) {
  if (state.isRunning || (pipelineReservation && pipelineReservation !== reservation)) {
    throw new Error("已有流水线正在执行中，请勿重复启动");
  }
  const ownReservation = reservation ? null : {};
  if (ownReservation) {
    pipelineReservation = ownReservation;
  }
  let job = null;
  let runnerWin = null;
  let weiboTab = null;
  let heldAwakeTabId = null;
  const createdSilentWeiboTabIds = new Set();
  const verifySession = { freshDocs: new Map(), tempTabs: new Map() };
  let contentLockKey = "";
  let contentLockKeys = [];
  let contentLockOwned = false;
  let contentSubmitted = false;
  let keepAliveTimer = null;

  try {
    await stateReady;
    const activeResv = reservation || ownReservation;
    if (state.isRunning || (pipelineReservation && pipelineReservation !== activeResv)) {
      throw new Error("已有流水线正在执行中，请勿重复启动");
    }
    if (activeResv?.aborted) {
      throw new Error("流水线已手动取消");
    }
    if (config.selectedTasks && !Array.isArray(config.selectedTasks)) throw new Error("待发任务格式无效");

    job = { aborted: false, id: `job_${Date.now()}_${Math.random().toString(36).slice(2)}`, tabId: null };
    activeJob = job;
    state.isRunning = true;
    if (!Array.isArray(state.logs)) state.logs = [];

    const dryRun = config.dryRun !== false;
    const isSilent = config.silentMode !== false; // 默认开启静默无感发博引擎
    appendLog(`🚀 开始执行流水线 [模式: ${dryRun ? "安全演练" : "真实发布"} | ${isSilent ? "静默免打扰" : "前台可见"}]`, "info");
    updateProgress("准备文档环境...", 10);

    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch((error) => console.warn("流水线保活失败:", error));
    }, 20000);

    async function syncAwakeTab(tabId, forceRefresh = false) {
      if (!tabId) return;
      tabId = resolveLiveTabId(tabId);
      if (chrome?.tabs?.update) {
        await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
      }
      if (heldAwakeTabId && heldAwakeTabId !== tabId) {
        activeAwakeDebuggerTabIds.delete(heldAwakeTabId);
        await releaseBackgroundTab(heldAwakeTabId).catch(() => {});
        heldAwakeTabId = null;
      }
      if (heldAwakeTabId === tabId && activeAwakeDebuggerTabIds.has(tabId)) {
        if (!forceRefresh) return;
        let detached = false;
        try {
          if (chrome.debugger?.sendCommand) {
            await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
            await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" });
          }
        } catch (cmdErr) {
          if (/not attached|No target|detached/i.test(String(cmdErr?.message || cmdErr))) {
            detached = true;
          }
        }
        if (!detached) return;
        activeAwakeDebuggerTabIds.delete(tabId);
      }
      heldAwakeTabId = null;
      if (await holdBackgroundTabAwake(tabId)) {
        activeAwakeDebuggerTabIds.add(tabId);
        heldAwakeTabId = tabId;
      }
    }

    let tasks = config.selectedTasks || [];
    if (!tasks || tasks.length === 0) {
      tasks = await scanDocTasks(config);
    }

    if (tasks.length === 0) {
      updateProgress("无待发内容", 100);
      appendLog("没有需要发布的任务", "warn");
      return { total: 0, published: 0 };
    }

    // 准备执行环境 (投票任务严格禁止静默！100% 对齐原系统拉起前台可见微博主站首页 weibo.com)
    const platformUrl = "https://ai-publish-platform.weibo.com/#/post";
    const weiboHomeUrl = "https://weibo.com/";
    const hasAnyPoll = tasks.some((t) => t && t.poll && Array.isArray(t.poll.options) && t.poll.options.length >= 2);
    const firstIsPoll = !!(tasks[0] && tasks[0].poll && Array.isArray(tasks[0].poll.options) && tasks[0].poll.options.length >= 2);

    // 只要包含投票任务，强制禁用静默离屏窗口，拉起可见前台微博首页供肉眼直观确认！
    const effectiveSilent = hasAnyPoll ? false : isSilent;
    if (hasAnyPoll && isSilent) {
      appendLog("检测到投票任务：已自动退出静默模式，切换为【前台可见拉起微博首页】操作（对齐原系统规范）", "info");
    }

    updateProgress(effectiveSilent ? "连接后台发稿标签页..." : (firstIsPoll ? "拉起微博首页 (可见自动化)..." : "连接微博发稿中台..."), 30);

    async function openWeiboExecutionTarget(targetUrl) {
      if (effectiveSilent) {
        weiboTab = await getOrCreateManagedSilentWeiboTab(targetUrl);
        if (weiboTab?.id) {
          job.tabId = weiboTab.id;
        }
        return weiboTab;
      }
      weiboTab = await getOrCreateManagedVisibleWeiboTab(targetUrl);
      if (weiboTab?.id) job.tabId = weiboTab.id;
      return weiboTab;
    }

    let initialWeiboOpened = false;
    async function ensureInitialWeiboOpened(targetUrl) {
      if (initialWeiboOpened && weiboTab?.id) return false;
      initialWeiboOpened = true;
      // 静默模式复用插件专属后台托管标签页（不反复弹新标签也不闪窗，绝不碰用户手动打开的发稿台）；前台模式复用专属托管前台标签页
      await openWeiboExecutionTarget(targetUrl);
      if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
      if (effectiveSilent) {
        appendLog("已连接插件专属后台发博标签页（静默复用，不干扰现有发稿台）", "info");
      }

      if (weiboTab) {
      if (effectiveSilent && weiboTab?.id && chrome?.tabs?.update) {
        await chrome.tabs.update(weiboTab.id, { autoDiscardable: false }).catch(() => {});
      }
      try {
        await waitForTabLoaded(weiboTab.id, 15000, true);
      } catch (loadError) {
        if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
        if (!/加载超时/.test(String(loadError?.message || loadError)) && !isTabGoneError(loadError)) throw loadError;
        appendLog("发博页首次加载失败，正在关闭残留页并重开一次", "warn");
        if (runnerWin?.id) {
          await chrome.windows.remove(runnerWin.id).catch(() => {});
          runnerWin = null;
        } else if (weiboTab?.id) {
          const isManaged = createdSilentWeiboTabIds.has(weiboTab.id) ||
            weiboTab.id === managedSilentWeiboTabId ||
            weiboTab.id === managedVisibleWeiboTabId;
          if (isManaged) {
            createdSilentWeiboTabIds.delete(weiboTab.id);
            clearManagedWeiboTabRef(weiboTab.id);
            await chrome.tabs.remove(weiboTab.id).catch(() => {});
          }
        }
        await openWeiboExecutionTarget(targetUrl);
        if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
        if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id);
        try {
          await waitForTabLoaded(weiboTab.id, 15000, true);
        } catch (retryLoadError) {
          if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
          if (!isTabGoneError(retryLoadError)) throw retryLoadError;
          clearManagedWeiboTabRef(weiboTab?.id);
          await openWeiboExecutionTarget(targetUrl);
          if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id);
          await waitForTabLoaded(weiboTab.id, 15000, true);
        }
      }
      if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
      if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id, true);
      await new Promise((r) => setTimeout(r, 1500));
      if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
      }

      // 检查是否被重定向到了统一登录页
      const currentWeiboTab = weiboTab ? await chrome.tabs.get(weiboTab.id).catch(() => null) : null;
      if (currentWeiboTab && currentWeiboTab.url) {
        const wUrl = currentWeiboTab.url.toLowerCase();
        if (wUrl.includes("cas.erp.sina.com.cn") || wUrl.includes("passport.weibo.com") || wUrl.includes("login.sina.com.cn") || wUrl.includes("login.php")) {
          if (runnerWin && runnerWin.id) {
            await chrome.windows.update(runnerWin.id, {
              focused: true,
              left: 150,
              top: 100,
              width: 1050,
              height: 750,
            }).catch(() => {});
            runnerWin = null;
          } else {
            if (weiboTab?.id) {
              createdSilentWeiboTabIds.delete(weiboTab.id);
              if (weiboTab.id === managedSilentWeiboTabId) {
                managedSilentWeiboTabId = null;
                chrome.storage.local.remove?.(["__managedSilentWeiboTabId__"])?.catch?.(() => {});
              }
            }
            await chrome.tabs.update(weiboTab.id, { active: true }).catch(() => {});
          }
          throw new Error(
            `微博账号当前未登录（已跳转至登录页），已为您弹出登录窗口，请先扫码/登录后再点发布！`
          );
        }
      }
      return true;
    }

    let successCount = 0;
    let publishedCount = 0;
    let rehearsedCount = 0;
    let preparedCount = 0;
    let writtenBackCount = 0;
    let queuedWriteBacks = 0;
    let quickPostEarlyCleared = false;
    const useAsyncWriteBack = config.asyncWriteBack === true;
    const deferredBatchFailures = [];
    const deferredPreflightFailures = [];
    const total = tasks.length;

    async function ensureWeiboTab(targetUrl, forceNew = false) {
      if (!forceNew) {
        try {
          const liveId = weiboTab?.id ? resolveLiveTabId(weiboTab.id) : null;
          const existing = liveId ? await chrome.tabs.get(liveId) : null;
          if (existing && !existing.discarded && existing.status !== "unloaded") {
            if (existing.id && weiboTab && weiboTab.id !== existing.id) {
              weiboTab = { ...weiboTab, id: existing.id, url: existing.url };
            }
            return existing;
          }
          if (existing) {
            const targetId = existing.id || liveId;
            await chrome.tabs.reload(targetId).catch((err) => {
              if (isMissingTabError(err)) throw err;
            });
            const loaded = await waitForTabLoaded(targetId, 15000, true);
            if (loaded?.id && weiboTab) {
              weiboTab = { ...weiboTab, id: loaded.id, url: loaded.url || weiboTab.url };
            }
            if (effectiveSilent && (loaded?.id || targetId)) {
              await syncAwakeTab(loaded?.id || targetId, true);
            }
            return loaded;
          }
        } catch (error) {
          if (!isTabGoneError(error)) throw error;
        }
      }
      appendLog("发博标签页已关闭，正在重新打开后继续。本次尚未提交发布", "warn");
      if (runnerWin?.id) {
        await chrome.windows.remove(runnerWin.id).catch(() => {});
        runnerWin = null;
      }
      if (weiboTab?.id) {
        createdSilentWeiboTabIds.delete(weiboTab.id);
        clearManagedWeiboTabRef(weiboTab.id);
      }
      await openWeiboExecutionTarget(targetUrl);
      if (effectiveSilent && weiboTab?.id) {
        await syncAwakeTab(weiboTab.id);
      }
      try {
        return await waitForTabLoaded(weiboTab.id, 15000, true);
      } catch (waitErr) {
        if (!isTabGoneError(waitErr)) throw waitErr;
        clearManagedWeiboTabRef(weiboTab?.id);
        await openWeiboExecutionTarget(targetUrl);
        if (effectiveSilent && weiboTab?.id) {
          await syncAwakeTab(weiboTab.id);
        }
        return await waitForTabLoaded(weiboTab.id, 15000, true);
      }
    }

    const DEFAULT_ACCOUNT_ALIASES = {
      "BOOM": "BOOM视频",
      "对焦": "对焦Focus",
      "军事": "新浪军事",
      "健康派": "新浪健康派",
      "手机": "新浪手机",
      "出行": "新浪出行",
      "文旅": "新浪文旅",
      "AI": "新浪AI",
      "新浪 AI": "新浪AI",
      "锐视频": "锐视频RAYVIDEO",
      "时刻": "时刻TIMEVIDEO",
      "时刻视频": "时刻TIMEVIDEO",
      "头条": "手机头条",
      "资讯": "微资讯",
    };
    const { accountAliases: storedAccountAliases, disabledAccounts = [], allowDuplicateBypass: storedAllowBypass = false } = await chrome.storage.local.get(["accountAliases", "disabledAccounts", "allowDuplicateBypass"]);
    const accountAliases = (storedAccountAliases && typeof storedAccountAliases === "object" && !Array.isArray(storedAccountAliases))
      ? storedAccountAliases
      : DEFAULT_ACCOUNT_ALIASES;
    const allowDuplicateBypass = Boolean(config.allowDuplicateBypass ?? storedAllowBypass);
    if (allowDuplicateBypass) {
      appendLog("⚠️ 已开启【临时放行同文案重发】：本次将跳过 15 分钟防重锁与 12 小时同文案拦截", "warn");
    }
    const { publishLedger: initialLedger = [], __unwrittenReceipts__: initialUnwritten = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);

    const stripAcctSuffix = (val) => String(val || "").replace(/[（(].*?[）)]/g, "").replace(/-(?:投票|直发|转评|转发)$/u, "").trim();
    const compactAcct = (val) => String(val || "").replace(/\s+/g, "").toLowerCase();
    const disabledAccountSet = new Set(
      (Array.isArray(disabledAccounts) ? disabledAccounts : [])
        .map((n) => compactAcct(n))
        .filter(Boolean)
    );
    const isAccountDisabled = (acct) => {
      const c = compactAcct(acct);
      const stripped = compactAcct(stripAcctSuffix(acct));
      return Boolean((c && disabledAccountSet.has(c)) || (stripped && disabledAccountSet.has(stripped)));
    };
    const lookupAccountAlias = (candidate) => {
      if (!candidate || !accountAliases || typeof accountAliases !== "object") return "";
      if (accountAliases[candidate]) return accountAliases[candidate];
      const candCompact = compactAcct(candidate);
      for (const [k, v] of Object.entries(accountAliases)) {
        if (compactAcct(k) === candCompact) return v;
      }
      return "";
    };
    const resolveSingleAccountName = (rawAccount) => {
      const rawAcct = String(rawAccount || "").trim();
      let resolved = rawAcct;
      const cleanedAcct = stripAcctSuffix(rawAcct);
      const aliasHit = lookupAccountAlias(rawAcct) || (cleanedAcct ? lookupAccountAlias(cleanedAcct) : "");
      if (aliasHit) {
        resolved = aliasHit;
      } else if (cleanedAcct && cleanedAcct !== rawAcct) {
        resolved = cleanedAcct;
      }
      return resolved;
    };
    const pickPrimarySlashAccount = (segment) => {
      const slashParts = String(segment || "").split(/[/／]+/).map((s) => s.trim()).filter(Boolean);
      return slashParts[0] || "";
    };
    const resolveAccountList = (rawAccount) => {
      const rawAcct = String(rawAccount || "").trim();
      if (!rawAcct) return [];
      const directAlias = lookupAccountAlias(rawAcct) || lookupAccountAlias(stripAcctSuffix(rawAcct));
      if (directAlias) return [directAlias];
      const parts = rawAcct.split(/[、，,\r\n+]+/).map((p) => pickPrimarySlashAccount(p)).filter(Boolean);
      if (parts.length <= 1) return [resolveSingleAccountName(parts[0] || rawAcct)];
      const resolved = [];
      for (const part of parts) {
        const r = resolveSingleAccountName(part);
        if (r && !resolved.includes(r)) resolved.push(r);
      }
      return resolved.length > 0 ? resolved : [resolveSingleAccountName(parts[0] || rawAcct)];
    };
    const resolveAccountName = (rawAccount) => {
      const list = resolveAccountList(rawAccount);
      return list.length > 1 ? list.join("/") : (list[0] || "");
    };

    const sameImgUrls = (a, b) => {
      const arrA = Array.isArray(a) ? a.slice(0, 9) : [];
      const arrB = Array.isArray(b) ? b.slice(0, 9) : [];
      if (arrA.length !== arrB.length) return false;
      return arrA.every((u, idx) => u === arrB[idx]);
    };

    for (let i = 0; i < total; i++) {
      contentLockKey = "";
      contentLockKeys = [];
      contentLockOwned = false;
      contentSubmitted = false;
      if (job.aborted) throw new Error("流水线已手动取消");

      const task = { ...tasks[i] };
      if (config.__startedScheduleIds && typeof config.__startedScheduleIds.add === "function" && task.id) {
        config.__startedScheduleIds.add(task.id);
      }
      const taskDryRun = config.useTaskDryRun ? task.dryRun !== false : dryRun;
      if (typeof task.content !== "string" || !task.content.trim()) throw new Error("待发任务正文为空或格式无效");

      const taskDocName = task.docName || "云文档";
      const taskDocUrl = (task.docUrl || config.docUrl || "").trim();
      const taskSheetId = task.targetSheetId || parseTabSheetId(taskDocUrl);
      const isPoll = !!(task.poll && Array.isArray(task.poll.options) && task.poll.options.length >= 2);
      const resolvedAccountsRaw = resolveAccountList(task.account);
      const resolvedAccounts = resolvedAccountsRaw.length > 0 ? resolvedAccountsRaw : [""];
      const resolvedAccount = resolvedAccounts.length > 1 ? resolvedAccounts.join("/") : resolvedAccounts[0];
      const disabledHit = isAccountDisabled(task.account)
        ? (resolvedAccount || task.account)
        : resolvedAccounts.find((acct) => isAccountDisabled(acct));
      if (disabledHit) {
        throw new Error(`账号 [${disabledHit}] 已在系统设置中移除/停用，已拦截发布与文档写回`);
      }

      const { publishLedger: existingLedger = initialLedger, __unwrittenReceipts__ = initialUnwritten } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
      const allReceipts = [...existingLedger, ...__unwrittenReceipts__];
      const findReceipt = (t, tDocUrl, tSheetId, rAcct) => (!taskDryRun && !(t.poll && Array.isArray(t.poll.options) && t.poll.options.length >= 2) && tDocUrl && t.targetCell && t.targetCell !== "-")
        ? allReceipts.find((item) => item.mode === "真实发布" && item.docUrl === tDocUrl &&
          item.targetCell === t.targetCell && item.targetSheetId === tSheetId &&
          item.resolvedAccount === rAcct && item.fullContent === t.content && item.postUrl)
        : null;

      const hasPendingSubmission = (account, content) => allReceipts.some((item) => item.submittedWithoutReceipt &&
        item.resolvedAccount === account && String(item.fullContent || "").trim() === String(content || "").trim());
      const findRecentLedgerDuplicate = (t, rAcct) => {
        if (taskDryRun || (t.poll && Array.isArray(t.poll.options) && t.poll.options.length >= 2)) return null;
        const normBody = String(t.content || "").trim();
        if (!normBody) return null;
        const normRepost = String(t.repostUrl || "").trim();
        const nowTs = Date.now();
        return allReceipts.find((item) =>
          item && ((item.mode === "真实发布" && item.postUrl) || item.mode === "散列发布") &&
          item.resolvedAccount === rAcct &&
          String(item.fullContent || "").trim() === normBody &&
          String(item.repostUrl || "").trim() === normRepost &&
          (!item.timestamp || (nowTs - item.timestamp < 12 * 60 * 60 * 1000))
        ) || null;
      };
      const previousReceiptsByAccount = {};
      for (const acct of resolvedAccounts) {
        if (!taskDryRun && !allowDuplicateBypass && hasPendingSubmission(acct, task.content)) {
          throw new Error(`账号 [${acct}] 已提交但缺少回执，请人工核对，禁止自动重发`);
        }
        const acctReceipt = findReceipt(task, taskDocUrl, taskSheetId, acct)
          || (resolvedAccounts.length === 1 ? findReceipt(task, taskDocUrl, taskSheetId, resolvedAccount) : null);
        if (acctReceipt) {
          previousReceiptsByAccount[acct] = acctReceipt;
        } else if (!allowDuplicateBypass) {
          const recentDup = findRecentLedgerDuplicate(task, acct);
          if (recentDup) {
            const dupRef = recentDup.postUrl ? ` (${recentDup.postUrl})` : " (散列发布)";
            throw new Error(`已拦截重复发博：账号 [${acct || "默认"}] 12小时内已发布过相同文案${dupRef}`);
          }
        }
      }
      const accountsToPost = resolvedAccounts.filter((acct) => !previousReceiptsByAccount[acct]);
      const previousReceipt = accountsToPost.length === 0 ? (previousReceiptsByAccount[resolvedAccounts[0]] || null) : null;
      if (!task.writeSnapshot && previousReceipt?.writeSnapshot) task.writeSnapshot = previousReceipt.writeSnapshot;

      // 合并连续的同文案、同配图、同类型非投票多账号任务，一次勾选群发，彻底对齐原系统速度
      const batchItems = [{
        index: i,
        task,
        resolvedAccount,
        resolvedAccounts,
        accountsToPost,
        previousReceiptsByAccount,
        taskDocName,
        taskDocUrl,
        taskSheetId,
        taskDryRun,
        previousReceipt,
      }];
      if (!isPoll && !previousReceipt && !task.publishFirstSolo && accountsToPost.length === resolvedAccounts.length && resolvedAccounts.some(Boolean)) {
        const batchAccounts = new Set(resolvedAccounts.filter(Boolean));
        for (let j = i + 1; j < total && batchItems.length < 15; j++) {
          const nextTask = { ...tasks[j] };
          const nextDryRun = config.useTaskDryRun ? nextTask.dryRun !== false : dryRun;
          const nextIsPoll = !!(nextTask.poll && Array.isArray(nextTask.poll.options) && nextTask.poll.options.length >= 2);
          if (nextIsPoll || nextTask.publishFirstSolo || nextDryRun !== taskDryRun) break;
          if (typeof nextTask.content !== "string" || nextTask.content.trim() !== task.content.trim()) break;
          if (String(nextTask.repostUrl || "").trim() !== String(task.repostUrl || "").trim()) break;
          if (!!nextTask.commentOriginal !== !!task.commentOriginal) break;
          if (!!nextTask.scatterPublish !== !!task.scatterPublish) break;
          if (!sameImgUrls(nextTask.imgUrls, task.imgUrls)) break;
          const nextDocUrl = (nextTask.docUrl || config.docUrl || "").trim();
          const nextSheetId = nextTask.targetSheetId || parseTabSheetId(nextDocUrl);
          if (nextDocUrl !== taskDocUrl || nextSheetId !== taskSheetId) break;
          const nextAccounts = resolveAccountList(nextTask.account);
          if (!nextAccounts.length || isAccountDisabled(nextTask.account)) break;
          if (nextAccounts.some((acct) => isAccountDisabled(acct) || batchAccounts.has(acct))) break;
          let nextConflict = false;
          for (const acct of nextAccounts) {
            const nr = findReceipt(nextTask, nextDocUrl, nextSheetId, acct);
            const np = !nextDryRun && hasPendingSubmission(acct, nextTask.content);
            const nd = !nr && !allowDuplicateBypass && findRecentLedgerDuplicate(nextTask, acct);
            if (nr || np || nd) {
              nextConflict = true;
              break;
            }
          }
          if (nextConflict) break;
          nextAccounts.forEach((acct) => batchAccounts.add(acct));
          batchItems.push({
            index: j,
            task: nextTask,
            resolvedAccount: nextAccounts.length > 1 ? nextAccounts.join("/") : nextAccounts[0],
            resolvedAccounts: nextAccounts,
            accountsToPost: nextAccounts,
            previousReceiptsByAccount: {},
            taskDocName: nextTask.docName || "云文档",
            taskDocUrl: nextDocUrl,
            taskSheetId: nextSheetId,
            taskDryRun: nextDryRun,
            previousReceipt: null,
          });
        }
      }

      const allBatchAccountsToPost = [];
      for (const b of batchItems) {
        for (const acct of (b.accountsToPost || [])) {
          if (acct && !allBatchAccountsToPost.includes(acct)) allBatchAccountsToPost.push(acct);
        }
      }
      const isBatchMulti = allBatchAccountsToPost.length > 1 || batchItems.some((b) => (b.resolvedAccounts || []).length > 1);
      const pct = Math.round(30 + ((i + batchItems.length) / total) * 65);

      updateProgress(
        isBatchMulti
          ? `群发 [${i + 1}-${i + batchItems.length}/${total}] ${taskDocName}: ${allBatchAccountsToPost.length || resolvedAccounts.length} 个账号`
          : `发布 [${i + 1}/${total}] ${taskDocName} · 行 ${task.row}: ${task.account || "默认账号"}`,
        pct - 5
      );
      appendLog(
        isBatchMulti
          ? `[${i + 1}-${i + batchItems.length}/${total}] 合并群发 (${(allBatchAccountsToPost.length ? allBatchAccountsToPost : resolvedAccounts).length}个账号: ${(allBatchAccountsToPost.length ? allBatchAccountsToPost : resolvedAccounts).join("、")}): "${task.content.substring(0, 18)}..."`
          : `[${i + 1}/${total}] 正在发博 (${taskDocName} #行 ${task.row}): "${task.content.substring(0, 18)}..."`,
        "info"
      );

      // 准备本任务所属的云文档标签页 (绝不抢占前台)
      let currentDocTab = null;
      if (taskDocUrl) {
        try {
          let docTabCreated = false;
          currentDocTab = await findOrCreateTab(taskDocUrl.split("?")[0], taskDocUrl, false, () => {
            docTabCreated = true;
          });
          if (currentDocTab?.id) {
            const expectNav = docTabCreated || Boolean(currentDocTab.discarded || currentDocTab.status === "unloaded");
            let docTabReady = true;
            await waitForTabLoaded(currentDocTab.id, 15000, expectNav).catch(async (waitErr) => {
              docTabReady = false;
              if (!isTabGoneError(waitErr)) return;
              let retryCreated = false;
              currentDocTab = await findOrCreateTab(taskDocUrl.split("?")[0], taskDocUrl, false, () => {
                retryCreated = true;
              }).catch(() => null);
              if (currentDocTab?.id) {
                const retryExpectNav = retryCreated || Boolean(currentDocTab.discarded || currentDocTab.status === "unloaded");
                await waitForTabLoaded(currentDocTab.id, 15000, retryExpectNav).catch(() => {});
                if (retryExpectNav) docTabReady = true;
              }
            });
            if (currentDocTab?.id && expectNav && docTabReady && !isDingTalkDocUrl(taskDocUrl)) {
              verifySession.freshDocs.set(`${taskDocUrl.split("#")[0]}|${taskSheetId || ""}`, { tabId: currentDocTab.id, ts: Date.now() });
            }
          }
        } catch (_) {}
      }

      const batchWallStart = Date.now();
      let tImgFetchMs = 0;
      let tVerifyMs = 0;
      let tPagePrepMs = 0;
      let tPostInjectMs = 0;
      let tFallbackLinkMs = 0;

      // 准备配图物料数据 (同批次仅拉取 1 次)
      if (task.imgUrls && task.imgUrls.length > 0) {
        const __tImgStart = Date.now();
        appendLog(`正在提取 [${taskDocName}] 第 ${task.row} 行的 ${task.imgUrls.length} 张配图物料...`, "info");
        if (currentDocTab && currentDocTab.id && batchItems.some((b) => (b.task.imgUrls || []).slice(0, 9).some((u) => String(u || "").startsWith("tdimg://")))) {
          await applyResolvedDriveUrlsToTasks(currentDocTab.id, taskDocUrl, batchItems.map((b) => b.task)).catch(() => {});
        }
        const wantedUrls = task.imgUrls.slice(0, 9);
        let imagesData = [];
        if (currentDocTab && currentDocTab.id) {
          try {
            imagesData = await downloadImagesViaDocTab(currentDocTab.id, taskDocUrl, wantedUrls);
          } catch (e) {
            console.warn("downloadImagesViaDocTab error:", e);
          }
        }
        if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
        if (!Array.isArray(imagesData)) imagesData = [];
        const byUrl = new Map();
        for (const item of imagesData) {
          if (item && item.url && item.dataUrl) byUrl.set(item.url, item);
        }
        for (const imageUrl of wantedUrls) {
          if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
          if (byUrl.has(imageUrl)) continue;
          let item = await fetchImageAsBase64(imageUrl);
          if ((!item || !item.dataUrl) && currentDocTab?.id) {
            const dm = String(imageUrl || "").match(/^https?:\/\/drive\.docs\.qq\.com\/([a-f0-9]{16,})(?:$|\?)/i);
            if (dm) {
              const resolved = await resolveDriveUrlsInDocTab(currentDocTab.id, taskDocUrl || "", [dm[1]]);
              const freshUrl = resolved[dm[1].toLowerCase()];
              if (freshUrl) item = await fetchImageAsBase64(freshUrl);
            }
          }
          if (item && item.dataUrl) byUrl.set(imageUrl, item);
        }
        imagesData = wantedUrls.map((imageUrl) => byUrl.get(imageUrl)).filter(Boolean);
        task.imagesData = imagesData;
        const expectedImages = wantedUrls.length;
        if (imagesData.length !== expectedImages) {
          const missingUrls = wantedUrls.filter((u) => !byUrl.has(u));
          const missingPreview = missingUrls.map((u) => String(u).slice(0, 120)).join(" | ");
          if (missingPreview) {
            appendLog(`第 ${task.row} 行配图拉取失败明细: ${missingPreview}`, "error");
          }
          throw new Error(`第 ${task.row} 行配图提取不完整 (${imagesData.length}/${expectedImages} 张)，已阻断发送以免丢图${missingPreview ? ` [${missingPreview}]` : ""}`);
        }
        appendLog(`第 ${task.row} 行配图就绪 (${imagesData.length}/${expectedImages} 张)`, "success");
        tImgFetchMs += Math.max(0, Date.now() - __tImgStart);
      } else {
        task.imagesData = [];
      }

      const targetFlowUrl = isPoll ? weiboHomeUrl : platformUrl;
      let submitToken = `${job.id}_${i}_${Date.now()}`;
      const taskForPost = Object.assign({}, task, {
        account: allBatchAccountsToPost[0] || resolvedAccount,
        accounts: allBatchAccountsToPost.length > 1 ? allBatchAccountsToPost : undefined,
        allowDuplicateBypass,
        __syncJobId: job.id,
        __submitToken: submitToken,
      });

      if (!taskDryRun && !previousReceipt) {
        const __tVerifyStart = Date.now();
        try {
          const verifyRes = await verifyCurrentDocumentTasks(currentDocTab, batchItems, resolveAccountName, verifySession);
          if (verifyRes?.tabId && currentDocTab?.id !== verifyRes.tabId) {
            currentDocTab = { ...(currentDocTab || {}), id: verifyRes.tabId };
          }
          tVerifyMs += Math.max(0, Date.now() - __tVerifyStart);
        } catch (verifyErr) {
          const vMsg = verifyErr?.message || String(verifyErr);
          for (const bItem of batchItems) {
            if (bItem.task.fromSchedule || String(bItem.task.id || "").startsWith("sched_")) {
              await updateScheduledTask(bItem.task.id, { status: "error", error: vMsg });
            }
          }
          if (i + batchItems.length < total) {
            appendLog(`⚠️ [${taskDocName}] 第 ${task.row} 行校验未通过，已跳过本条继续其余任务: ${vMsg}`, "error");
            deferredPreflightFailures.push(vMsg);
            i += batchItems.length - 1;
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          throw verifyErr;
        }
      }

      // 真实发博内容级全局持久化台账排他锁：同一账号 + 同一正文内容，3 分钟内物理绝对只允许真实发射一次！
      if (job.aborted) throw new Error("流水线已手动取消，未提交下一条发布");
      if (batchItems.some((b) => b.task.fromSchedule)) {
        const { schedulePaused = false } = await chrome.storage.local.get(["schedulePaused"]);
        if (schedulePaused) throw new Error("定时队列已暂停，未提交后续任务");
      }
      if (!taskDryRun && !isPoll && !previousReceipt && !allowDuplicateBypass) {
        for (const bItem of batchItems) {
          for (const acct of (bItem.accountsToPost || [])) {
            const repostKey = String(bItem.task.repostUrl || "").trim();
            const lockKey = repostKey
              ? `post::${acct}::${repostKey}::${String(bItem.task.content || "").trim()}`
              : `post::${acct}::${String(bItem.task.content || "").trim()}`;
            const claimed = await claimPublishTaskLock(lockKey, 15 * 60 * 1000);
            if (!claimed) {
              for (const prevKey of contentLockKeys) {
                await releasePublishTaskLock(prevKey).catch(() => {});
              }
              contentLockKeys = [];
              contentLockKey = "";
              contentLockOwned = false;
              throw new Error(`已拦截重复发博：账号 [${acct || "默认"}] 在15分钟内已发送过相同文案，台账锁已物理阻断二次发射！`);
            }
            contentLockKeys.push(lockKey);
            contentLockKey = lockKey;
            contentLockOwned = true;
          }
        }
      }

      if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
      if (!previousReceipt) {
        const __tPrepStart = Date.now();
        const justOpenedWeiboTab = await ensureInitialWeiboOpened(targetFlowUrl);
        await ensureWeiboTab(targetFlowUrl);
        if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
        if (isPoll || !isSilent) {
          await chrome.tabs.update(weiboTab.id, { active: true }).catch(() => {});
          if (weiboTab.windowId) {
            await chrome.windows.update(weiboTab.windowId, { focused: true }).catch(() => {});
          }
        }
        const curTab = await chrome.tabs.get(weiboTab.id).catch(() => null);
        const curUrl = String((curTab && curTab.url) || "").toLowerCase();
        const needRedirect = isPoll
          ? (!curUrl.includes("weibo.com") || curUrl.includes("ai-publish-platform") || curUrl.includes("visitor"))
          : (!curUrl.includes("ai-publish-platform.weibo.com/#/post") || curUrl.includes("taskid="));
        if (needRedirect) {
          appendLog(`正在就绪${isPoll ? "微博主站首页 (原生投票引擎·前台可见)" : "发稿中台"}发博页环境 [${i + 1}/${total}]...`, "info");
          await chrome.tabs.update(weiboTab.id, { url: targetFlowUrl, active: isPoll || !isSilent }).catch(() => {});
          try {
            await waitForTabLoaded(weiboTab.id, 15000, true);
          } catch (loadError) {
            if (!/加载超时|已关闭或不存在/.test(String(loadError?.message || loadError))) throw loadError;
            appendLog("发博页加载超时或标签页已失效，正在重开一次", "warn");
            await ensureWeiboTab(targetFlowUrl, true);
          }
          if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id, true);
          await new Promise((r) => setTimeout(r, 1200));
        } else if (!isPoll && i > 0 && !justOpenedWeiboTab) {
          // 连续发博任务之间强制刷新发稿页，彻底清空上一条任务的勾选账号、配图与表单状态
          appendLog(`正在重置发稿中台页面状态 [${i + 1}/${total}]...`, "info");
          if (typeof chrome.tabs?.reload === "function") {
            await chrome.tabs.reload(weiboTab.id).catch(() => {});
          } else {
            await chrome.tabs.update(weiboTab.id, { url: targetFlowUrl, active: !isSilent }).catch(() => {});
          }
          try {
            await waitForTabLoaded(weiboTab.id, 15000, true);
          } catch (loadError) {
            if (!/加载超时|已关闭或不存在/.test(String(loadError?.message || loadError))) throw loadError;
            appendLog("发博页重置超时或标签页已失效，正在重开一次", "warn");
            await ensureWeiboTab(targetFlowUrl, true);
          }
          if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id, true);
          await new Promise((r) => setTimeout(r, 1200));
        }
        tPagePrepMs += Math.max(0, Date.now() - __tPrepStart);
      }
      job.tabId = weiboTab && weiboTab.id ? weiboTab.id : null;
      if (config.__startedScheduleIds && typeof config.__startedScheduleIds.add === "function") {
        batchItems.forEach((b) => {
          if (b?.task?.id) config.__startedScheduleIds.add(b.task.id);
        });
      }
      let postRes = previousReceipt ? { ok: true, postUrl: previousReceipt.postUrl, fromRecovery: true } : null;
      let postErr = null;
      let pendingIds = [];
      const clearPendingSubmission = async () => {
        if (!pendingIds.length) return;
        await withScheduleMutation(async () => {
          const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
          await chrome.storage.local.set({
            publishLedger: publishLedger.filter((item) => !pendingIds.includes(item.id)),
            __unwrittenReceipts__: __unwrittenReceipts__.filter((item) => !pendingIds.includes(item.id)),
          });
        });
        pendingIds.forEach((id) => activePendingSubmissionIds.delete(id));
        pendingIds = [];
      };
      const cancelTimedOutPageScript = async (tokenToCancel = submitToken, cancelWholeJob = false) => {
        if (!weiboTab?.id || typeof chrome?.scripting?.executeScript !== "function") return;
        await chrome.scripting.executeScript({
          target: { tabId: resolveLiveTabId(weiboTab.id) },
          world: "MAIN",
          func: (cancelId, cancelToken, markJob) => {
            try {
              window.__weiboSyncCancelledTokens = window.__weiboSyncCancelledTokens || {};
              if (cancelToken) window.__weiboSyncCancelledTokens[cancelToken] = true;
              if (markJob && cancelId) {
                window.__weiboSyncCancelledJobs = window.__weiboSyncCancelledJobs || {};
                window.__weiboSyncCancelledJobs[cancelId] = true;
              }
            } catch (_) {}
          },
          args: [job.id, tokenToCancel, cancelWholeJob],
        }).catch(() => {});
      };
      const inspectSubmissionAfterInjectError = async (rawErr) => {
        const errMsg = String(rawErr?.message || rawErr || "");
        if (errMsg.includes("超时")) {
          await cancelTimedOutPageScript(submitToken, true);
        } else if (errMsg.includes("空结果") || errMsg.includes("Frame")) {
          await cancelTimedOutPageScript(submitToken, false);
        }
        const isWeiboLoginUrl = (u) => {
          const s = String(u || "").toLowerCase();
          return s.includes("cas.erp.sina.com.cn") || s.includes("passport.weibo.com") || s.includes("login.sina.com.cn") || s.includes("login.php");
        };
        let checkSubmitRes = null;
        let lastTabDiag = "";
        let loginRedirectUrl = "";
        let reopenedForCheck = false;
        for (let chk = 0; chk < 3; chk++) {
          let curTab = weiboTab?.id ? await chrome.tabs.get(resolveLiveTabId(weiboTab.id)).catch(() => null) : null;
          if (!curTab && !reopenedForCheck && (errMsg.includes("Frame") || errMsg.includes("Cannot access"))) {
            reopenedForCheck = true;
            await ensureWeiboTab(platformUrl, true).catch(() => {});
            curTab = weiboTab?.id ? await chrome.tabs.get(resolveLiveTabId(weiboTab.id)).catch(() => null) : null;
          }
          if (curTab?.id) {
            weiboTab = { ...weiboTab, id: curTab.id, url: curTab.url };
            lastTabDiag = `url=${String(curTab.url || "").slice(0, 80)}, status=${curTab.status || "空"}, discarded=${Boolean(curTab.discarded)}`;
            if (isWeiboLoginUrl(curTab.url)) {
              if (chk < 2) {
                await new Promise((r) => setTimeout(r, 1200));
                continue;
              }
              loginRedirectUrl = curTab.url;
              break;
            }
          }
          if (!weiboTab?.id) break;
          await waitForTabLoaded(weiboTab.id, 12000, false).catch(() => {});
          await new Promise((r) => setTimeout(r, 600));
          checkSubmitRes = await executeInTabDirect(
            weiboTab.id,
            (expectedToken) => {
              const stageObj = window.__weiboSyncPostStage;
              const postStage = stageObj && (!stageObj.submitToken || stageObj.submitToken === expectedToken)
                ? String(stageObj.stage || "")
                : "";
              try {
                const host = String(window.location?.hostname || "").toLowerCase();
                if (host && host !== "ai-publish-platform.weibo.com") {
                  return { submitted: null, unknown: true, reason: `cross_host:${host}`, stage: postStage };
                }
                let readableStores = 0;
                const checkStore = (store) => {
                  if (!store) return false;
                  const raw = store.getItem("__weiboSyncLastSubmit");
                  readableStores++;
                  if (!raw) return false;
                  const data = JSON.parse(raw);
                  return !!(data && data.submitToken === expectedToken && (Date.now() - data.ts < 180000));
                };
                const submitted = checkStore(typeof sessionStorage !== "undefined" ? sessionStorage : null)
                  || checkStore(typeof localStorage !== "undefined" ? localStorage : null);
                const readCachedResult = (store) => {
                  if (!store) return null;
                  try {
                    const raw = store.getItem("__weiboSyncLastResult");
                    if (!raw) return null;
                    const data = JSON.parse(raw);
                    if (expectedToken && data && data.submitToken === expectedToken && (Date.now() - data.ts < 180000) && typeof data.postUrl === "string" && data.postUrl.trim()) {
                      return data;
                    }
                  } catch (_) {}
                  return null;
                };
                const cachedResult = readCachedResult(typeof sessionStorage !== "undefined" ? sessionStorage : null)
                  || readCachedResult(typeof localStorage !== "undefined" ? localStorage : null);
                if (submitted) return { submitted: true, stage: postStage, cachedResult: cachedResult || undefined };
                if (readableStores === 0) return { submitted: null, unknown: true, reason: "no_storage", stage: postStage };
                return { submitted: false, stage: postStage };
              } catch (_) {
                return { submitted: null, unknown: true, reason: "storage_error", stage: postStage };
              }
            },
            [submitToken],
            "MAIN",
            platformUrl,
            true,
            () => job.aborted,
            12000
          ).catch(() => null);
          if (checkSubmitRes?.unknown && isWeiboLoginUrl(checkSubmitRes.reason)) {
            if (chk < 2) {
              await new Promise((r) => setTimeout(r, 1200));
              continue;
            }
            loginRedirectUrl = checkSubmitRes.reason;
            break;
          }
          if (checkSubmitRes && (typeof checkSubmitRes.submitted === "boolean" || checkSubmitRes.unknown)) break;
        }
        return { errMsg, checkSubmitRes, lastTabDiag, loginRedirectUrl };
      };
      const applySubmittedRecoveryResult = (errMsg, checkSubmitRes = null) => {
        if (taskForPost.scatterPublish) {
          appendLog("检测到发稿中台已提交散列发布（无需取链），跳过结果页与微博列表核对", "info");
          return { ok: true, postUrl: "", postUrlsByAccount: {}, postEntries: [], scatterPublish: true, skipLinkExtraction: true, dryRun: false, submitted: true, accountMatched: true };
        }
        const cached = checkSubmitRes?.cachedResult;
        if (cached && typeof cached.postUrl === "string" && cached.postUrl.trim()) {
          appendLog(`检测到发稿中台在提取链接后发生页面刷新，已直接恢复页内已捕获链接: ${cached.postUrl}`, "success");
          return {
            ok: true,
            postUrl: cached.postUrl.trim(),
            postUrlsByAccount: cached.postUrlsByAccount && typeof cached.postUrlsByAccount === "object" ? cached.postUrlsByAccount : {},
            postEntries: Array.isArray(cached.postEntries) ? cached.postEntries : [],
            resolvedAccountMap: cached.resolvedAccountMap,
            dryRun: false,
            submitted: true,
            accountMatched: cached.accountMatched !== false,
            imageCount: cached.imageCount || 0,
            timings: cached.timings || null,
            fromCachedResult: true,
          };
        }
        appendLog(`检测到发稿中台在点击发布后发生页面跳转/刷新 (${errMsg})，留在当前页复制结果链接...`, "warn");
        return { ok: false, submitted: true, error: errMsg };
      };
      try {
        if (previousReceipt) {
          appendLog("已找到该文档行的持久化发布回执，本次仅核对并补写链接，不重复发布", "info");
        } else if (isPoll) {
          appendLog(`[${taskDocName}] 正在通过【微博主站首页】自动化装配投票并提交: "${task.poll.title}"...`, "info");
          postRes = await executeInTabDirect(
            weiboTab.id,
            directPostPollToWeiboHome,
            [taskForPost, taskDryRun],
            "MAIN",
            weiboHomeUrl,
            false,
            () => job.aborted
          );
        } else {
          // 注入前只读稳态预检：防呆 1~2 秒延迟 SSO 重定向或 Vue 懒加载未挂载导致正式脚本上下文被销毁
          const __tProbeStart = Date.now();
          for (let probe = 0; probe < 6; probe++) {
            if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
            let readyRes = null;
            try {
              readyRes = await executeInTabDirect(
                weiboTab.id,
                directCheckWeiboPlatformReady,
                [],
                "MAIN",
                platformUrl,
                true,
                () => job.aborted,
                15000
              );
            } catch (probeErr) {
              const pMsg = probeErr.message || "";
              if (isMissingTabError(probeErr) || /已关闭或不存在|页面脚本执行超时/.test(pMsg)) {
                await ensureWeiboTab(platformUrl, /页面脚本执行超时/.test(pMsg));
                continue;
              }
              if (pMsg.includes("登录页") || pMsg.includes("cas.erp.sina.com.cn")) {
                postRes = { ok: false, needLogin: true, error: pMsg };
                break;
              }
              if (probe === 5) throw probeErr;
            }
            if (readyRes?.needLogin) {
              postRes = { ok: false, needLogin: true, error: readyRes.error };
              break;
            }
            if (readyRes && readyRes.ready !== false) {
              if (Array.isArray(readyRes.accounts) && readyRes.accounts.length >= 2) {
                chrome.storage.local.set({ cachedPlatformAccounts: readyRes.accounts }).catch(() => {});
              }
              break;
            }
            await new Promise((r) => setTimeout(r, 800));
          }
          tPagePrepMs += Math.max(0, Date.now() - __tProbeStart);

          if (!postRes) {
            if (job.aborted) throw new Error("流水线已手动取消，未提交本条发布");
            if (!taskDryRun) {
              const pending = [];
              const pendingIdMap = new Map();
              batchItems.forEach((b, bIndex) => {
                (b.accountsToPost || [b.resolvedAccount]).forEach((acct, aIndex) => {
                  const pId = `pending_${submitToken}_${bIndex}_${aIndex}`;
                  pendingIdMap.set(`${bIndex}::${acct}`, pId);
                  pending.push({
                    id: pId, timestamp: Date.now(), docName: b.taskDocName,
                    docUrl: b.taskDocUrl, row: b.task.row, targetCell: b.task.targetCell,
                    targetSheetId: b.taskSheetId, account: b.task.account, resolvedAccount: acct,
                    fullContent: b.task.content, contentSummary: b.task.content.substring(0, 45),
                    writeSnapshot: b.task.writeSnapshot, scheduleId: b.task.fromSchedule || String(b.task.id || "").startsWith("sched_") ? b.task.id : "", postUrl: "", mode: "真实发布",
                    trigger: b.task.fromSchedule ? "定时触发" : "即时同步",
                    submittedWithoutReceipt: true,
                    writeBackOk: false, writeBackError: "发布状态待确认，请人工核对，禁止自动重发",
                  });
                });
              });
              batchItems.forEach((b, bIndex) => {
                b.pendingIdByAccount = {};
                (b.accountsToPost || [b.resolvedAccount]).forEach((acct) => {
                  b.pendingIdByAccount[acct] = pendingIdMap.get(`${bIndex}::${acct}`);
                });
              });
              await withScheduleMutation(async () => {
                const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
                await chrome.storage.local.set({ publishLedger: [...pending, ...publishLedger], __unwrittenReceipts__: [...pending, ...__unwrittenReceipts__] });
                pendingIds = pending.map((item) => item.id);
                pendingIds.forEach((id) => activePendingSubmissionIds.add(id));
              });
              contentSubmitted = true;
            }
            const __tPostStart = Date.now();
            try {
              postRes = await executeInTabDirect(
                weiboTab.id,
                directPostToWeiboPlatform,
                [taskForPost, taskDryRun],
                "MAIN",
                platformUrl,
                false,
                () => job.aborted
              );
            } finally {
              tPostInjectMs += Math.max(0, Date.now() - __tPostStart);
            }
          }
        }
      } catch (err) {
        postErr = err;
        const errMsg = String(err?.message || err || "");
        if (errMsg.includes("登录页") || errMsg.includes("cas.erp.sina.com.cn")) {
          postRes = { ok: false, needLogin: true, error: errMsg };
        } else if (!postRes && !errMsg.includes("executeScript 注入异常") && (isMissingTabError(err) || errMsg.includes("已关闭或不存在，无法继续注入") || errMsg.includes("不存在或已被关闭"))) {
          try {
            appendLog("发博标签页在注入前被关闭，正在自动重开后继续发布...", "warn");
            await ensureWeiboTab(targetFlowUrl, true);
            await new Promise((r) => setTimeout(r, 800));
            postRes = await executeInTabDirect(
              weiboTab.id,
              isPoll ? directPostPollToWeiboHome : directPostToWeiboPlatform,
              [taskForPost, taskDryRun],
              "MAIN",
              targetFlowUrl,
              false,
              () => job.aborted
            );
            postErr = null;
          } catch (reopenErr) {
            const reopenMsg = String(reopenErr?.message || reopenErr || "");
            postErr = reopenErr;
            if (/登录页|cas\.erp\.sina\.com\.cn/.test(reopenMsg)) {
              postRes = { ok: false, needLogin: true, error: reopenMsg };
              postErr = null;
            } else if (!taskDryRun && !isPoll && /空结果|Frame|Cannot access|超时/.test(reopenMsg)) {
              const reopenInspect = await inspectSubmissionAfterInjectError(reopenErr).catch(() => null);
              if (reopenInspect?.loginRedirectUrl) {
                postRes = {
                  ok: false,
                  needLogin: true,
                  error: `发稿中台在注入期间已跳转至登录页（登录态可能已过期）[${reopenInspect.loginRedirectUrl}]，请扫码登录后重试`,
                };
                postErr = null;
              } else if (reopenInspect?.checkSubmitRes?.submitted) {
                postRes = applySubmittedRecoveryResult(reopenMsg, reopenInspect.checkSubmitRes);
                postErr = null;
              } else if (reopenInspect) {
                const stInfo = reopenInspect.checkSubmitRes?.stage ? `, stage=${reopenInspect.checkSubmitRes.stage}` : "";
                const rsn = reopenInspect.checkSubmitRes?.reason ? `, check=${reopenInspect.checkSubmitRes.reason}` : "";
                postErr = new Error(`${reopenMsg} [retry=reopen, ${reopenInspect.lastTabDiag || "tab已关闭"}${rsn}${stInfo}]`);
              }
            }
          }
        } else if (!postRes && !taskDryRun && !isPoll && (errMsg.includes("空结果") || errMsg.includes("Frame") || errMsg.includes("Cannot access") || errMsg.includes("超时"))) {
          try {
            const { checkSubmitRes, lastTabDiag, loginRedirectUrl } = await inspectSubmissionAfterInjectError(err);
            if (loginRedirectUrl) {
              postRes = {
                ok: false,
                needLogin: true,
                error: `发稿中台在注入期间已跳转至登录页（登录态可能已过期）[${loginRedirectUrl}]，请扫码登录后重试`,
              };
            } else if (checkSubmitRes && checkSubmitRes.submitted) {
              postRes = applySubmittedRecoveryResult(errMsg, checkSubmitRes);
            } else if (checkSubmitRes && checkSubmitRes.submitted === false) {
              if (errMsg.includes("空结果") || errMsg.includes("Frame")) {
                appendLog("检测到发稿中台页面刷新/跳转且未触发提交，正在等待页面就绪后重试一次...", "warn");
                await waitForTabLoaded(weiboTab.id, 12000, false).catch(() => {});
                let retryReady = null;
                for (let probe = 0; probe < 5; probe++) {
                  if (job.aborted) {
                    await clearPendingSubmission();
                    contentSubmitted = false;
                    throw new Error("流水线已手动取消，未提交本条发布");
                  }
                  retryReady = await executeInTabDirect(
                    weiboTab.id,
                    directCheckWeiboPlatformReady,
                    [],
                    "MAIN",
                    platformUrl,
                    true,
                    () => job.aborted,
                    15000
                  ).catch(() => null);
                  if (retryReady?.needLogin || (retryReady && retryReady.ready !== false)) break;
                  await new Promise((r) => setTimeout(r, 800));
                }
                if (retryReady?.needLogin) {
                  postRes = { ok: false, needLogin: true, error: retryReady.error };
                } else {
                  if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id, true);
                  submitToken = `${job.id}_${i}_retry_${Date.now()}`;
                  taskForPost.__submitToken = submitToken;
                  postRes = await executeInTabDirect(
                    weiboTab.id,
                    directPostToWeiboPlatform,
                    [taskForPost, taskDryRun],
                    "MAIN",
                    platformUrl,
                    false,
                    () => job.aborted
                  );
                  postErr = null;
                }
              } else {
                // 后台超时不会取消页内脚本；未发现标记不能证明没有提交。
                // 保留待核对证据，只有页面函数明确返回 submitted:false 才允许解除防重。
                postRes = {
                  ok: false,
                  error: checkSubmitRes.stage ? `${errMsg} [stage=${checkSubmitRes.stage}]` : errMsg,
                };
              }
            } else {
              const stageInfo = checkSubmitRes?.stage ? `, stage=${checkSubmitRes.stage}` : "";
              const diagSuffix = ` [${lastTabDiag || "tab已关闭"}${checkSubmitRes?.reason ? `, check=${checkSubmitRes.reason}` : ""}${stageInfo}]`;
              postErr = new Error(`${errMsg}${diagSuffix}`);
            }
          } catch (retryErr) {
            const retryMsg = String(retryErr?.message || retryErr || "");
            postErr = retryErr;
            if (/登录页|cas\.erp\.sina\.com\.cn/.test(retryMsg)) {
              postRes = { ok: false, needLogin: true, error: retryMsg };
              postErr = null;
            } else if (!taskDryRun && /空结果|Frame|Cannot access|超时/.test(retryMsg)) {
              const retryInspect = await inspectSubmissionAfterInjectError(retryErr).catch(() => null);
              if (retryInspect?.loginRedirectUrl) {
                postRes = {
                  ok: false,
                  needLogin: true,
                  error: `发稿中台在注入期间已跳转至登录页（登录态可能已过期）[${retryInspect.loginRedirectUrl}]，请扫码登录后重试`,
                };
                postErr = null;
              } else if (retryInspect?.checkSubmitRes?.submitted) {
                postRes = applySubmittedRecoveryResult(retryMsg, retryInspect.checkSubmitRes);
                postErr = null;
              } else if (retryInspect) {
                const stInfo = retryInspect.checkSubmitRes?.stage ? `, stage=${retryInspect.checkSubmitRes.stage}` : "";
                const rsn = retryInspect.checkSubmitRes?.reason ? `, check=${retryInspect.checkSubmitRes.reason}` : "";
                postErr = new Error(`${retryMsg} [retry=1, ${retryInspect.lastTabDiag || "tab已关闭"}${rsn}${stInfo}]`);
              }
            }
          }
        } else if (!postRes && taskDryRun && !isPoll && (errMsg.includes("空结果") || errMsg.includes("Frame") || errMsg.includes("未关闭的弹窗"))) {
          try {
            appendLog(`检测到发稿中台${errMsg.includes("未关闭的弹窗") ? "残留弹窗" : "页面刷新跳转"}（安全演练未提交），正在等待就绪并重试一次...`, "warn");
            await waitForTabLoaded(weiboTab.id, 12000, false).catch(() => {});
            await chrome.tabs.update(weiboTab.id, { url: platformUrl }).catch(() => {});
            await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
            await new Promise((r) => setTimeout(r, 1000));
            const retryReady = await executeInTabDirect(
              weiboTab.id,
              directCheckWeiboPlatformReady,
              [],
              "MAIN",
              platformUrl,
              true,
              () => job.aborted
            ).catch(() => null);
            if (retryReady?.needLogin) {
              postRes = { ok: false, needLogin: true, error: retryReady.error };
            } else {
              postRes = await executeInTabDirect(
                weiboTab.id,
                directPostToWeiboPlatform,
                [taskForPost, taskDryRun],
                "MAIN",
                platformUrl,
                false,
                () => job.aborted
              );
              postErr = null;
            }
          } catch (retryErr) {
            postErr = retryErr;
          }
        }
      }

      // 取消连续重载后，上一批或复用的旧后台标签页可能残留结果弹窗或账号禁用态；命中时强刷发博页再重试一次，避免整批中断
      if (!isPoll && !previousReceipt && postRes && postRes.ok === false && postRes.submitted === false
          && /未关闭的弹窗|已定位但未能勾选|未在发稿中台各分类下找到目标账号|检测到残留已选账号/.test(String(postRes.error || "")) && weiboTab?.id) {
        const isPopupRemain = /未关闭的弹窗/.test(String(postRes.error || ""));
        appendLog(
          isPopupRemain
            ? "发稿中台残留上一次结果弹窗，正在刷新发博页后重试一次..."
            : "检测到复用发稿页状态异常（账号禁用或未就绪），正在重载发博页后重试一次...",
          "warn"
        );
        try {
          if (typeof chrome.tabs?.reload === "function") {
            await chrome.tabs.reload(weiboTab.id).catch((err) => {
              if (isMissingTabError(err)) throw err;
            });
          } else {
            await chrome.tabs.update(weiboTab.id, { url: platformUrl }).catch((err) => {
              if (isMissingTabError(err)) throw err;
            });
          }
          await waitForTabLoaded(weiboTab.id, 12000, true).catch((err) => {
            if (isTabGoneError(err)) throw err;
          });
          if (effectiveSilent && weiboTab?.id) await syncAwakeTab(weiboTab.id, true);
          await new Promise((r) => setTimeout(r, 1200));
          postRes = null;
          postRes = await executeInTabDirect(
            weiboTab.id,
            directPostToWeiboPlatform,
            [taskForPost, taskDryRun],
            "MAIN",
            platformUrl,
            false,
            () => job.aborted
          );
          postErr = null;
        } catch (retryErr) {
          let popupRetryFinalErr = null;
          if (isTabGoneError(retryErr)) {
            appendLog("发博标签页在重试期间被关闭，正在自动重开后继续发布...", "warn");
            try {
              await ensureWeiboTab(platformUrl, true);
              await new Promise((r) => setTimeout(r, 800));
              postRes = null;
              postRes = await executeInTabDirect(
                weiboTab.id,
                directPostToWeiboPlatform,
                [taskForPost, taskDryRun],
                "MAIN",
                platformUrl,
                false,
                () => job.aborted
              );
              postErr = null;
            } catch (reopenErr) {
              postErr = reopenErr;
              popupRetryFinalErr = reopenErr;
            }
          } else {
            postErr = retryErr;
            popupRetryFinalErr = retryErr;
          }
          if (popupRetryFinalErr) {
            const pErrMsg = String(popupRetryFinalErr?.message || popupRetryFinalErr || "");
            if (/登录页|cas\.erp\.sina\.com\.cn/.test(pErrMsg)) {
              postRes = { ok: false, needLogin: true, error: pErrMsg };
              postErr = null;
            } else if (!taskDryRun && /空结果|Frame|Cannot access|超时/.test(pErrMsg)) {
              const pInspect = await inspectSubmissionAfterInjectError(popupRetryFinalErr).catch(() => null);
              if (pInspect?.loginRedirectUrl) {
                postRes = {
                  ok: false,
                  needLogin: true,
                  error: `发稿中台在注入期间已跳转至登录页（登录态可能已过期）[${pInspect.loginRedirectUrl}]，请扫码登录后重试`,
                };
                postErr = null;
              } else if (pInspect?.checkSubmitRes?.submitted) {
                postRes = applySubmittedRecoveryResult(pErrMsg, pInspect.checkSubmitRes);
                postErr = null;
              } else if (pInspect) {
                const stInfo = pInspect.checkSubmitRes?.stage ? `, stage=${pInspect.checkSubmitRes.stage}` : "";
                const rsn = pInspect.checkSubmitRes?.reason ? `, check=${pInspect.checkSubmitRes.reason}` : "";
                postErr = new Error(`${pErrMsg} [retry=popup, ${pInspect.lastTabDiag || "tab已关闭"}${rsn}${stInfo}]`);
              }
            }
          }
        }
      }

      const isProvenPreInjectionFailure = !postRes && postErr && /未注入发布操作|已阻断注入|已关闭或不存在，无法继续注入|不存在或已被关闭|未提交本条发布/.test(String(postErr?.message || postErr || ""));
      if (pendingIds.length && ((postRes?.submitted === false && !/已拦截重复提交/.test(String(postRes?.error || ""))) || isProvenPreInjectionFailure)) {
        await clearPendingSubmission();
        contentSubmitted = false;
      }

      if (postRes && postRes.needLogin) {
        // 登录页意味着发布按钮从未被点击，预占的待确认记录与内容锁可安全撤销，避免污染台账。
        if (postRes.submitted !== true) {
          if (pendingIds.length) {
            await clearPendingSubmission();
          }
          contentSubmitted = false;
        }
        if (runnerWin && runnerWin.id) {
          await chrome.windows.update(runnerWin.id, {
            focused: true,
            left: 150,
            top: 100,
            width: 1050,
            height: 750,
          }).catch(() => {});
          runnerWin = null; // 保留窗口让用户扫码，不在 finally 关闭
        } else if (weiboTab?.id) {
          clearManagedWeiboTabRef(weiboTab.id);
          createdSilentWeiboTabIds.delete(weiboTab.id);
          await chrome.tabs.update(weiboTab.id, { active: true }).catch(() => {});
          if (weiboTab.windowId) {
            await chrome.windows.update(weiboTab.windowId, { focused: true }).catch(() => {});
          }
        }
        throw new Error(postRes.error || "微博当前未登录，请扫码后重试！");
      }

      const isScatterMode = Boolean(task.scatterPublish || postRes?.scatterPublish || postRes?.skipLinkExtraction);
      // 关键兜底：如果未直接拿到 postUrl，且非演练模式、非首页投票模式、非散列发布（发博后弹窗未捕获或页面切到 #/wb-list）
      if (postRes?.submitted === true && (!postRes.ok || !postRes.postUrl) && !taskDryRun && !isPoll && !isScatterMode && weiboTab?.id) {
        const __tFbStart = Date.now();
        const prevPostTimings = postRes?.timings || null;
        appendLog("发稿中台已响应提交，留在当前发布结果页复制链接，不跳微博列表", "info");
        let copyErrDetail = "";
        let listErrDetail = "";
        try {
          let recovered = null;
          let wbListFirstAcctExhausted = false;
          await waitForTabLoaded(weiboTab.id, 12000, false).catch(() => {});
          for (let copyPoll = 0; copyPoll < 2 && !(recovered && recovered.ok && recovered.postUrl); copyPoll++) {
            let copyThrewFatal = false;
            try {
              recovered = await executeInTabDirect(
                weiboTab.id,
                directCopyPublishPageResult,
                [],
                "MAIN",
                "",
                false,
                null,
                55000
              );
            } catch (copyErr) {
              console.warn("当前发布结果页复制链接异常:", copyErr);
              copyErrDetail = copyErr?.message || String(copyErr);
              if (/超时|已关闭|不存在|登录页/.test(copyErrDetail)) {
                copyThrewFatal = true;
              }
            }
            if (copyThrewFatal) break;
            if (!(recovered && recovered.ok && recovered.postUrl)) {
              const recErr = String(recovered?.error || "");
              // directCopyPublishPageResult 内部已轮询；若已明确停在编辑页或被平台弹窗拦截，立即转入微博列表兜底
              if (recErr.includes("停在编辑页") || recErr.includes("平台提示拦截")) {
                copyErrDetail = recErr;
                break;
              }
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
          if (!copyErrDetail && recovered && !recovered.ok && recovered.error) {
            copyErrDetail = recovered.error;
          }

          if (!(recovered && recovered.ok && recovered.postUrl)) {
            appendLog(`当前发布页未提取到链接(${copyErrDetail || "无详情"})，转入中台【微博列表】严格核对回执...`, "warn");
            const wbListUrl = "https://ai-publish-platform.weibo.com/#/wb-list";
            const firstRecoveryAcct = allBatchAccountsToPost[0] || resolvedAccount;
            const aliveTab = await chrome.tabs.get(weiboTab.id).catch(() => null);
            if (!aliveTab) {
              await ensureWeiboTab(wbListUrl, true).catch(() => {});
            } else {
              await chrome.tabs.update(weiboTab.id, { url: wbListUrl }).catch(() => {});
            }
            await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
            await new Promise((r) => setTimeout(r, 1500));
            for (let listPoll = 0; listPoll < 8 && !(recovered && recovered.ok && recovered.postUrl); listPoll++) {
              const prevListErr = String(recovered?.error || "");
              if (listPoll > 0 && (listPoll === 4 || /状态=发布中|rows=0/.test(prevListErr)) && listPoll % 2 === 0 && typeof chrome.tabs?.reload === "function") {
                await chrome.tabs.reload(weiboTab.id).catch(() => {});
                await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
                await new Promise((r) => setTimeout(r, 1200));
              }
              try {
                recovered = await executeInTabDirect(
                  weiboTab.id,
                  directRecoverPublishedWeiboUrl,
                  [firstRecoveryAcct, task.content],
                  "MAIN",
                  wbListUrl,
                  false,
                  null,
                  45000
                );
              } catch (listErr) {
                console.warn("微博列表回执提取异常:", listErr);
                listErrDetail = listErr?.message || String(listErr);
                if (isTabGoneError(listErr)) {
                  await ensureWeiboTab(wbListUrl, true).catch(() => {});
                }
              }
              if (!(recovered && recovered.ok && recovered.postUrl)) {
                await new Promise((r) => setTimeout(r, 1500));
              }
            }
            if (!listErrDetail && recovered && !recovered.ok && recovered.error) {
              listErrDetail = recovered.error;
            }
            if (!(recovered && recovered.ok && recovered.postUrl)) {
              wbListFirstAcctExhausted = true;
            }
          }

          if (recovered && recovered.ok && recovered.postUrl) {
            const recoveryVerifiedAccount = (recovered.source && /列表/.test(String(recovered.source)))
              ? (allBatchAccountsToPost[0] || resolvedAccount)
              : "";
            postRes = {
              ok: true,
              postUrl: recovered.postUrl,
              postEntries: Array.isArray(recovered.postEntries) ? recovered.postEntries : [],
              resolvedAccountMap: recovered.resolvedAccountMap || postRes?.resolvedAccountMap,
              dryRun: false,
              accountMatched: true,
              fromRecovery: true,
              recoveryVerifiedAccount,
              recoverySource: recovered.source || "发布结果页",
              timings: prevPostTimings,
            };
            appendLog(`已从【${recovered.source || "发布结果页"}】复制到链接: ${recovered.postUrl}`, "success");
          } else {
            const diagParts = [copyErrDetail && `结果页=${copyErrDetail}`, listErrDetail && `列表=${listErrDetail}`].filter(Boolean).join("；");
            postRes = {
              ok: false,
              submitted: true,
              wbListFirstAcctExhausted,
              timings: prevPostTimings,
              error: `已确认提交发布，但结果页与微博列表均未取到链接${diagParts ? `（${diagParts}）` : ""}，请手动核对补写，切勿重发`,
            };
          }
        } catch (recoverErr) {
          console.warn("找回回执链接异常:", recoverErr);
        } finally {
          tFallbackLinkMs += Math.max(0, Date.now() - __tFbStart);
        }
      }

      const postErrMsg = String(postErr?.message || "");
      const ambiguousInject = !postRes && /空结果|Frame|Cannot access/.test(postErrMsg);
      if (!taskDryRun && (ambiguousInject || (postRes && (postRes.submitted === true || postRes.ok === true)))) {
        contentSubmitted = true;
      }
      if (postRes && !postRes.ok && postRes.submitted === true && !taskDryRun && !isPoll && !isScatterMode) {
        if (postRes.error) appendLog(postRes.error, "warn");
        postRes = { ...postRes, ok: true, postUrl: "" };
      }
      if (!postRes || !postRes.ok) {
        if (pendingIds.length > 0 && !taskDryRun) {
          for (const bItem of batchItems) {
            if (bItem?.task?.fromSchedule && bItem?.task?.id) {
              await updateScheduledTask(bItem.task.id, {
                status: "done",
                submittedWithoutReceipt: true,
                writeBackOk: false,
                writeBackError: "已提交或状态不明，缺少回执链接，请人工核对，禁止自动重发",
              }).catch(() => {});
            }
          }
        }
        throw new Error(`[${taskDocName}] 第 ${task.row} 行发博失败: ${postRes?.error || postErr?.message || "未知异常"}`);
      }

      const normAcctKey = (val) => String(val || "").replace(/\s+/g, "").trim().toLowerCase().replace(/[^0-9a-z一-鿿]/g, "");
      const stripAcctParens = (val) => String(val || "").replace(/[（(].*?[）)]/g, "").trim();
      const hasAcctParens = (val) => /[（(].*?[）)]/.test(String(val || ""));
      const canonicalWeiboUrlKey = (raw) => {
        try {
          const u = new URL(String(raw || "").trim());
          return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}`;
        } catch {
          return String(raw || "").trim();
        }
      };
      const isPipelinePostUrl = (raw) => {
        if (isVerifiedWeiboPostUrl(raw)) return true;
        try {
          const u = new URL(String(raw || "").trim());
          if (!/^https?:$/.test(u.protocol)) return false;
          const host = u.hostname.toLowerCase().replace(/^www\./, "");
          const path = u.pathname.replace(/\/+$/, "");
          if (host === "weibo.com" || host === "weibo.cn") {
            const m = path.match(/^\/(\d+)\/([^/]+)$/);
            if (!m) return false;
            return !/^(?:profile|follow|fans|home|about|info|manage|myfollow|mygroups|friends|like|likes|album|p|u|n)$/i.test(m[2]);
          }
          return false;
        } catch {
          return false;
        }
      };
      const postEntriesList = Array.isArray(postRes.postEntries) ? postRes.postEntries : [];

      let wbListNeedsReload = false;
      let lastBatchRecoveryDetail = String(postRes?.error || "");
      const usedBatchUrls = new Set();
      const mappedUrls = Object.values(postRes.postUrlsByAccount || {});
      const duplicateMappedUrls = new Set(mappedUrls.filter((url, index) => mappedUrls.indexOf(url) !== index));
      const resolveUrlForBatchAccount = async (bItem, targetAcct) => {
        const prevAcctReceipt = bItem.previousReceiptsByAccount && bItem.previousReceiptsByAccount[targetAcct];
        if (prevAcctReceipt && prevAcctReceipt.postUrl) return String(prevAcctReceipt.postUrl);
        const directMapped = postRes.postUrlsByAccount && postRes.postUrlsByAccount[targetAcct];
        if (directMapped && (!isBatchMulti || (!duplicateMappedUrls.has(String(directMapped)) && !usedBatchUrls.has(canonicalWeiboUrlKey(directMapped))))) {
          return String(directMapped);
        }
        const hasNamedEntries = postEntriesList.some((e) => e.normNick || e.baseNormNick);
        if (!isBatchMulti && !hasNamedEntries) return String(postRes.postUrl || "");
        if (allBatchAccountsToPost.length <= 1 && targetAcct === (allBatchAccountsToPost[0] || resolvedAccount) && !hasNamedEntries && postRes.postUrl) {
          return String(postRes.postUrl);
        }
        // 注入异常后后台已为「本批首账号」经微博列表严格核对找回回执时，才在无命名条目时复用首条链接
        if (postRes.fromRecovery && postRes.postUrl && postEntriesList.length === 0 &&
            (!isBatchMulti || (postRes.recoveryVerifiedAccount && postRes.recoveryVerifiedAccount === targetAcct))) {
          return String(postRes.postUrl);
        }

        const mappedTargetAcct = String(postRes?.resolvedAccountMap?.[targetAcct] || "").trim();
        const targetN = normAcctKey(targetAcct);
        const targetHasParens = hasAcctParens(targetAcct);
        const baseN = normAcctKey(stripAcctParens(targetAcct));
        const mappedN = mappedTargetAcct ? normAcctKey(mappedTargetAcct) : "";
        const mappedHasParens = hasAcctParens(mappedTargetAcct);
        const mappedBaseN = mappedTargetAcct ? normAcctKey(stripAcctParens(mappedTargetAcct)) : "";
        const entryMatches = postEntriesList.filter((e) => {
          const entryHasParens = hasAcctParens(e.nick || "");
          if (e.normNick && (e.normNick === targetN || (mappedN && e.normNick === mappedN))) return true;
          const fallbackBaseNorm = e.baseNormNick || (e.nick ? normAcctKey(stripAcctParens(e.nick)) : "");
          const candidates = [e.normNick, fallbackBaseNorm].filter(Boolean);
          const matchBaseTarget = !(entryHasParens && targetHasParens) && Boolean(baseN) && candidates.some((n) => n === baseN);
          const matchBaseMapped = !(entryHasParens && mappedHasParens) && Boolean(mappedBaseN) && candidates.some((n) => n === mappedBaseN);
          return matchBaseTarget || matchBaseMapped;
        });
        const uniqueEntryUrls = Array.from(new Set(entryMatches.map((e) => e.url).filter(Boolean)));
        if (uniqueEntryUrls.length === 1 &&
            new Set(postEntriesList.filter((entry) => entry.url === uniqueEntryUrls[0] && (entry.baseNormNick || entry.normNick)).map((entry) => entry.baseNormNick || entry.normNick)).size === 1) {
          return String(uniqueEntryUrls[0]);
        }
        if (!isBatchMulti && hasNamedEntries) {
          // 单账号场景下结果页已有命名条目但均不匹配目标账号，继续走微博列表兜底核对，不误用他人链接
        }

        if (postRes.wbListFirstAcctExhausted && targetAcct === (allBatchAccountsToPost[0] || resolvedAccount) && postEntriesList.length === 0) {
          return "";
        }

        if (!bItem.taskDryRun && weiboTab?.id) {
          const __tAcctListStart = Date.now();
          const wbListUrl = "https://ai-publish-platform.weibo.com/#/wb-list";
          const curT = await chrome.tabs.get(weiboTab.id).catch(() => null);
          if (!curT) {
            await ensureWeiboTab(wbListUrl, true).catch(() => {});
            await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
            await new Promise((r) => setTimeout(r, 1200));
            wbListNeedsReload = false;
          } else if (!String(curT?.url || "").includes("#/wb-list")) {
            await chrome.tabs.update(weiboTab.id, { url: wbListUrl }).catch(() => {});
            await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
            await new Promise((r) => setTimeout(r, 1200));
            wbListNeedsReload = false;
          } else if (wbListNeedsReload) {
            if (typeof chrome.tabs?.reload === "function") {
              await chrome.tabs.reload(weiboTab.id).catch(() => {});
            } else {
              await chrome.tabs.update(weiboTab.id, { url: wbListUrl }).catch(() => {});
            }
            await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
            await new Promise((r) => setTimeout(r, 1200));
            wbListNeedsReload = false;
          }
          let lastListErr = "";
          for (let listPoll = 0; listPoll < 5; listPoll++) {
            if (listPoll > 0 && (listPoll === 2 || /状态=发布中|rows=0/.test(lastListErr)) && listPoll % 2 === 0 && typeof chrome.tabs?.reload === "function") {
              await chrome.tabs.reload(weiboTab.id).catch(() => {});
              await waitForTabLoaded(weiboTab.id, 12000, true).catch(() => {});
              await new Promise((r) => setTimeout(r, 1200));
            }
            const recovered = await executeInTabDirect(
              weiboTab.id,
              directRecoverPublishedWeiboUrl,
              [mappedTargetAcct || targetAcct, bItem.task.content],
              "MAIN",
              wbListUrl,
              false,
              null,
              45000
            ).catch(async (e) => {
              if (isTabGoneError(e)) await ensureWeiboTab(wbListUrl, true).catch(() => {});
              return { ok: false, error: e?.message || String(e) };
            });
            if (recovered && recovered.ok && recovered.postUrl) {
              if (Array.isArray(recovered.postEntries)) {
                for (const pe of recovered.postEntries) {
                  if (pe?.url && !postEntriesList.some((x) => x.url === pe.url && x.normNick === pe.normNick)) {
                    postEntriesList.push(pe);
                  }
                }
              }
              tFallbackLinkMs += Math.max(0, Date.now() - __tAcctListStart);
              return String(recovered.postUrl);
            }
            if (recovered?.error) lastListErr = recovered.error;
            await new Promise((r) => setTimeout(r, 1000));
          }
          tFallbackLinkMs += Math.max(0, Date.now() - __tAcctListStart);
          wbListNeedsReload = true;
          if (lastListErr) {
            lastBatchRecoveryDetail = lastListErr;
            appendLog(`账号 [${targetAcct || "默认"}] 微博列表核对详情: ${lastListErr}`, "warn");
          }
        }
        return "";
      };

      const preparedOnly = postRes.preparedOnly === true;
      const batchUrlFailures = [];
      for (let bIdx = 0; bIdx < batchItems.length; bIdx++) {
        const bItem = batchItems[bIdx];
        const bTask = bItem.task;
        const bAccounts = Array.isArray(bItem.resolvedAccounts) && bItem.resolvedAccounts.length > 0
          ? bItem.resolvedAccounts
          : [bItem.resolvedAccount];
        const bResolvedAccount = bItem.resolvedAccount;
        const bDocName = bItem.taskDocName;
        const bDocUrl = bItem.taskDocUrl;
        const bSheetId = bItem.taskSheetId;
        const bDryRun = bItem.taskDryRun;
        const isScatter = Boolean(bTask.scatterPublish || postRes.scatterPublish || postRes.skipLinkExtraction);
        const skipLinkExtraction = preparedOnly || isScatter;
        const scheduled = !!(bTask.fromSchedule || (bTask.id && String(bTask.id).startsWith("sched_")));

        const resolvedEntriesForRow = [];
        for (let aIdx = 0; aIdx < bAccounts.length; aIdx++) {
          const targetAcct = bAccounts[aIdx];
          const pendingId = bItem.pendingIdByAccount?.[targetAcct] || (bAccounts.length === 1 ? pendingIds[bIdx] : "");
          const acctPrevReceipt = bItem.previousReceiptsByAccount?.[targetAcct] || (bAccounts.length === 1 ? bItem.previousReceipt : null);
          const candidateUrl = skipLinkExtraction ? "" : await resolveUrlForBatchAccount(bItem, targetAcct);
          const candidateUrlKey = candidateUrl ? canonicalWeiboUrlKey(candidateUrl) : "";
          const acctUrl = isBatchMulti && candidateUrlKey && usedBatchUrls.has(candidateUrlKey) ? "" : candidateUrl;
          if (acctUrl) usedBatchUrls.add(canonicalWeiboUrlKey(acctUrl));
          if (!bDryRun && !skipLinkExtraction && (!acctUrl || !isPipelinePostUrl(acctUrl))) {
            // 已提交但未取得回执，持久记录并在处理其他成员后统一报错。
            batchUrlFailures.push(`${targetAcct || "默认"}(第${bTask.row}行)`);
            const missingReceiptErr = "已提交但缺少回执，请人工核对，禁止自动重发";
            const pending = { id: `led_${Date.now()}_${bIdx}_${aIdx}_${Math.random().toString(36).substring(2, 6)}`,
              timestamp: Date.now(), docName: bDocName, docUrl: bDocUrl, row: bTask.row,
              targetCell: bTask.targetCell, targetSheetId: bSheetId, account: bTask.account,
              resolvedAccount: targetAcct, fullContent: bTask.content, contentSummary: bTask.content.substring(0, 45),
              writeSnapshot: bTask.writeSnapshot,
              scheduleId: scheduled ? bTask.id : "",
              trigger: scheduled ? "定时触发" : "即时同步",
              postUrl: "", mode: "真实发布", submittedWithoutReceipt: true,
              writeBackOk: false, writeBackError: missingReceiptErr };
            await withScheduleMutation(async () => {
              const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
              if (!pendingId) {
                await chrome.storage.local.set({ publishLedger: [pending, ...publishLedger], __unwrittenReceipts__: [pending, ...__unwrittenReceipts__] });
                return;
              }
              const patchPending = (arr) => arr.map((item) => item.id === pendingId
                ? { ...item, timestamp: Date.now(), writeBackError: missingReceiptErr, submittedWithoutReceipt: true }
                : item);
              await chrome.storage.local.set({
                publishLedger: patchPending(publishLedger),
                __unwrittenReceipts__: patchPending(__unwrittenReceipts__),
              });
            });
            chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
            if (scheduled) {
              const partialUrls = resolvedEntriesForRow.map((entry) => entry.postUrl).filter(Boolean).join("\n");
              await updateScheduledTask(bTask.id, { status: "done", submittedWithoutReceipt: true, postUrl: partialUrls, writeBackOk: false, writeBackError: missingReceiptErr });
            }
            const detailSuffix = lastBatchRecoveryDetail ? `（${lastBatchRecoveryDetail}）` : "";
            appendLog(`账号 [${targetAcct || "默认"}] 已随批次提交，但未取到博文回执链接${detailSuffix}，请人工核对补写，切勿重发`, "error");
            continue;
          }

          const ledgerItem = {
            ...(acctPrevReceipt || {}),
            id: acctPrevReceipt?.id || `led_${Date.now()}_${bIdx}_${aIdx}_${Math.random().toString(36).substring(2, 6)}`,
            scheduleId: scheduled ? bTask.id : (acctPrevReceipt?.scheduleId || ""),
            submittedWithoutReceipt: false,
            time: new Date().toLocaleString("zh-CN", { hour12: false }),
            timestamp: Date.now(),
            docName: bDocName,
            docUrl: bDocUrl,
            row: bTask.row,
            targetCell: bTask.targetCell,
            targetSheetId: bSheetId,
            account: bTask.account,
            resolvedAccount: targetAcct,
            contentSummary: bTask.content.substring(0, 45),
            fullContent: bTask.content,
            repostUrl: String(bTask.repostUrl || "").trim(),
            writeSnapshot: bTask.writeSnapshot,
            postUrl: acctUrl,
            mode: bDryRun ? "安全演练" : preparedOnly ? "投票草稿" : isScatter ? "散列发布" : "真实发布",
            preparedOnly,
            scatterPublish: isScatter,
            dryRun: bDryRun,
            trigger: bTask.fromSchedule ? "定时触发" : "即时同步",
            imageCount: postRes.imageCount || 0,
            writeBackOk: false,
          };
          // 回执必须先落盘；回写故障不能使已发博任务重新进入可发送状态。
          await withScheduleMutation(async () => {
            const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
            if (pendingId) activePendingSubmissionIds.delete(pendingId);
            const replacesReceipt = (item) => item.id === ledgerItem.id || (acctPrevReceipt && !acctPrevReceipt.id &&
              item.mode === "真实发布" && item.postUrl === acctPrevReceipt.postUrl && item.docUrl === bDocUrl &&
              item.targetCell === bTask.targetCell && item.targetSheetId === bSheetId &&
              item.resolvedAccount === targetAcct && item.fullContent === bTask.content);
            const nextLedger = [ledgerItem, ...publishLedger.filter((item) => (!pendingId || item.id !== pendingId) && !replacesReceipt(item))];
            const evictedUnwritten = nextLedger.slice(500).filter((item) => item.mode === "真实发布" && (item.submittedWithoutReceipt || (item.postUrl && !item.writeBackOk)));
            const seenUnwrittenIds = new Set();
            const unwritten = [...evictedUnwritten, ...__unwrittenReceipts__.filter((item) => (!pendingId || item.id !== pendingId) && !replacesReceipt(item))]
              .filter((item) => {
                if (!item) return false;
                if (!item.id) return true;
                if (seenUnwrittenIds.has(item.id)) return false;
                seenUnwrittenIds.add(item.id);
                return true;
              });
            await chrome.storage.local.set({
              publishLedger: nextLedger.slice(0, 500),
              __unwrittenReceipts__: unwritten,
            });
          });
          resolvedEntriesForRow.push({ targetAcct, postUrl: acctUrl, ledgerItem, fromPrevReceipt: Boolean(acctPrevReceipt) });
        }

        if (resolvedEntriesForRow.length === 0) {
          continue;
        }

        const combinedPostUrl = resolvedEntriesForRow.map((entry) => entry.postUrl).filter(Boolean).join("\n");
        const postUrl = combinedPostUrl || resolvedEntriesForRow[0].postUrl || "";
        const allAccountsResolvedForRow = resolvedEntriesForRow.length === bAccounts.length;
        const needsDocWriteBack = Boolean(
          !bDryRun && !skipLinkExtraction && allAccountsResolvedForRow && bTask.targetCell && bTask.targetCell !== "-" && combinedPostUrl
        );
        const resolvedLedgerIds = new Set(resolvedEntriesForRow.map((e) => e.ledgerItem.id));
        const resolvedAcctSet = new Set(resolvedEntriesForRow.map((e) => e.targetAcct));

        if (scheduled && allAccountsResolvedForRow) {
          const receipt = {
            status: "done",
            postUrl,
            dryRun: bDryRun,
            preparedOnly,
            scatterPublish: isScatter,
            submittedWithoutReceipt: false,
            queuedImmediate: false,
            error: "",
            writeBackOk: false,
            writeBackPending: Boolean(needsDocWriteBack && useAsyncWriteBack),
            writeBackError: "",
            completedAt: Date.now(),
            writeSnapshot: bTask.writeSnapshot,
          };
          await updateScheduledTask(bTask.id, receipt);
        } else if (scheduled && combinedPostUrl) {
          await updateScheduledTask(bTask.id, { postUrl: combinedPostUrl });
        }

        let writeBackOk = false;
        let writeBackError = "";
        const writeBackPending = Boolean(needsDocWriteBack && useAsyncWriteBack);

        if (needsDocWriteBack && useAsyncWriteBack) {
          await withScheduleMutation(async () => {
            const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
            const markPending = (item) => (resolvedLedgerIds.has(item.id) ? { ...item, writeBackPending: true, writeBackError: "" } : item);
            await chrome.storage.local.set({
              publishLedger: publishLedger.map(markPending),
              __unwrittenReceipts__: __unwrittenReceipts__.map(markPending),
            });
          });
          if (scheduled && allAccountsResolvedForRow) {
            chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
          }
          chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
          chrome.runtime.sendMessage({
            action: "TASK_ITEM_COMPLETED",
            payload: {
              row: bTask.row,
              targetCell: bTask.targetCell,
              postUrl,
              docId: bTask.docId,
              docUrl: bDocUrl,
              targetSheetId: bSheetId,
              dryRun: bDryRun,
              preparedOnly,
              writeBackOk: false,
              writeBackPending: true,
              writeBackError: "",
              manualImagesRequired: !!postRes.manualImagesRequired,
            },
          }).catch(() => {});
          queuedWriteBacks++;
          appendLog(`[${bDocName}] 单元格 ${bTask.targetCell} 已转入后台异步回写队列，继续执行后续发布任务`, "info");
          enqueueAsyncWriteBack({
            bDocName,
            bDocUrl,
            bSheetId,
            bTask: {
              id: bTask.id,
              row: bTask.row,
              docId: bTask.docId,
              targetCell: bTask.targetCell,
              content: bTask.content,
              writeSnapshot: bTask.writeSnapshot,
            },
            combinedPostUrl,
            postUrl,
            bDryRun,
            preparedOnly,
            scheduled,
            allAccountsResolvedForRow,
            resolvedLedgerIds: Array.from(resolvedLedgerIds),
            resolvedAccts: Array.from(resolvedAcctSet),
            resolvedEntryCount: resolvedEntriesForRow.length,
            preferredDocTab: currentDocTab?.id ? { id: currentDocTab.id, url: currentDocTab.url } : null,
            manualImagesRequired: !!postRes.manualImagesRequired,
          });
        } else {
          if (needsDocWriteBack) {
            const wbOutcome = await executeSingleRowWriteBack({
              bDocName,
              bDocUrl,
              bSheetId,
              bTask,
              combinedPostUrl,
              postUrl,
              bDryRun,
              preparedOnly,
              scheduled,
              allAccountsResolvedForRow,
              resolvedLedgerIds: Array.from(resolvedLedgerIds),
              resolvedAccts: Array.from(resolvedAcctSet),
              resolvedEntryCount: resolvedEntriesForRow.length,
              preferredDocTab: currentDocTab,
              asyncMode: false,
              onProgress: () => updateProgress(`回写 [${bDocName}] 单元格 ${bTask.targetCell}...`, pct),
              onResolvedDocTab: (nextTab) => {
                if (nextTab?.id) currentDocTab = nextTab;
                if (!isDingTalkDocUrl(bDocUrl) && currentDocTab?.id && bDocUrl) {
                  verifySession.freshDocs.set(`${bDocUrl.split("#")[0]}|${bSheetId || ""}`, { tabId: currentDocTab.id, ts: Date.now() });
                }
              },
              manualImagesRequired: !!postRes.manualImagesRequired,
            });
            writeBackOk = wbOutcome.writeBackOk;
            writeBackError = wbOutcome.writeBackError;
            if (writeBackOk) writtenBackCount++;
          } else {
            if (scheduled && allAccountsResolvedForRow) {
              await updateScheduledTask(bTask.id, { writeBackOk, writeBackError, writeBackPending: false });
              chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
            }
            await withScheduleMutation(async () => {
              const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
              const nextLedger = publishLedger.map((item) =>
                resolvedLedgerIds.has(item.id) ? { ...item, writeBackOk, writeBackError, writeBackPending: false } : item
              );
              const nextUnwritten = __unwrittenReceipts__.map((item) =>
                resolvedLedgerIds.has(item.id) ? { ...item, writeBackOk, writeBackError, writeBackPending: false } : item
              );
              await chrome.storage.local.set({ publishLedger: nextLedger, __unwrittenReceipts__: nextUnwritten });
            });
            chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
            chrome.runtime.sendMessage({
              action: "TASK_ITEM_COMPLETED",
              payload: {
                row: bTask.row,
                targetCell: bTask.targetCell,
                postUrl,
                docId: bTask.docId,
                docUrl: bDocUrl,
                targetSheetId: bSheetId,
                dryRun: bDryRun,
                preparedOnly,
                writeBackOk,
                writeBackPending: false,
                writeBackError,
                manualImagesRequired: !!postRes.manualImagesRequired,
              },
            }).catch(() => {});
          }
        }
        if (preparedOnly) {
          preparedCount++;
          const imgNote = postRes.manualImagesRequired
            ? `（含 ${postRes.imageCount || bTask.imgUrls?.length || 0} 张配图需人工补传）`
            : "";
          const warnNote = postRes.deadlineWarning ? ` ⚠️ ${postRes.deadlineWarning}` : "";
          appendLog(`[${bDocName}] 第 ${bTask.row} 行投票已装配${imgNote}，等待人工核对并发送，未发布或写回${warnNote}`, postRes.deadlineWarning ? "warn" : "success");
          if (i + batchItems.length < total) {
            weiboTab = await chrome.tabs.create({ url: tasks[i + batchItems.length].poll ? weiboHomeUrl : platformUrl, active: true });
            job.tabId = weiboTab.id;
          }
        } else if (bDryRun) {
          rehearsedCount++;
          appendLog(`[${bDocName}] 第 ${bTask.row} 行 (${bResolvedAccount || "默认"}) 演练完成，未发布或写回`, "success");
        } else {
          publishedCount++;
          for (const entry of resolvedEntriesForRow) {
            if (isScatter) {
              appendLog(`[${bDocName}] 第 ${bTask.row} 行 (${entry.targetAcct || "默认"}) 已按【散列发布】提交（无需取链回写）`, "success");
            } else {
              appendLog(`[${bDocName}] 第 ${bTask.row} 行 (${entry.targetAcct || "默认"}) 已发布: ${entry.postUrl}`, "success");
            }
            if (entry.postUrl && !entry.fromPrevReceipt && typeof maybeEnqueueAutoPinForPublishedPost === "function") {
              maybeEnqueueAutoPinForPublishedPost({
                postUrl: entry.postUrl,
                content: bTask.content,
                account: String(postRes?.resolvedAccountMap?.[entry.targetAcct] || entry.targetAcct || bTask.account || "").trim(),
                isVote: Boolean(bTask.poll && Array.isArray(bTask.poll.options) && bTask.poll.options.length >= 2),
              }).catch((err) => appendLog(`[话题置顶] 自动入队异常: ${err.message}`, "warn"));
            }
          }
          // 快捷直发散列发布：只要有任意 1 条真实博文发布成功，立即清理草稿内容并广播清空编辑框（保留已选账号）
          if (
            !quickPostEarlyCleared &&
            bTask.docId === "quick_post" &&
            (isScatter || config.clearQuickPostOnFirstSuccess)
          ) {
            quickPostEarlyCleared = true;
            await clearQuickPostDraftContentIfMatches(bTask.content, bTask.repostUrl || "");
            chrome.runtime.sendMessage({
              action: "QUICK_POST_DRAFT_CLEARED",
              payload: {
                content: String(bTask.content || ""),
                repostUrl: String(bTask.repostUrl || ""),
                scatterPublish: Boolean(isScatter),
              },
            }).catch(() => {});
          }
        }

        successCount++;
      }

      if (!isPoll && !previousReceipt) {
        try {
          const fmtSec = (ms) => `${(Math.max(0, Number(ms) || 0) / 1000).toFixed(1)}s`;
          const pt = postRes?.timings;
          const tParts = [];
          if (tImgFetchMs >= 50) tParts.push(`拉图 ${fmtSec(tImgFetchMs)}`);
          if (tVerifyMs >= 50) tParts.push(`复核 ${fmtSec(tVerifyMs)}`);
          tParts.push(`备页/重载 ${fmtSec(tPagePrepMs)}`);
          if (pt) {
            if (pt.waitEditorMs >= 100) tParts.push(`等编辑框 ${fmtSec(pt.waitEditorMs)}`);
            tParts.push(`选号 ${fmtSec(pt.selectAcctMs)}${pt.scannedTabs ? `(切${pt.scannedTabs}Tab)` : ""}`);
            if (pt.fillImgMs >= 100) tParts.push(`填文/传图 ${fmtSec(pt.fillImgMs)}`);
            tParts.push(`弹窗取链 ${fmtSec(pt.pollLinkMs)}${pt.pollRounds ? `(${pt.pollRounds}轮)` : ""}`);
            if (pt.closeModalMs >= 50) tParts.push(`关弹窗 ${fmtSec(pt.closeModalMs)}`);
          } else {
            tParts.push(`发博脚本 ${fmtSec(tPostInjectMs)}`);
          }
          if (tFallbackLinkMs >= 50) tParts.push(`兜底取链 ${fmtSec(tFallbackLinkMs)}`);
          tParts.push(`合计 ${fmtSec(Date.now() - batchWallStart)}`);
          appendLog(`[耗时诊断] ${tParts.join(" | ")}`, "info");
        } catch (_) {}
      }

      if (batchUrlFailures.length > 0) {
        deferredBatchFailures.push(...batchUrlFailures);
      }

      i += batchItems.length - 1;
      if (i + 1 < total) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    if (deferredBatchFailures.length > 0) {
      throw new Error(`批次内账号 [${deferredBatchFailures.join("、")}] 已提交但未取到有效博文回执链接，台账已保存，请人工核对补写，切勿重发`);
    }
    if (deferredPreflightFailures.length > 0) {
      throw new Error(deferredPreflightFailures.length === 1 ? deferredPreflightFailures[0] : deferredPreflightFailures.join("；"));
    }

    updateProgress("全部任务处理完成", 100);
    const asyncWbNote = queuedWriteBacks > 0 ? `，后台异步回写中 ${queuedWriteBacks} 条` : "";
    appendLog(`完成：已发布 ${publishedCount} 条，演练 ${rehearsedCount} 条，投票草稿 ${preparedCount} 条，已验证回写 ${writtenBackCount} 条${asyncWbNote}`, "success");

    const summary = { total, processed: successCount, published: publishedCount, rehearsed: rehearsedCount,
      prepared: preparedCount, writtenBack: writtenBackCount, queuedWriteBacks, dryRun };
    state.lastSummary = summary;
    return summary;
  } catch (err) {
    if (contentLockOwned && !contentSubmitted) {
      const keysToRelease = contentLockKeys.length > 0 ? contentLockKeys : (contentLockKey ? [contentLockKey] : []);
      for (const k of keysToRelease) {
        await releasePublishTaskLock(k).catch((releaseErr) => console.warn("释放发博锁失败:", releaseErr));
      }
    }
    appendLog(`❌ 执行失败: ${err.message}`, "error");
    updateProgress(`中断: ${err.message}`, state.percentage);
    throw err;
  } finally {
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    if (heldAwakeTabId) {
      await releaseBackgroundTab(heldAwakeTabId).catch(() => {});
      heldAwakeTabId = null;
    }
    // 自动清理后台静默独立发博窗口与本次静默新建的发博标签页，确保用户浏览器洁净无残留
    if (runnerWin && runnerWin.id) {
      try {
        await chrome.windows.remove(runnerWin.id);
        appendLog("已自动关闭后台静默发博窗口", "info");
      } catch (_) {}
    }
    if (createdSilentWeiboTabIds.size > 0 && chrome.tabs && typeof chrome.tabs.remove === "function") {
      for (const tabId of createdSilentWeiboTabIds) {
        await chrome.tabs.remove(tabId).catch(() => {});
      }
      appendLog("已自动关闭本次静默新建的发博标签页", "info");
    }
    if (managedSilentWeiboTabId) {
      const silentTabId = resolveLiveTabId(managedSilentWeiboTabId);
      if (chrome?.tabs?.update) {
        await chrome.tabs.update(silentTabId, { autoDiscardable: true }).catch(() => {});
      }
      await scheduleIdleSilentWeiboTabCleanup(silentTabId).catch(() => {});
    }
    if (verifySession.tempTabs.size > 0) {
      for (const tempId of verifySession.tempTabs.values()) {
        const rmId = resolveLiveTabId(tempId);
        ephemeralDocTabIds.delete(tempId);
        ephemeralDocTabIds.delete(rmId);
        if (chrome.tabs && typeof chrome.tabs.remove === "function") {
          await chrome.tabs.remove(rmId).catch(() => {});
        }
      }
      verifySession.tempTabs.clear();
    }
    // 流水线结束后，尚存的待核对记录转为可人工补录/解除状态。
    activePendingSubmissionIds.clear();
    state.isRunning = false;
    activeJob = null;
    if (ownReservation && pipelineReservation === ownReservation) {
      pipelineReservation = null;
    }
    updateProgress(state.stage, state.percentage);
  }
}

// ─────────────────────────────────────────────────────────────
// chrome.alarms 定时触发器 (精准闹钟 + 30秒心跳巡检 + 串行互斥排队)
// ─────────────────────────────────────────────────────────────
const HEARTBEAT_ALARM_NAME = "__schedule_heartbeat__";
let isScheduleSweepRunning = false;

function ensureScheduleHeartbeat() {
  try {
    chrome.alarms.get(HEARTBEAT_ALARM_NAME, (existing) => {
      if (chrome.runtime.lastError) {
        console.warn("alarms.get error:", chrome.runtime.lastError);
      }
      if (!existing) {
        // 严格遵守 Chrome 官方 MV3 最低合法间隔 1 分钟，确保全版本 Chrome 100% 注册成功不被拒！
        chrome.alarms.create(HEARTBEAT_ALARM_NAME, { periodInMinutes: 1 });
      }
    });
  } catch (e) {
    console.warn("ensureScheduleHeartbeat error:", e);
  }
}

const SCHEDULE_DONE_TTL_MS = 12 * 60 * 60 * 1000;
const LEDGER_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const SCANNED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAINTENANCE_ALARM_NAME = "wb_maintenance_cleanup";

function ensureMaintenanceAlarm() {
  try {
    chrome.alarms.get(MAINTENANCE_ALARM_NAME, (existing) => {
      if (chrome.runtime.lastError) return;
      if (!existing) {
        chrome.alarms.create(MAINTENANCE_ALARM_NAME, { periodInMinutes: 360 });
      }
    });
  } catch (e) {
    console.warn("ensureMaintenanceAlarm error:", e);
  }
}

function pruneExpiredLedgerItems(ledger, now = Date.now()) {
  if (!Array.isArray(ledger) || ledger.length === 0) return { ledger: [], removed: 0 };
  let removed = 0;
  const kept = ledger.filter((item) => {
    if (!item) return false;
    const isPendingReceipt = item.mode === "真实发布" && (item.submittedWithoutReceipt || (item.postUrl && !item.writeBackOk));
    if (isPendingReceipt) return true;
    const ts = Number(item.timestamp || 0);
    if (ts > 0 && now - ts >= LEDGER_RETENTION_MS) {
      removed += 1;
      return false;
    }
    return true;
  });
  return { ledger: kept, removed };
}

async function pruneOrphanLocalImages(now = Date.now()) {
  try {
    const stored = await chrome.storage.local.get([
      LOCAL_IMG_INDEX_KEY,
      "cachedParsedTasks",
      "cachedParsedSharedImages",
      "quickPostDraft",
      "scheduledTasks",
      "cachedScannedTasks",
    ]);
    const indexEntries = Array.isArray(stored?.[LOCAL_IMG_INDEX_KEY]) ? stored[LOCAL_IMG_INDEX_KEY] : [];
    if (!indexEntries.length) return 0;

    const referencedIds = new Set();
    const collectFromTaskList = (list) => {
      if (!Array.isArray(list)) return;
      for (const task of list) {
        if (!task || !Array.isArray(task.imgUrls)) continue;
        for (const u of task.imgUrls) {
          const id = extractLocalImgId(u);
          if (id) referencedIds.add(id);
        }
      }
    };
    collectFromTaskList(stored?.cachedParsedTasks);
    collectFromTaskList(stored?.scheduledTasks);
    collectFromTaskList(stored?.cachedScannedTasks);
    if (Array.isArray(stored?.cachedParsedSharedImages)) {
      for (const item of stored.cachedParsedSharedImages) {
        const id = extractLocalImgId(typeof item === "string" ? item : item?.url);
        if (id) referencedIds.add(id);
      }
    }
    if (Array.isArray(stored?.quickPostDraft?.imgUrls)) {
      for (const item of stored.quickPostDraft.imgUrls) {
        const id = extractLocalImgId(typeof item === "string" ? item : item?.url);
        if (id) referencedIds.add(id);
      }
    }

    const keptIndex = [];
    const keysToRemove = [];
    for (const entry of indexEntries) {
      const id = String(entry?.id || "").trim();
      if (!id) continue;
      const ageMs = now - Number(entry?.createdAt || 0);
      if (!referencedIds.has(id) && ageMs >= LOCAL_IMG_ORPHAN_TTL_MS) {
        keysToRemove.push(LOCAL_IMG_STORAGE_PREFIX + id);
      } else {
        keptIndex.push(entry);
      }
    }

    if (keysToRemove.length > 0) {
      if (typeof chrome.storage.local.remove === "function") {
        await chrome.storage.local.remove(keysToRemove).catch(() => {});
      }
      await chrome.storage.local.set({ [LOCAL_IMG_INDEX_KEY]: keptIndex }).catch(() => {});
    }
    return keysToRemove.length;
  } catch (err) {
    console.warn("pruneOrphanLocalImages failed:", err);
    return 0;
  }
}

async function cleanupMaintenanceStorage(now = Date.now()) {
  const ledgerRemoved = await withScheduleMutation(async () => {
    const { publishLedger = [] } = await chrome.storage.local.get(["publishLedger"]);
    const res = pruneExpiredLedgerItems(publishLedger, now);
    if (res.removed > 0) {
      await chrome.storage.local.set({ publishLedger: res.ledger });
    }
    return res.removed;
  });

  let cacheCleared = 0;
  const { cachedScannedTasks = [], cachedScannedAt = 0 } = await chrome.storage.local.get(["cachedScannedTasks", "cachedScannedAt"]);
  if (Number(cachedScannedAt) > 0 && now - Number(cachedScannedAt) >= SCANNED_CACHE_TTL_MS && Array.isArray(cachedScannedTasks) && cachedScannedTasks.length > 0) {
    cacheCleared = cachedScannedTasks.length;
    await chrome.storage.local.set({ cachedScannedTasks: [], cachedScannedAt: 0 });
  }

  await withPublishClaim(async () => {
    const { __publishClaims__ = {} } = await chrome.storage.local.get(["__publishClaims__"]);
    const nextClaims = { ...__publishClaims__ };
    let changed = false;
    for (const k of Object.keys(nextClaims)) {
      if (now - nextClaims[k] > 15 * 60 * 1000) {
        delete nextClaims[k];
        changed = true;
      }
    }
    if (changed) {
      await chrome.storage.local.set({ __publishClaims__: nextClaims });
    }
  });

  let topicPinRemoved = 0;
  if (typeof cleanupExpiredTopicPinTasks === "function") {
    topicPinRemoved = await cleanupExpiredTopicPinTasks(now).catch(() => 0);
  }

  let errorLogRemoved = 0;
  errorLogMutationQueue = errorLogMutationQueue.then(async () => {
    const stored = await chrome.storage.local.get(["errorLogs"]).catch(() => ({}));
    const current = Array.isArray(stored?.errorLogs) ? stored.errorLogs : [];
    const pruned = pruneErrorLogs(current, now);
    errorLogRemoved = Math.max(0, current.length - pruned.length);
    if (errorLogRemoved > 0) {
      errorLogsCache = pruned;
      await chrome.storage.local.set({ errorLogs: pruned });
    }
  }).catch(() => {});
  await errorLogMutationQueue;

  const localImagesRemoved = await pruneOrphanLocalImages(now);

  let parsedDraftCleared = 0;
  const { cachedParsedTasks = [], cachedParsedSharedImages = [], cachedParsedAt = 0 } = await chrome.storage.local.get([
    "cachedParsedTasks", "cachedParsedSharedImages", "cachedParsedAt",
  ]);
  if (
    Number(cachedParsedAt) > 0 &&
    now - Number(cachedParsedAt) >= 7 * 24 * 60 * 60 * 1000 &&
    ((Array.isArray(cachedParsedTasks) && cachedParsedTasks.length > 0) ||
      (Array.isArray(cachedParsedSharedImages) && cachedParsedSharedImages.length > 0))
  ) {
    parsedDraftCleared = Array.isArray(cachedParsedTasks) ? cachedParsedTasks.length : 1;
    await chrome.storage.local.set({
      cachedParsedTasks: [],
      cachedParsedSharedImages: [],
      cachedParsedInput: "",
      cachedParsedAt: 0,
    }).catch(() => {});
  }

  const parts = [];
  if (ledgerRemoved > 0) parts.push(`发博记录 ${ledgerRemoved} 条（超3天）`);
  if (topicPinRemoved > 0) parts.push(`话题置顶 ${topicPinRemoved} 条（超1天）`);
  if (cacheCleared > 0) parts.push(`扫描缓存 ${cacheCleared} 条（超24小时）`);
  if (parsedDraftCleared > 0) parts.push(`过期解析草稿 ${parsedDraftCleared} 条（超7天）`);
  if (errorLogRemoved > 0) parts.push(`异常日志 ${errorLogRemoved} 条（超7天）`);
  if (localImagesRemoved > 0) parts.push(`过期本地配图 ${localImagesRemoved} 张（超24小时）`);
  if (parts.length > 0) {
    appendLog(`定时维护清理：已自动清除 ${parts.join("、")}`, "info");
  }
  return { ledgerRemoved, topicPinRemoved, cacheCleared, parsedDraftCleared, errorLogRemoved, localImagesRemoved };
}

function pruneExpiredDoneSchedules(tasks, now = Date.now()) {
  if (!Array.isArray(tasks) || tasks.length === 0) return { tasks: [], removed: 0 };
  let removed = 0;
  const kept = tasks.filter((task) => {
    if (!task) return true;
    // 正在发布中、待核对或待补写的记录保留，避免自动清理后丢失人工处理入口（账本中仍有防重证据）。
    if (task.status === "firing") return true;
    if (task.submittedWithoutReceipt || (task.postUrl && !task.writeBackOk)) return true;
    const refAt = Number(task.completedAt || task.resolvedAt || task.firingAt || task.fireAtTimestamp || task.createdAt || 0);
    if (refAt > 0 && now - refAt >= SCHEDULE_DONE_TTL_MS) {
      removed += 1;
      return false;
    }
    return true;
  });
  return { tasks: kept, removed };
}

async function cleanupExpiredDoneSchedules(now = Date.now()) {
  const removed = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const res = pruneExpiredDoneSchedules(scheduledTasks, now);
    if (res.removed > 0) {
      await chrome.storage.local.set({ scheduledTasks: res.tasks });
    }
    return res.removed;
  });
  if (removed > 0) {
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    appendLog(`定时队列自动清理：已清除 ${removed} 条超过 12 小时的已发布记录`, "info");
  }
  return removed;
}

async function rearmPendingSchedules() {
  try {
    await stateReady;
    let recoveredOrphanFiring = false;
    if (!state.isRunning && !pipelineReservation && !activeJob && pipelineQueue.length === 0) {
      await withScheduleMutation(async () => {
        if (state.isRunning || pipelineReservation || activeJob || pipelineQueue.length > 0) return;
        const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
        if (scheduledTasks.some((t) => t && (t.status === "firing" || t.queuedImmediate))) {
          const cleaned = scheduledTasks.map((t) => {
            if (!t) return t;
            if (t.status === "firing") {
              return { ...t, status: "error", queuedImmediate: false, error: "扩展已重载或上次执行中断，请核对已发博文，避免重复发布" };
            }
            if (t.queuedImmediate) {
              return { ...t, queuedImmediate: false };
            }
            return t;
          });
          await chrome.storage.local.set({ scheduledTasks: cleaned });
          recoveredOrphanFiring = true;
        }
      });
      if (recoveredOrphanFiring) {
        chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
      }
    }
    await cleanupExpiredDoneSchedules().catch(() => {});
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const pending = scheduledTasks.filter((t) => t && t.status === "pending" && Number.isFinite(t.fireAtTimestamp));
    for (const task of pending) {
      await armSchedule(task);
    }
    if (pending.some((t) => t.fireAtTimestamp <= Date.now())) {
      sweepAndRunDueSchedules("rearm").catch((error) => appendLog(`重启补扫定时任务失败: ${error.message}`, "error"));
    }
  } catch (e) {
    console.warn("rearmPendingSchedules error:", e);
  }
}

ensureScheduleHeartbeat();
ensureMaintenanceAlarm();
chrome.runtime.onInstalled.addListener(() => {
  ensureScheduleHeartbeat();
  ensureMaintenanceAlarm();
  rearmPendingSchedules();
  cleanupMaintenanceStorage().catch(() => {});
  if (typeof ensureTopicPinAlarms === "function") {
    ensureTopicPinAlarms({ recoverRunningTasks: true }).catch(() => {});
  }
});
chrome.runtime.onStartup.addListener(() => {
  ensureScheduleHeartbeat();
  ensureMaintenanceAlarm();
  rearmPendingSchedules();
  cleanupMaintenanceStorage().catch(() => {});
  if (typeof ensureTopicPinAlarms === "function") {
    ensureTopicPinAlarms({ recoverRunningTasks: true }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────
// 持久化原子发布认领锁 (100% 对齐原系统 server.py:13520 _claim_doc_publish_task)
// 即使 ServiceWorker 休眠重启或并发多闹钟到达，物理级阻断同一任务的重复发射！
// ─────────────────────────────────────────────────────────────
let publishClaimQueue = Promise.resolve();
function withPublishClaim(operation) {
  const run = publishClaimQueue.then(operation, operation);
  publishClaimQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function claimPublishTaskLock(lockKey, ttlMs = 180000) {
  if (!lockKey) return true;
  return withPublishClaim(async () => {
    const now = Date.now();
    const { __publishClaims__ = {} } = await chrome.storage.local.get(["__publishClaims__"]);
    const claims = { ...__publishClaims__ };

    for (const k of Object.keys(claims)) {
      if (now - claims[k] > 15 * 60 * 1000) {
        delete claims[k];
      }
    }

    if (claims[lockKey] && now - claims[lockKey] < ttlMs) {
      return false;
    }

    claims[lockKey] = now;
    await chrome.storage.local.set({ __publishClaims__: claims });
    return true;
  });
}

async function releasePublishTaskLock(lockKey) {
  if (!lockKey) return;
  return withPublishClaim(async () => {
    const { __publishClaims__ = {} } = await chrome.storage.local.get(["__publishClaims__"]);
    if (!Object.prototype.hasOwnProperty.call(__publishClaims__, lockKey)) return;
    const claims = { ...__publishClaims__ };
    delete claims[lockKey];
    await chrome.storage.local.set({ __publishClaims__: claims });
  });
}

async function sweepAndRunDueSchedules(triggeredAlarmName = "") {
  await stateReady;
  if (isScheduleSweepRunning) return;
  isScheduleSweepRunning = true;
  const reservation = {};
  let ranBatch = false;
  try {
    const { schedulePaused = false } = await chrome.storage.local.get(["schedulePaused"]);
    // 即使定时队列处于暂停状态，只要当前无活跃流水线，也应先恢复 MV3 休眠中断留下的孤立 firing 任务，避免永久死锁
    if (!state.isRunning && !pipelineReservation && !activeJob && pipelineQueue.length === 0) {
      let recoveredPausedFiring = false;
      await withScheduleMutation(async () => {
        if (state.isRunning || pipelineReservation || activeJob || pipelineQueue.length > 0) return;
        const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
        if (scheduledTasks.some((t) => t && (t.status === "firing" || t.queuedImmediate))) {
          const cleaned = scheduledTasks.map((t) => {
            if (!t) return t;
            if (t.status === "firing") {
              return { ...t, status: "error", queuedImmediate: false, error: "上次执行已中断，请先核对已发博文，避免重复发布" };
            }
            if (t.queuedImmediate) return { ...t, queuedImmediate: false };
            return t;
          });
          await chrome.storage.local.set({ scheduledTasks: cleaned });
          recoveredPausedFiring = true;
        }
      });
      if (recoveredPausedFiring) {
        chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
      }
    }
    if (schedulePaused || state.isRunning || pipelineReservation || pipelineQueueDraining || pipelineQueue.length > 0) return;
    pipelineReservation = reservation;
    const { dryRun: globalDryRun, silentMode } = await chrome.storage.local.get(["dryRun", "silentMode"]);
    const claimedBatch = await withScheduleMutation(async () => {
      const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
      const now = Date.now();
      const due = [];
      const updated = [];
      for (const task of scheduledTasks) {
        if (task.status === "firing" && ((!state.isRunning && !activeJob) || !task.firingAt || now - task.firingAt > 10 * 60 * 1000)) {
          updated.push({ ...task, status: "error", queuedImmediate: false, error: "上次执行已中断，请先核对已发博文，避免重复发布" });
        } else if (task.status === "pending" && !task.queuedImmediate && Number.isFinite(task.fireAtTimestamp) && task.fireAtTimestamp <= now) {
          const claimed = await claimPublishTaskLock(`sched::${task.id}`, 10 * 60 * 1000);
          if (claimed) {
            const effectiveDryRun = typeof task.dryRun === "boolean" ? task.dryRun : globalDryRun !== false;
            const item = { ...task, status: "firing", queuedImmediate: false, firingAt: now, fromSchedule: true, dryRun: effectiveDryRun };
            updated.push(item);
            due.push(item);
            await chrome.alarms.clear(task.id);
          } else updated.push(task);
        } else updated.push(task);
      }
      await chrome.storage.local.set({ scheduledTasks: updated });
      return due.sort((a, b) => a.fireAtTimestamp - b.fireAtTimestamp);
    });
    if (!claimedBatch.length) return;
    ranBatch = true;
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    appendLog(`定时调度：开始依次执行 ${claimedBatch.length} 条到期任务`, "info");
    let error = "未完成全部发布流程，请检查运行日志";
    const startedScheduleIds = new Set();
    try {
      await startPipeline({ dryRun: globalDryRun !== false, useTaskDryRun: true,
        silentMode: silentMode !== false, asyncWriteBack: true, selectedTasks: claimedBatch, __startedScheduleIds: startedScheduleIds }, reservation);
    } catch (batchError) {
      error = batchError.message;
      appendLog(`定时批次执行异常: ${error}`, "error");
    } finally {
      await finalizeScheduledBatch(claimedBatch.map((task) => task.id), error, startedScheduleIds);
    }
  } finally {
    if (pipelineReservation === reservation) pipelineReservation = null;
    isScheduleSweepRunning = false;
    if (pipelineQueue.length > 0) {
      Promise.resolve().then(() => drainPipelineQueue().catch(() => {}));
    } else if (typeof ranBatch !== "undefined" && ranBatch) {
      chrome.storage.local.get(["scheduledTasks", "schedulePaused"]).then(({ scheduledTasks = [], schedulePaused = false }) => {
        if (!schedulePaused && scheduledTasks.some((t) => t && t.status === "pending" && Number.isFinite(t.fireAtTimestamp) && t.fireAtTimestamp <= Date.now())) {
          setTimeout(() => sweepAndRunDueSchedules("post_finish").catch(() => {}), 50);
        }
      }).catch(() => {});
    }
  }
}

async function finalizeScheduledBatch(taskIds, error, startedIds = null) {
  const hasStartedTracking = startedIds && typeof startedIds.has === "function" && startedIds.size > 0;
  await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    await chrome.storage.local.set({ scheduledTasks: scheduledTasks.map((task) => {
      if (!taskIds.includes(task.id) || task.status !== "firing") return task;
      const taskErr = hasStartedTracking && !startedIds.has(task.id)
        ? "前序任务异常中断，本条尚未执行（可安全重试）"
        : error;
      return { ...task, status: "error", error: taskErr };
    }) });
  });
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm?.name === "topicPinTick" && typeof processTopicPinQueue === "function") {
    await processTopicPinQueue().catch((err) => appendLog(`[话题置顶] 定时推进异常: ${err.message}`, "error"));
    return;
  }
  if (alarm?.name === "topicMonitorTick" && typeof checkWeiboMonitorOnce === "function") {
    await checkWeiboMonitorOnce()
      .then((res) => {
        if (res && res.ok === false && res.reason && !res.alreadyLogged) {
          appendLog(`[话题置顶] 巡检失败: ${res.reason}`, res.loginRequired ? "error" : "warn");
        }
      })
      .catch((err) => appendLog(`[话题置顶] 巡检异常: ${err.message}`, "error"));
    return;
  }
  if (alarm?.name === "hotsearchOcrIdleClose" && typeof closeIdleLocalOcrOffscreen === "function") {
    await closeIdleLocalOcrOffscreen().catch(() => {});
    return;
  }
  if (alarm?.name === "hotsearchBoardWatchTick" && typeof runHotsearchAutoBoardWatchOnce === "function") {
    await runHotsearchAutoBoardWatchOnce().catch((err) => appendLog(`[热搜写入] 自动抓榜异常: ${err?.message || err}`, "warn"));
    return;
  }
  if (alarm?.name === BG_TENCENT_TAB_CLEANUP_ALARM && typeof cleanupExpiredBackgroundTencentTabs === "function") {
    await cleanupExpiredBackgroundTencentTabs().catch(() => {});
    return;
  }
  if (alarm?.name === SILENT_WEIBO_TAB_CLEANUP_ALARM && typeof cleanupIdleSilentWeiboTab === "function") {
    await cleanupIdleSilentWeiboTab().catch(() => {});
    return;
  }
  if (alarm?.name === MAINTENANCE_ALARM_NAME) {
    await cleanupMaintenanceStorage().catch(() => {});
    return;
  }
  ensureScheduleHeartbeat();
  ensureMaintenanceAlarm();
  if (alarm?.name === HEARTBEAT_ALARM_NAME) {
    if (typeof ensureTopicPinAlarms === "function") {
      await ensureTopicPinAlarms({ recoverRunningTasks: true }).catch(() => {});
    }
    if (typeof syncHotsearchBoardWatchAlarm === "function") {
      syncHotsearchBoardWatchAlarm().catch(() => {});
    }
  }
  await cleanupExpiredDoneSchedules().catch(() => {});
  await sweepAndRunDueSchedules(alarm.name);
  if (alarm?.name === HEARTBEAT_ALARM_NAME) {
    autoRetryUnwrittenReceipts().catch(() => {});
    runPreSchedulePlatformLoginCheck().catch(() => {});
  }
});

const PLATFORM_AUTH_TOKEN_CACHE_KEY = "__platformAuthTokenCache__";
const PLATFORM_LOGIN_PRECHECK_STATE_KEY = "__platformLoginPrecheckState__";
const PLATFORM_PRECHECK_LOOKAHEAD_MS = 20 * 60 * 1000;
const PLATFORM_PRECHECK_INTERVAL_MS = 5 * 60 * 1000;
const PLATFORM_LOGIN_PROBE_URL = "https://ai-publish-platform.weibo.com/admin/weibo_account/property_list";
let platformLoginPrecheckRunning = false;

async function handleSyncPlatformAuthToken(payload = {}) {
  const token = String(payload?.token || "").trim();
  if (!token) return { ok: false, skipped: true };
  const now = Date.now();
  const prev = await chrome.storage.local.get([PLATFORM_AUTH_TOKEN_CACHE_KEY, PLATFORM_LOGIN_PRECHECK_STATE_KEY]).catch(() => ({}));
  const prevToken = String(prev?.[PLATFORM_AUTH_TOKEN_CACHE_KEY]?.token || "").trim();
  await chrome.storage.local.set({
    [PLATFORM_AUTH_TOKEN_CACHE_KEY]: { token, updatedAt: now },
  }).catch(() => {});
  const prevState = prev?.[PLATFORM_LOGIN_PRECHECK_STATE_KEY];
  if (prevState?.status === "expired" && token !== prevToken) {
    const nextState = { status: "ok", checkedAt: now, upcomingCount: 0, reason: "已重新登录" };
    await chrome.storage.local.set({ [PLATFORM_LOGIN_PRECHECK_STATE_KEY]: nextState }).catch(() => {});
    chrome.runtime?.sendMessage?.({ action: "PLATFORM_LOGIN_STATUS_CHANGED", state: nextState })?.catch?.(() => {});
  }
  return { ok: true };
}

async function readPlatformAuthTokenFromOpenTabs() {
  if (typeof chrome === "undefined" || typeof chrome.tabs?.query !== "function") return null;
  try {
    const tabs = await chrome.tabs.query({ url: ["https://ai-publish-platform.weibo.com/*"] });
    const liveTabs = (Array.isArray(tabs) ? tabs : []).filter((t) => t && t.id && !t.discarded && t.status === "complete");
    for (const t of liveTabs) {
      const urlStr = String(t.url || "");
      if (/(?:cas|sso|login|oauth)/i.test(urlStr) && !urlStr.includes("#/post") && !urlStr.includes("#/wb-list")) {
        return { expiredByUrl: true, reason: "中台页面已跳转至登录页" };
      }
      if (typeof chrome.scripting?.executeScript !== "function") continue;
      try {
        const res = await chrome.scripting.executeScript({
          target: { tabId: t.id },
          world: "MAIN",
          func: () => {
            try {
              const raw = window.localStorage?.getItem("user-store");
              if (!raw) return { hasStore: false, token: "" };
              const parsed = JSON.parse(raw);
              return {
                hasStore: true,
                expiredFlag: Boolean(parsed?.expired),
                token: String(parsed?.userInfo?.token || "").trim(),
              };
            } catch (_) {
              return { hasStore: false, token: "" };
            }
          },
        });
        const data = res?.[0]?.result;
        if (data?.token) {
          return { token: data.token, fromOpenTab: true };
        }
        if (data?.hasStore && !data?.token) {
          return { expiredByStore: true, reason: "中台本地登录凭证已清空" };
        }
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

async function probePlatformLoginTokenViaHttp(token) {
  if (!token || typeof fetch !== "function") return { status: "unknown", reason: "no_token_or_fetch" };
  let controller = null;
  let timer = null;
  try {
    if (typeof AbortController === "function") {
      controller = new AbortController();
      timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, 8000);
    }
    const resp = await fetch(PLATFORM_LOGIN_PROBE_URL, {
      method: "GET",
      headers: {
        Authorization: token,
        Accept: "application/json, text/plain, */*",
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp) return { status: "unknown", reason: "no_response" };
    if (resp.status === 401 || resp.status === 403) {
      return { status: "expired", reason: `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      return { status: "unknown", reason: `HTTP ${resp.status}` };
    }
    const rawText = typeof resp.text === "function" ? await resp.text() : "";
    if (!rawText || rawText[0] !== "{") {
      return { status: "unknown", reason: "non_json" };
    }
    let json = null;
    try { json = JSON.parse(rawText); } catch (_) { return { status: "unknown", reason: "bad_json" }; }
    const code = Number(json?.code);
    const msg = String(json?.msg || json?.message || "").trim();
    if (code === 200 || code === 0) {
      return { status: "ok", reason: "" };
    }
    if (code === 401 || code === 403 || /未登录|登录.*(?:失效|过期)|token.*(?:失效|过期|无效)/i.test(msg)) {
      return { status: "expired", reason: msg || `code=${code}` };
    }
    return { status: "unknown", reason: msg || `code=${code}` };
  } catch (err) {
    return { status: "unknown", reason: err?.message || String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runPreSchedulePlatformLoginCheck({ force = false, now = Date.now() } = {}) {
  if (platformLoginPrecheckRunning) {
    return { ok: true, skipped: true, reason: "busy" };
  }
  platformLoginPrecheckRunning = true;
  try {
    const stored = await chrome.storage.local.get([
      "scheduledTasks",
      "schedulePaused",
      "dryRun",
      PLATFORM_AUTH_TOKEN_CACHE_KEY,
      PLATFORM_LOGIN_PRECHECK_STATE_KEY,
    ]).catch(() => ({}));

    const schedulePaused = Boolean(stored?.schedulePaused);
    const dryRun = Boolean(stored?.dryRun);
    const tasks = Array.isArray(stored?.scheduledTasks) ? stored.scheduledTasks : [];
    const prevState = stored?.[PLATFORM_LOGIN_PRECHECK_STATE_KEY] || null;
    const upcoming = tasks
      .filter((t) =>
        t &&
        t.status === "pending" &&
        !t.dryRun &&
        Number.isFinite(Number(t.fireAtTimestamp)) &&
        Number(t.fireAtTimestamp) >= now - 60 * 1000 &&
        Number(t.fireAtTimestamp) <= now + PLATFORM_PRECHECK_LOOKAHEAD_MS
      )
      .sort((a, b) => Number(a.fireAtTimestamp) - Number(b.fireAtTimestamp));

    if (!force) {
      if (schedulePaused || dryRun) {
        return { ok: true, skipped: true, reason: "paused_or_dryrun" };
      }
      if (upcoming.length === 0) {
        if (prevState?.status === "expired" && now - Number(prevState.checkedAt || 0) > 30 * 60 * 1000) {
          await chrome.storage.local.set({
            [PLATFORM_LOGIN_PRECHECK_STATE_KEY]: { status: "unknown", checkedAt: now, upcomingCount: 0, reason: "" },
          }).catch(() => {});
        }
        return { ok: true, skipped: true, reason: "no_upcoming" };
      }
      if (now - Number(prevState?.checkedAt || 0) < PLATFORM_PRECHECK_INTERVAL_MS) {
        return { ok: true, skipped: true, reason: "cooldown" };
      }
    }

    const openInfo = await readPlatformAuthTokenFromOpenTabs();
    const cachedToken = String(stored?.[PLATFORM_AUTH_TOKEN_CACHE_KEY]?.token || "").trim();
    let probe = null;
    if (openInfo?.expiredByUrl || openInfo?.expiredByStore) {
      probe = { status: "expired", reason: openInfo.reason || "未登录" };
    } else {
      const effectiveToken = String(openInfo?.token || cachedToken || "").trim();
      if (openInfo?.token && openInfo.token !== cachedToken) {
        await chrome.storage.local.set({
          [PLATFORM_AUTH_TOKEN_CACHE_KEY]: { token: openInfo.token, updatedAt: now },
        }).catch(() => {});
      }
      if (!effectiveToken) {
        return { ok: true, status: "unknown", reason: "no_token_cached", upcomingCount: upcoming.length };
      }
      probe = await probePlatformLoginTokenViaHttp(effectiveToken);
    }

    if (probe.status === "unknown") {
      return { ok: true, status: "unknown", reason: probe.reason, upcomingCount: upcoming.length };
    }

    const nextTask = upcoming[0] || null;
    const nextState = {
      status: probe.status,
      checkedAt: now,
      upcomingCount: upcoming.length,
      nextFireAt: nextTask ? Number(nextTask.fireAtTimestamp) : 0,
      nextAccount: nextTask ? String(nextTask.account || "") : "",
      reason: probe.reason || "",
    };
    await chrome.storage.local.set({ [PLATFORM_LOGIN_PRECHECK_STATE_KEY]: nextState }).catch(() => {});
    chrome.runtime?.sendMessage?.({ action: "PLATFORM_LOGIN_STATUS_CHANGED", state: nextState })?.catch?.(() => {});

    if (probe.status === "expired") {
      const msg = nextTask
        ? `[登录预检] 约 ${Math.max(1, Math.round((Number(nextTask.fireAtTimestamp) - now) / 60000))} 分钟后有 ${upcoming.length} 条定时任务（${nextTask.account || "定时账号"}），但发稿中台登录已失效（${probe.reason || "未登录"}），请尽快扫码重新登录`
        : `[登录预检] 发稿中台登录已失效（${probe.reason || "未登录"}），请尽快扫码重新登录`;
      appendLog(msg, "warn");
      notifyCriticalDesktopAlert(msg, now);
    }

    return { ok: true, ...nextState };
  } finally {
    platformLoginPrecheckRunning = false;
  }
}

let isAutoRetryWriteBackRunning = false;
const autoWriteBackCooldownMap = new Map();
const autoWriteBackFailCountMap = new Map();
const AUTO_WB_COOLDOWN_KEY = "__autoWriteBackCooldown__";
const AUTO_WB_FAIL_COUNT_KEY = "__autoWriteBackFailCount__";
const MAX_AUTO_WB_FAILS = 2;

async function loadAutoWriteBackCooldowns(now = Date.now()) {
  if (chrome.storage?.session?.get) {
    try {
      const res = await chrome.storage.session.get([AUTO_WB_COOLDOWN_KEY, AUTO_WB_FAIL_COUNT_KEY]);
      const obj = res?.[AUTO_WB_COOLDOWN_KEY];
      if (obj && typeof obj === "object") {
        for (const [k, ts] of Object.entries(obj)) {
          if (typeof ts === "number" && now - ts < 30 * 60 * 1000) {
            const prev = autoWriteBackCooldownMap.get(k) || 0;
            if (ts > prev) autoWriteBackCooldownMap.set(k, ts);
          }
        }
      }
      const fails = res?.[AUTO_WB_FAIL_COUNT_KEY];
      if (fails && typeof fails === "object") {
        for (const [k, cnt] of Object.entries(fails)) {
          if (typeof cnt === "number" && cnt > 0) {
            const prev = autoWriteBackFailCountMap.get(k) || 0;
            if (cnt > prev) autoWriteBackFailCountMap.set(k, cnt);
          }
        }
      }
    } catch (_) {}
  }
}

async function saveAutoWriteBackCooldowns(now = Date.now()) {
  if (chrome.storage?.session?.set) {
    try {
      const obj = {};
      for (const [k, ts] of autoWriteBackCooldownMap.entries()) {
        if (now - ts < 30 * 60 * 1000) obj[k] = ts;
      }
      const fails = {};
      for (const [k, cnt] of autoWriteBackFailCountMap.entries()) {
        if (cnt > 0) fails[k] = cnt;
      }
      await chrome.storage.session.set({ [AUTO_WB_COOLDOWN_KEY]: obj, [AUTO_WB_FAIL_COUNT_KEY]: fails });
    } catch (_) {}
  }
}

async function autoRetryUnwrittenReceipts(now = Date.now()) {
  if (isAutoRetryWriteBackRunning || state.isRunning || pipelineReservation || activeJob || pipelineQueueDraining || pipelineQueue.length > 0 || asyncWriteBackState.pending > 0) return 0;
  isAutoRetryWriteBackRunning = true;
  let retriedSuccess = 0;
  try {
    await loadAutoWriteBackCooldowns(now);
    const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
    const allRecords = (typeof ReceiptStore !== "undefined" && typeof ReceiptStore.mergeReceiptLists === "function")
      ? ReceiptStore.mergeReceiptLists(publishLedger, __unwrittenReceipts__)
      : [...publishLedger, ...__unwrittenReceipts__];
    const pendingRecords = allRecords.filter((r) =>
      r && r.mode === "真实发布" && r.submittedWithoutReceipt && r.docUrl && r.targetCell && r.targetCell !== "-"
    );
    const hasSameSourcePendingSibling = (candidate) => {
      const cSched = String(candidate.scheduleId || "").trim();
      const cBody = String(candidate.fullContent || candidate.content || "").trim();
      return pendingRecords.some((p) => {
        if (p.docUrl !== candidate.docUrl || p.targetCell !== candidate.targetCell) return false;
        if (String(p.targetSheetId || "") !== String(candidate.targetSheetId || "")) return false;
        const pSched = String(p.scheduleId || "").trim();
        if (cSched && pSched && cSched !== pSched) return false;
        const pBody = String(p.fullContent || p.content || "").trim();
        if (cBody && pBody && cBody !== pBody) return false;
        return true;
      });
    };
    const seen = new Set();
    const candidates = [];
    for (const item of allRecords) {
      if (!item || item.mode !== "真实发布" || !item.postUrl || item.writeBackOk || item.submittedWithoutReceipt) continue;
      if (!item.docUrl || !item.targetCell || item.targetCell === "-" || !item.writeSnapshot) continue;
      if (/只读|已有不同内容|不一致|缺少完整/.test(String(item.writeBackError || ""))) continue;
      const dedupeKey = `${item.docUrl}|${item.targetSheetId || ""}|${item.targetCell}`;
      // 多账号单格任务存在同源待核对兄弟时，禁止自动补写残缺单链
      if (hasSameSourcePendingSibling(item)) continue;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const failCount = autoWriteBackFailCountMap.get(dedupeKey) || 0;
      if (failCount >= MAX_AUTO_WB_FAILS) continue;
      const lastAttempt = autoWriteBackCooldownMap.get(dedupeKey) || 0;
      const cooldownMs = failCount > 0 ? 10 * 60 * 1000 : 3 * 60 * 1000;
      if (now - lastAttempt < cooldownMs) continue;
      candidates.push({ item, dedupeKey });
      if (candidates.length >= 3) break;
    }

    for (const { item, dedupeKey } of candidates) {
      if (state.isRunning || pipelineReservation || activeJob) break;
      autoWriteBackCooldownMap.set(dedupeKey, now);
      await saveAutoWriteBackCooldowns(now);
      const res = await handleRetryWriteBack({
        ledgerId: item.id || "",
        scheduleId: item.scheduleId || "",
        docUrl: item.docUrl,
        targetCell: item.targetCell,
        targetSheetId: item.targetSheetId || "",
        postUrl: item.postUrl,
        docName: item.docName || "云文档",
      }).catch(() => null);
      if (res?.ok) {
        autoWriteBackFailCountMap.delete(dedupeKey);
        await saveAutoWriteBackCooldowns(now);
        retriedSuccess += 1;
      } else {
        autoWriteBackFailCountMap.set(dedupeKey, (autoWriteBackFailCountMap.get(dedupeKey) || 0) + 1);
        await saveAutoWriteBackCooldowns(now);
      }
    }
    return retriedSuccess;
  } finally {
    isAutoRetryWriteBackRunning = false;
  }
}

// ─────────────────────────────────────────────────────────────
// 微博原投票克隆提取引擎 (100% 对齐原系统 _extract_poll_payload_from_weibo_url)
// ─────────────────────────────────────────────────────────────
async function directExtractPollFromWeiboPage(ids) {
  const cleanBodyContent = (rawText) => {
    let out = String(rawText || "");
    if (out.includes("&")) {
      for (let pass = 0; pass < 2 && /&(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/i.test(out); pass++) {
        out = out
          .replace(/&#(\d+);/g, (m, code) => {
            const cp = Number(code);
            if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
            try { return String.fromCodePoint(cp); } catch (_) { return m; }
          })
          .replace(/&#x([0-9a-fA-F]+);/gi, (m, hex) => {
            const cp = parseInt(hex, 16);
            if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
            try { return String.fromCodePoint(cp); } catch (_) { return m; }
          })
          .replace(/&quot;/gi, '"')
          .replace(/&apos;/gi, "'")
          .replace(/&lt;/gi, "<")
          .replace(/&gt;/gi, ">")
          .replace(/&nbsp;/gi, " ")
          .replace(/&amp;/gi, "&");
      }
    }
    return out
      .replace(/https?:\/\/t\.cn\/\S+/gi, "")
      .replace(/\s*的?微博投票\s*$/g, "")
      .trim();
  };

  // 全量搜索 API 对象，收集所有候选投票对象并选出选项最多、可信度最高的一组（杜绝3项预览截胡4项全量）
  const findPollInObj = (root) => {
    const visited = new Set();
    const stack = [root];
    const candidates = [];

    const extractOptText = (o) => {
      if (typeof o === "string") return o.trim();
      if (o && typeof o === "object") {
        const direct =
          o.option_name ||
          o.option ||
          o.text ||
          o.title ||
          o.content ||
          o.name ||
          o.desc ||
          o.label ||
          o.choice ||
          o.item ||
          o.item_title ||
          o.item_name ||
          o.vote_title ||
          o.desc_raw ||
          "";
        if (typeof direct === "string") return direct.trim();
        if (direct && typeof direct === "object") {
          return String(direct.text || direct.content || direct.title || direct.name || "").trim();
        }
      }
      return "";
    };

    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object") continue;
      if (visited.has(cur)) continue;
      visited.add(cur);

      if (!Array.isArray(cur)) {
        const strongOpts =
          cur.vote_options ||
          cur.vote_list ||
          cur.choice_list ||
          cur.option_list ||
          cur.choices ||
          cur.options;
        const weakOpts = cur.items || cur.list;
        const pairs = [
          { arr: strongOpts, isStrong: true },
          { arr: weakOpts, isStrong: false },
        ];

        for (const { arr, isStrong } of pairs) {
          if (!Array.isArray(arr) || arr.length < 2) continue;
          const parsedOpts = [];
          for (const o of arr) {
            const txt = extractOptText(o);
            if (txt && !parsedOpts.includes(txt)) parsedOpts.push(txt);
          }
          if (parsedOpts.length >= 2) {
            const hasVoteSemantics =
              isStrong ||
              Boolean(
                cur.question ||
                  cur.vote_title ||
                  cur.partic_num ||
                  cur.total_num ||
                  cur.end_time ||
                  cur.vote_id ||
                  String(cur.type || "").toLowerCase().includes("vote") ||
                  String(cur.object_type || "").toLowerCase().includes("vote")
              );
            if (!hasVoteSemantics) continue;
            const title = String(
              cur.question || cur.vote_title || cur.title || cur.subject || cur.name || cur.desc || "参与投票"
            ).trim();
            const score = (isStrong ? 100 : 0) + (cur.question || cur.vote_title ? 20 : 0) + parsedOpts.length * 10;
            candidates.push({ title, options: parsedOpts, score });
          }
        }

        for (const k of Object.keys(cur)) {
          if (cur[k] && typeof cur[k] === "object") stack.push(cur[k]);
        }
      } else {
        for (const item of cur) {
          if (item && typeof item === "object") stack.push(item);
        }
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.options.length - a.options.length || b.score - a.score);
    return { title: candidates[0].title, options: candidates[0].options };
  };

  let capturedContent = "";
  let discoveredVoteUrl = "";
  let bestApiResult = null;

  // 通道 A: 同源 Ajax 接口拉取详情 JSON
  for (const sId of ids) {
    try {
      const resp = await fetch(`/ajax/statuses/show?id=${sId}&locale=zh-CN&isGetLongText=true`, {
        credentials: "include",
        headers: {
          Accept: "application/json, text/plain, */*",
          "X-Requested-With": "XMLHttpRequest",
        },
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data && (data.text_raw || data.text || data.page_info)) {
          const rawText =
            data.longTextContent_raw ||
            data.text_raw ||
            (data.text ? data.text.replace(/<[^>]+>/g, "") : "");
          capturedContent = cleanBodyContent(rawText);

          // 提取独立 vote.weibo.com 投票页地址
          if (!discoveredVoteUrl) {
            const jsonStr = JSON.stringify(data).replace(/\\\//g, "/");
            const vMatch = jsonStr.match(/(?:https?:)?\/\/vote\.weibo\.com\/[^\s"'<>\\]+/i);
            if (vMatch) {
              discoveredVoteUrl = vMatch[0].startsWith("//") ? "https:" + vMatch[0] : vMatch[0];
            }
          }

          const poll = findPollInObj(data);
          if (poll && poll.options.length >= 2) {
            if (!bestApiResult || poll.options.length > bestApiResult.pollOptions.length) {
              bestApiResult = {
                ok: true,
                content: capturedContent,
                pollTitle: poll.title,
                pollOptions: poll.options,
                source: "同源投票接口",
                voteUrl: discoveredVoteUrl,
              };
            }
            if (bestApiResult.pollOptions.length >= 4 || !discoveredVoteUrl) {
              return bestApiResult;
            }
          }
        }
      }
    } catch (_) {}
  }

  // 通道 B: 页面等待并解析 DOM 渲染出的正文与投票卡片（含展开按钮触发 + 滚动穿透 + 最大选项容器优先）
  let bestDomResult = null;
  const isUiNoiseText = (txt) =>
    !txt ||
    txt.length > 80 ||
    /^(?:已投票|参与人数|发起投票|已结束|查看全部|展开|收起|投票|单选|多选|分享|转发|评论|赞|关注|已关注|查看结果|进行中|微博投票|展开全部|查看更多)$/.test(txt) ||
    /^最多(?:可)?选\s*\d+\s*项$/.test(txt) ||
    /^\d+(?:,\d+)*(?:\.\d+)?%$/.test(txt) ||
    /^\d+(?:,\d+)*票$/.test(txt) ||
    txt.includes("人参与") ||
    txt.includes("已投票") ||
    txt.includes("参与人数") ||
    txt.includes("投给") ||
    txt.includes("距结束") ||
    txt.includes("已过期");

  const stripOptionStats = (txt) =>
    String(txt || "")
      .replace(/(?:[\s\r\n]+\d+(?:,\d+)*(?:\.\d+)?%)+$/g, "")
      .replace(/(?:[\s\r\n]+\d+(?:,\d+)*票)+$/g, "")
      .replace(/(?:[\s\r\n]+\d+(?:,\d+)*(?:\.\d+)?%)+$/g, "")
      .trim();

  for (let p = 0; p < 10; p++) {
    try {
      const textEl = document.querySelector(
        '.detail_wbtext_4CRf9, .WB_text, [class*="wbtext"], .wbpro-feed-content'
      );
      const domContent = cleanBodyContent(
        capturedContent || (textEl && (textEl.innerText || textEl.textContent || "")) || ""
      );

      const voteContainers = Array.from(
        document.querySelectorAll('[class*="vote"], [class*="poll"], [class*="Vote"], [class*="Poll"], [class*="card-vote"]')
      );
      for (const vc of voteContainers) {
        // 触发可能存在的“展开/查看全部”按钮，并滚动容器暴露隐藏末尾选项
        try {
          vc.scrollIntoView?.({ block: "center" });
          if (vc.scrollHeight > vc.clientHeight) {
            vc.scrollTop = vc.scrollHeight;
          }
          const expandBtns = Array.from(vc.querySelectorAll('button, [role="button"], a, span, div'));
          for (const eb of expandBtns) {
            const et = (eb.innerText || eb.textContent || "").trim();
            if (/^(?:展开|查看更多|展开全部|全部选项)$/.test(et)) {
              eb.click?.();
            }
          }
        } catch (_) {}

        const titleEl = vc.querySelector('[class*="title"], [class*="question"], h3, h4, .title');
        const titleText = (titleEl && (titleEl.innerText || titleEl.textContent || "").trim()) || "";
        const rawOptEls = Array.from(vc.querySelectorAll('[class*="item"], [class*="option"], li, button, [role="button"], .txt'));
        const leafOptEls = rawOptEls.filter((el) => {
          if (typeof el.contains !== "function") return true;
          return !rawOptEls.some((other) => other !== el && el.contains(other) && (other.innerText || other.textContent || "").trim());
        });
        const optEls = leafOptEls
          .map((el) => stripOptionStats((el.innerText || el.textContent || "").trim()))
          .filter((txt) => txt && txt !== titleText && !isUiNoiseText(txt));

        const cleanOpts = Array.from(new Set(optEls)).filter(Boolean);

        if (cleanOpts.length >= 2) {
          if (!bestDomResult || cleanOpts.length > bestDomResult.pollOptions.length) {
            bestDomResult = {
              ok: true,
              content: domContent,
              pollTitle: titleText || "参与投票",
              pollOptions: cleanOpts,
              source: "页面投票卡片DOM",
              voteUrl: discoveredVoteUrl,
            };
          }
        }
      }

      if (!discoveredVoteUrl) {
        const htmlText = (document.body && document.body.innerHTML) || "";
        const vm = htmlText.replace(/\\\//g, "/").match(/(?:https?:)?\/\/vote\.weibo\.com\/[^\s"'<>\\]+/i);
        if (vm) {
          discoveredVoteUrl = vm[0].startsWith("//") ? "https:" + vm[0] : vm[0];
        }
      }

      if (bestDomResult && (bestDomResult.pollOptions.length >= 4 || !discoveredVoteUrl)) {
        break;
      }
      if (discoveredVoteUrl && domContent && p >= 2) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }

  let chosen = null;
  if (bestApiResult && bestDomResult) {
    chosen = bestDomResult.pollOptions.length > bestApiResult.pollOptions.length ? bestDomResult : bestApiResult;
  } else {
    chosen = bestApiResult || bestDomResult;
  }

  // 若目前选项 <= 3 且拿到了独立投票页 URL，返回给通道 C 顺藤摸瓜比对全量选项
  if (discoveredVoteUrl && (!chosen || chosen.pollOptions.length <= 3)) {
    return {
      ok: false,
      needVotePage: true,
      voteUrl: discoveredVoteUrl,
      content: (chosen && chosen.content) || capturedContent,
      fallbackResult: chosen,
    };
  }

  if (chosen) return chosen;

  return { ok: false, error: "未能在该微博中检测到投票活动（页面可能被跳转至登录或访客页，当前URL: " + window.location.href + "）" };
}

function directExtractVotePageOptions(existingTitle) {
  let title = existingTitle && existingTitle !== "参与投票" ? existingTitle : "参与投票";
  const stripStats = (txt) =>
    String(txt || "")
      .replace(/(?:[\s\r\n]+\d+(?:,\d+)*(?:\.\d+)?%)+$/g, "")
      .replace(/(?:[\s\r\n]+\d+(?:,\d+)*票)+$/g, "")
      .replace(/(?:[\s\r\n]+\d+(?:,\d+)*(?:\.\d+)?%)+$/g, "")
      .trim();

  const isVotePageNoise = (l) =>
    !l ||
    l.length > 80 ||
    l.includes("人参与") ||
    l.includes("参与人数") ||
    l.includes("投票选项") ||
    l.includes("已结束") ||
    l.includes("微博投票") ||
    l.includes("发起") ||
    l.includes("登录") ||
    l.includes("距结束") ||
    l.includes("距离结束") ||
    l.includes("京ICP") ||
    l.includes("营业执照") ||
    l.includes("微博客服") ||
    l.includes("隐私政策") ||
    /^(?:微博|首页|视频|发现|游戏|注册|返回|下载客户端|无障碍|单选|多选|投票|已投票|查看结果|分享|转发|评论|赞|关注|已关注|展开|收起|全部|更多|投票后可见|匿名投票|实名投票|进行中)$/.test(l) ||
    /^最多(?:可)?选\s*\d+\s*项$/.test(l) ||
    /^\d+(?:,\d+)*(?:\.\d+)?\s*(?:%|票|人)?$/.test(l) ||
    /^\d+\s*\/\s*\d+$/.test(l) ||
    /^截止(?:时间)?[:：]?/.test(l) ||
    /^@[\w\u4e00-\u9fa5-]+$/.test(l);

  // 1. 优先从独立投票页的结构化选项容器提取，避免把导航栏、页脚、评论等整页文本误当成选项
  if (typeof document.querySelectorAll === "function") {
    const titleEl = document.querySelector?.(
      '[class*="vote-title"], [class*="vote_title"], [class*="question"], .m-vote-title, h1, h2, h3'
    );
    const domTitle = (titleEl && (titleEl.innerText || titleEl.textContent || "").trim()) || "";
    if (title === "参与投票" && domTitle && !isVotePageNoise(domTitle)) {
      title = domTitle;
    }
    const domOptEls = Array.from(
      document.querySelectorAll(
        '[class*="vote-option"], [class*="vote_option"], [class*="option-item"], [class*="option_item"], [class*="choice-item"], .m-vote-item'
      )
    );
    const domOpts = [];
    for (const el of domOptEls) {
      const txt = stripStats((el.innerText || el.textContent || "").trim());
      if (txt && txt !== title && !isVotePageNoise(txt) && !domOpts.includes(txt)) {
        domOpts.push(txt);
      }
    }
    if (domOpts.length >= 2) {
      return { ok: true, pollTitle: title, pollOptions: domOpts.slice(0, 20) };
    }
  }

  // 2. 兜底：按行解析并严格剔除页面导航、作者昵称、统计票数、百分比与页脚噪音
  const lines = (document.body.innerText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 若页面存在“投票选项(单选)”/“投票选项(多选)”等明确区块头，先从区块头前提取标题，再只从区块头之后提取选项
  const sectionIdx = lines.findIndex((l) => /^投票选项(?:\s*[（(][^）)]*[）)])?$/.test(l));
  if (sectionIdx !== -1 && title === "参与投票") {
    const qLine = lines
      .slice(0, sectionIdx)
      .find((l) => !isVotePageNoise(l) && (l.includes("？") || l.includes("?")));
    if (qLine) title = stripStats(qLine);
  }
  const scopedLines = sectionIdx !== -1 ? lines.slice(sectionIdx + 1) : lines;
  const cleanLines = scopedLines.filter((l) => !isVotePageNoise(l));
  const opts = [];
  for (let i = 0; i < cleanLines.length; i++) {
    const l = stripStats(cleanLines[i]);
    if (!l || isVotePageNoise(l)) continue;
    if (title === "参与投票" && (l.includes("？") || l.includes("?"))) {
      title = l;
    } else if (l !== title && !opts.includes(l)) {
      opts.push(l);
    }
  }
  if (opts.length >= 2) {
    return { ok: true, pollTitle: title, pollOptions: opts.slice(0, 20) };
  }
  return { ok: false };
}

async function extractPollFromWeiboUrl(weiboUrl) {
  const cleanUrl = String(weiboUrl || "").trim();
  if (!cleanUrl || !cleanUrl.startsWith("http")) {
    throw new Error("请提供合法的微博详情页链接");
  }

  // 解析短 ID 并计算纯数字 MID
  const bidToMid = (bid) => {
    const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let text = String(bid || "").trim();
    if (!text) return "";
    const chunks = [];
    while (text) {
      chunks.push(text.slice(-4));
      text = text.slice(0, -4);
    }
    const midParts = [];
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[chunks.length - 1 - idx];
      let value = 0;
      for (let i = 0; i < chunk.length; i++) {
        const pos = alphabet.indexOf(chunk[i]);
        if (pos === -1) return "";
        value = value * 62 + pos;
      }
      let part = String(value);
      if (idx > 0) part = part.padStart(7, "0");
      midParts.push(part);
    }
    return midParts.join("");
  };

  let rawId = "";
  const m1 = cleanUrl.match(/weibo\.com\/[0-9]+\/([A-Za-z0-9]+)/i);
  if (m1) rawId = m1[1];
  if (!rawId) {
    const m2 = cleanUrl.match(/weibo\.com\/detail\/([0-9A-Za-z]+)/i);
    if (m2) rawId = m2[1];
  }
  if (!rawId) {
    const m3 = cleanUrl.match(/m\.weibo\.cn\/(?:status|detail|\d+)\/([0-9A-Za-z]+)/i);
    if (m3) rawId = m3[1];
  }
  if (!rawId) {
    throw new Error("未能从该微博链接中解析出有效的博文 ID");
  }

  const candidateIds = [];
  if (/^\d{6,}$/.test(rawId)) {
    candidateIds.push(rawId);
  } else {
    const mid = bidToMid(rawId);
    if (mid) candidateIds.push(mid);
    candidateIds.push(rawId);
  }

  appendLog(`正在后台静默读取原博投票信息: ${cleanUrl.substring(0, 42)}...`, "info");
  const tempTab = await chrome.tabs.create({ url: cleanUrl, active: false });

  // 1. 强守卫等待：确保页面彻底完成跳转，脱离 Sina Visitor System 与登录中间态（最长 15 秒）
  for (let w = 0; w < 30; w++) {
    const tInfo = await chrome.tabs.get(tempTab.id).catch(() => null);
    const curUrl = String((tInfo && tInfo.url) || "").toLowerCase();
    if (
      tInfo &&
      tInfo.status === "complete" &&
      (curUrl.includes("weibo.com") || curUrl.includes("weibo.cn")) &&
      !curUrl.includes("visitor") &&
      !curUrl.includes("passport") &&
      !curUrl.includes("login.php")
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 1200));

  try {
    let res = await executeInTabDirect(
      tempTab.id,
      directExtractPollFromWeiboPage,
      [candidateIds],
      "MAIN",
      cleanUrl
    );

    // 通道 C: 若发现独立投票页链接，且之前未拿到或只拿到 <=3 个选项，顺藤摸瓜穿透核对全量选项！
    if (res && res.needVotePage && res.voteUrl) {
      appendLog(`发现独立投票卡片页面，正在顺藤摸瓜核对完整选项: ${res.voteUrl.substring(0, 42)}...`, "info");
      const voteTab = await chrome.tabs.create({ url: res.voteUrl, active: false });
      try {
        await waitForTabLoaded(voteTab.id, 10000);
        await new Promise((r) => setTimeout(r, 1500));
        const fallbackTitle = res.fallbackResult?.pollTitle || "";
        const voteRes = await executeInTabDirect(
          voteTab.id,
          directExtractVotePageOptions,
          [fallbackTitle],
          "MAIN",
          res.voteUrl
        );

        const fallbackCount = res.fallbackResult?.pollOptions?.length || 0;
        if (voteRes && voteRes.ok && voteRes.pollOptions.length > fallbackCount) {
          res = {
            ok: true,
            content: res.content || cleanUrl,
            pollTitle: voteRes.pollTitle,
            pollOptions: voteRes.pollOptions,
            source: "独立投票页穿透",
          };
        } else if (res.fallbackResult) {
          res = res.fallbackResult;
        }
      } catch (_) {
        if (res.fallbackResult) res = res.fallbackResult;
      } finally {
        chrome.tabs.remove(voteTab.id).catch(() => {});
      }
    }

    if (res && res.ok) {
      // 100% 对齐原系统 server.py:8585 _derive_poll_title_from_content
      const derivePollTitleFromContent = (text) => {
        let normalized = String(text || "").replace(/https?:\/\/\S+/g, "").trim();
        if (!normalized) return "";
        let qpos = -1;
        for (const mark of ["？", "?"]) {
          const idx = normalized.indexOf(mark);
          if (idx !== -1 && (qpos === -1 || idx < qpos)) qpos = idx;
        }
        if (qpos === -1) return "";
        let candidate = normalized.slice(0, qpos + 1).trim();
        candidate = candidate.replace(/^(?:#([^#\n]+)#\s*)+/, "").trim();
        for (const prefix of [
          "考考你，", "考考你：", "考考你:",
          "热知识点，", "热知识点：", "热知识点:",
          "问你一个问题，", "问你一个问题：", "问你一个问题:",
          "小调查，", "小调查：", "小调查:",
          "民意调查，", "民意调查：", "民意调查:",
        ]) {
          if (candidate.startsWith(prefix)) {
            candidate = candidate.slice(prefix.length).trim();
            break;
          }
        }
        return candidate;
      };

      let finalTitle = String(res.pollTitle || "").trim();
      const derived = derivePollTitleFromContent(res.content);
      if (derived) {
        finalTitle = derived;
      } else if (!finalTitle || finalTitle === "参与投票" || finalTitle.includes("微博投票")) {
        const firstLine = String(res.content || "").split("\n")[0].trim().replace(/^(?:#([^#\n]+)#\s*)+/, "");
        finalTitle = firstLine.slice(0, 32) || "参与投票";
      }

      return {
        content: res.content || "",
        pollTitle: finalTitle,
        pollOptions: res.pollOptions || [],
        sourceUrl: cleanUrl,
        source: res.source || "同源读取",
      };
    } else {
      throw new Error(res?.error || "解析原博投票失败");
    }
  } finally {
    chrome.tabs.remove(tempTab.id).catch(() => {});
  }
}

// 消息路由
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || typeof request.action !== "string") return false;
  if (request.action === "SET_DRY_RUN_MODE") {
    handleSetDryRunMode(request.dryRun)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (request.action === "GET_PENDING_ACTION_CENTER") {
    (async () => {
      const data = await chrome.storage.local.get(["scheduledTasks", "publishLedger", "__unwrittenReceipts__", "topicPinTasks"]);
      const summary = typeof ReceiptStore !== "undefined" && typeof ReceiptStore.summarizePendingActionCenter === "function"
        ? ReceiptStore.summarizePendingActionCenter({
            scheduledTasks: data.scheduledTasks,
            publishLedger: data.publishLedger,
            unwrittenReceipts: data.__unwrittenReceipts__,
            topicPinTasks: data.topicPinTasks,
          })
        : { missingReceiptCount: 0, writeBackFailCount: 0, ledgerPendingCount: 0, scheduleErrorCount: 0, topicPinErrorCount: 0, totalPending: 0 };
      return { ok: true, summary };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (request.action === "EXPORT_DIAGNOSTIC_BUNDLE") {
    (async () => {
      await stateReady;
      const keys = [
        "dryRun", "silentMode", "schedulePaused", "docPresets",
        "disabledAccounts", "accountAliases", "hotsearchConfig", "topicPinConfig",
        "scheduledTasks", "publishLedger", "__unwrittenReceipts__", "topicPinTasks", "errorLogs",
      ];
      const storage = await chrome.storage.local.get(keys);
      const alarms = chrome.alarms && typeof chrome.alarms.getAll === "function"
        ? await new Promise((resolve) => {
            try {
              const p = chrome.alarms.getAll((list) => resolve(Array.isArray(list) ? list : []));
              if (p && typeof p.then === "function") p.then((l) => resolve(Array.isArray(l) ? l : []), () => resolve([]));
            } catch (_) {
              resolve([]);
            }
          })
        : [];
      const pendingSummary = typeof ReceiptStore !== "undefined" && typeof ReceiptStore.summarizePendingActionCenter === "function"
        ? ReceiptStore.summarizePendingActionCenter({
            scheduledTasks: storage.scheduledTasks,
            publishLedger: storage.publishLedger,
            unwrittenReceipts: storage.__unwrittenReceipts__,
            topicPinTasks: storage.topicPinTasks,
          })
        : null;
      const manifestVersion = chrome.runtime && typeof chrome.runtime.getManifest === "function"
        ? (chrome.runtime.getManifest()?.version || "unknown")
        : "unknown";
      const bundle = typeof DiagnosticsKit !== "undefined" && typeof DiagnosticsKit.buildDiagnosticBundle === "function"
        ? DiagnosticsKit.buildDiagnosticBundle({
            manifestVersion,
            state,
            storage,
            errorLogs: errorLogsCache.length ? errorLogsCache : (storage.errorLogs || []),
            pendingSummary,
            alarms,
          })
        : { exportedAt: new Date().toISOString(), extensionVersion: manifestVersion, pendingSummary };
      return { ok: true, bundle };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (request.action === "SWEEP_DUE_SCHEDULES") {
    ensureScheduleHeartbeat();
    cleanupExpiredDoneSchedules()
      .catch(() => {})
      .finally(() => sweepAndRunDueSchedules().catch((error) => appendLog(`定时巡检失败: ${error.message}`, "error")));
    sendResponse({ ok: true });
    return true;
  }

  if (request.action === "CLONE_WEIBO_POLL") {
    extractPollFromWeiboUrl(request.weiboUrl)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "GET_PIPELINE_STATUS") {
    stateReady.then(() => sendResponse({
      ok: true,
      state,
      errorLogs: errorLogsCache,
      activeJobs: Object.values(activeJobsMap),
      queueLength: pipelineQueue.length,
      asyncWriteBackPending: asyncWriteBackState.pending,
    }));
    return true;
  }

  if (request.action === "RECORD_ERROR_LOG") {
    const detail = String(request.detail || "").trim();
    if (detail) {
      const now = Date.now();
      const entry = {
        time: String(request.time || formatLogTime(now)),
        timestamp: now,
        detail,
        level: "error",
      };
      persistErrorLogEntry(entry);
    }
    sendResponse({ ok: true });
    return true;
  }

  if (request.action === "CLEAR_LOGS") {
    const scope = request.scope || "run";
    stateReady.then(async () => {
      if (scope === "error" || scope === "all") {
        errorLogsCache = [];
        errorLogMutationQueue = errorLogMutationQueue.then(async () => {
          errorLogsCache = [];
          await chrome.storage.local.set({ errorLogs: [] });
        }).catch(() => {});
        await errorLogMutationQueue;
      }
      if (scope === "run" || scope === "all") {
        state.logs = [];
        syncState();
      }
      sendResponse({ ok: true });
    }).catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "WEIBO_TOOLKIT_COPY_CAPTURE") {
    handleWeiboCopyCapture(request.payload || {})
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "MATCH_WEIBO_COPY_BRIDGE") {
    handleMatchWeiboCopyBridge(request.pastedText || "")
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, matched: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "SEND_WEIBO_TO_QUICK_POST") {
    handleSendWeiboToQuickPost(request.payload || {}, sender)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "GET_AUTO_RELAY_CONFIG") {
    chrome.storage.local.get(["autoRelayConfig"]).then((stored) => {
      sendResponse({ ok: true, config: normalizeAutoRelayConfig(stored?.autoRelayConfig) });
    }).catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "SAVE_AUTO_RELAY_CONFIG") {
    const nextCfg = normalizeAutoRelayConfig(request.config || {});
    chrome.storage.local.set({ autoRelayConfig: nextCfg }).then(() => {
      sendResponse({ ok: true, config: nextCfg });
    }).catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "AUTO_RELAY_DETECTED") {
    const detectedPayload = request.payload || {};
    if (typeof handleTopicPinInstantWeiboPost === "function") {
      handleTopicPinInstantWeiboPost(detectedPayload).catch((err) =>
        appendLog(`[话题置顶] PC发博秒级触发异常: ${err?.message || err}`, "warn")
      );
    }
    handleAutoRelayDetected(detectedPayload)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "TOPIC_PIN_PLATFORM_PUBLISH_HINT") {
    if (state.isRunning) {
      sendResponse({ ok: true, ignored: true, reason: "pipeline_running" });
      return false;
    }
    if (typeof handleTopicPinPlatformPublishHint === "function") {
      handleTopicPinPlatformPublishHint(request.payload || {})
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    sendResponse({ ok: true, ignored: true, reason: "handler_unavailable" });
    return false;
  }

  if (request.action === "AUTO_RELAY_EXECUTE") {
    handleAutoRelayExecute(request.relayId, request.presetId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "AUTO_RELAY_CANCEL") {
    handleAutoRelayCancel(request.relayId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "GET_QUICK_SCATTER_PRESETS") {
    chrome.storage.local.get(["quickPostAccountPresets", "disabledAccounts", "autoRelayConfig", "__cardScatterDefaultPresetId__"]).then((stored) => {
      const presets = resolveManualScatterPresets(stored?.quickPostAccountPresets, stored?.disabledAccounts);
      const cfg = normalizeAutoRelayConfig(stored?.autoRelayConfig);
      const savedDef = String(stored?.__cardScatterDefaultPresetId__ || "").trim();
      const matchedDef = presets.find((p) => p.id === savedDef || p.name === savedDef);
      sendResponse({
        ok: true,
        presets: presets.map((p) => ({ id: p.id, name: p.name, count: p.count })),
        defaultPresetId: matchedDef ? matchedDef.id : "",
        defaultPresetName: matchedDef ? matchedDef.name : "",
        mode: cfg.mode,
        delaySec: cfg.delaySec,
      });
    }).catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "SET_CARD_SCATTER_DEFAULT_PRESET") {
    const presetId = String(request.presetId || "").trim();
    chrome.storage.local.set({ __cardScatterDefaultPresetId__: presetId })
      .then(() => sendResponse({ ok: true, defaultPresetId: presetId }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "PREPARE_CARD_SCATTER_RELAY") {
    handlePrepareCardScatterRelay(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "SCAN_DOC_TASKS") {
    const docTitles = {};
    const docLinkCols = {};
    scanDocTasks(request.config || {}, docTitles, docLinkCols)
      .then((tasks) => sendResponse({ ok: true, tasks, docTitles, docLinkCols }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "START_PIPELINE") {
    const config = request.config || {};
    stateReady.then(() => {
      if (state.isRunning || pipelineReservation || pipelineQueue.length > 0) {
        const entry = {
          id: `q_manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: "manual",
          config: { ...config, asyncWriteBack: config.asyncWriteBack !== false },
          clearParserCacheOnSuccess: Boolean(config.clearParserCacheOnSuccess),
          createdAt: Date.now(),
        };
        pipelineQueue.push(entry);
        const pos = pipelineQueue.length;
        const countHint = Array.isArray(config.selectedTasks) && config.selectedTasks.length > 0
          ? `（共 ${config.selectedTasks.length} 条）`
          : "";
        syncPipelineQueueProgress();
        appendLog(`当前有任务执行中，已将手动发布任务${countHint}加入排队队列（第 ${pos} 位），完成后将自动执行`, "info");
        sendResponse({ ok: true, queued: true, queuePosition: pos, queueLength: pipelineQueue.length });
        return;
      }
      const resv = {};
      pipelineReservation = resv;
      startPipeline({ ...config, asyncWriteBack: config.asyncWriteBack !== false }, resv)
        .then(async (summary) => {
          if (config.clearParserCacheOnSuccess && summary && !summary.dryRun) {
            await chrome.storage.local.set({
              cachedParsedTasks: [],
              cachedParsedSharedImages: [],
              cachedParsedInput: "",
              cachedParsedAt: 0,
            }).catch(() => {});
          }
          sendResponse({ ok: true, summary });
        })
        .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }))
        .finally(() => {
          if (pipelineReservation === resv) pipelineReservation = null;
          scheduleNextPipelineDrain();
        });
    }).catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "STOP_PIPELINE") {
    const hadActiveJob = Boolean(activeJob);
    const hadReservation = Boolean(pipelineReservation);
    if (activeJob) {
      activeJob.aborted = true;
      if (activeJob.tabId) {
        chrome.scripting.executeScript({ target: { tabId: activeJob.tabId }, world: "MAIN",
          func: (jobId) => {
            window.__weiboSyncCancelledJobs = window.__weiboSyncCancelledJobs || {};
            window.__weiboSyncCancelledJobs[jobId] = true;
            return true;
          }, args: [activeJob.id] }).catch((error) => appendLog(`页内停止信号未送达: ${error.message}`, "warn"));
      }
      updateProgress("正在停止：已提交任务仍会保存回执，后续任务将取消", state.percentage);
    } else if (pipelineReservation) {
      pipelineReservation.aborted = true;
    }
    clearPipelineQueue().then((clearedQueueCount) => {
      const queueNote = clearedQueueCount > 0 ? `，并已清空 ${clearedQueueCount} 批排队任务` : "";
      if (hadActiveJob) {
        appendLog(`已触发停止信号${queueNote}...`, "warn");
        sendResponse({ ok: true, message: `已发送停止指令${queueNote}` });
      } else if (hadReservation) {
        appendLog(`已触发停止信号（启动阶段中止）${queueNote}...`, "warn");
        sendResponse({ ok: true, message: `已发送停止指令${queueNote}` });
      } else {
        if (!state.isRunning && !pipelineReservation) {
          withScheduleMutation(async () => {
            if (state.isRunning || pipelineReservation || activeJob) return;
            const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
            if (scheduledTasks.some((t) => t && (t.status === "firing" || t.queuedImmediate))) {
              await chrome.storage.local.set({
                scheduledTasks: scheduledTasks.map((t) => {
                  if (!t) return t;
                  if (t.status === "firing") {
                    return { ...t, status: "error", queuedImmediate: false, error: "已手动停止孤立的发布中状态，请核对已发博文" };
                  }
                  if (t.queuedImmediate) return { ...t, queuedImmediate: false };
                  return t;
                }),
              });
              chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
            }
          }).catch(() => {});
        }
        sendResponse({ ok: true, message: clearedQueueCount > 0 ? `已清空 ${clearedQueueCount} 批排队任务` : "当前没有运行中的任务" });
      }
    }).catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "ADD_SCHEDULE_TASKS") {
    handleAddScheduleTasks(request.tasks || [])
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "FIRE_SCHEDULE_NOW") {
    handleFireScheduleNow(request.taskId)
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "BATCH_FIRE_SCHEDULE") {
    handleBatchFireSchedule(request.taskIds)
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CANCEL_SCHEDULE_TASK") {
    handleCancelScheduleTask(request.taskId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "BATCH_CANCEL_SCHEDULE") {
    handleBatchCancelSchedule(request.taskIds)
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "UPDATE_SCHEDULE_TASK") {
    handleUpdateScheduleTask(request.taskId, request.updates)
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_ALL_SCHEDULE") {
    handleClearAllSchedule()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_DONE_SCHEDULE") {
    handleClearDoneSchedule()
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "BATCH_RESCHEDULE_TASKS") {
    handleBatchRescheduleTasks(request.taskIds, request.options || {})
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "FETCH_PREVIEW_IMAGE") {
    handleFetchPreviewImage(request.url, request.docUrl)
      .then((res) => sendResponse({ ok: !!res?.dataUrl, dataUrl: res?.dataUrl || "" }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_PUBLISH_CLAIMS") {
    withPublishClaim(async () => {
      const { __publishClaims__ = {} } = await chrome.storage.local.get(["__publishClaims__"]);
      const count = Object.keys(__publishClaims__).length;
      await chrome.storage.local.set({ __publishClaims__: {} });
      return count;
    }).then((cleared) => sendResponse({ ok: true, cleared }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_PUBLISH_LEDGER") {
    withScheduleMutation(async () => {
      const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
      const directRetained = publishLedger.filter((item) => item && item.mode === "真实发布" && (item.submittedWithoutReceipt || (item.postUrl && !item.writeBackOk)));
      const cellKey = (it) => (it && it.docUrl && it.targetCell && it.targetCell !== "-")
        ? `${it.docUrl}|${String(it.targetSheetId || "")}|${it.targetCell}`
        : "";
      const retainedCellKeys = new Set([...directRetained, ...__unwrittenReceipts__].map(cellKey).filter(Boolean));
      // 保留同单元格已写回兄弟账号，避免多账号补写时只写单链覆盖原链接
      const siblingRetained = publishLedger.filter((item) => item && item.mode === "真实发布" && item.postUrl && retainedCellKeys.has(cellKey(item)));
      const merged = [...directRetained, ...siblingRetained, ...__unwrittenReceipts__].filter((item, index, all) =>
        !item?.id || all.findIndex((other) => other?.id === item.id) === index);
      await chrome.storage.local.set({ publishLedger: [], __unwrittenReceipts__: merged });
      return directRetained.length;
    }).then((retained) => {
      chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
      sendResponse({ ok: true, retained });
    }).catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_PENDING_RECEIPTS") {
    handleClearPendingReceipts()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "MANUAL_RECEIPT_WRITE_BACK") {
    handleManualReceiptWriteBack(request.payload || request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "RESOLVE_PENDING_SUBMISSION") {
    handleResolvePendingSubmission(request.payload || request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "RETRY_WRITE_BACK") {
    handleRetryWriteBack(request.payload || request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "GET_TOPIC_PIN_STATE") {
    Promise.all([
      typeof getTopicPinConfig === "function" ? getTopicPinConfig() : {},
      typeof getTopicPinTasks === "function" ? getTopicPinTasks() : [],
      typeof getTopicMonitorStatus === "function" ? getTopicMonitorStatus() : null,
    ])
      .then(([config, tasks, monitorStatus]) => sendResponse({ ok: true, config, tasks, monitorStatus }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "SAVE_TOPIC_PIN_CONFIG") {
    saveTopicPinConfig(request.config || {})
      .then((config) => sendResponse({ ok: true, config }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "MANUAL_TOPIC_PIN") {
    handleManualTopicPin(request.url)
      .then((task) => sendResponse({ ok: true, task }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "MANUAL_APPLY_HOST") {
    handleManualApplyHost(request.payload || request)
      .then((task) => sendResponse({ ok: true, task }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "SEARCH_PROFILE_TOPICS") {
    searchProfileTopicsByKeyword(request.payload || request)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "MANUAL_QUIT_HOST") {
    handleManualQuitHost(request.payload || request)
      .then((task) => sendResponse({ ok: true, task }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "RETRY_TOPIC_PIN_TASK") {
    (async () => {
      const cfg = await getTopicPinConfig();
      await withTopicPinMutation(async () => {
        const tasks = await getTopicPinTasks();
        const next = tasks.map((t) => {
          if (t.id !== request.taskId) return t;
          if (t.status === "running") return t;
          const resetTopics = (t.topics || []).map((tp) =>
            tp && (tp.status === "error" || tp.status === "timeout")
              ? { ...tp, status: "pending", note: "等待重试", pinAttempts: 0 }
              : tp
          );
          return {
            ...t,
            status: "pending",
            error: "",
            nextCheckAt: null,
            deadlineAt: Date.now() + cfg.maxWaitSec * 1000,
            topics: resetTopics,
            updatedAt: Date.now(),
          };
        });
        await saveTopicPinTasks(next);
      });
      processTopicPinQueue().catch(() => {});
      return { ok: true };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "RETRY_ALL_ERROR_TOPIC_PIN_TASKS") {
    (async () => {
      const cfg = await getTopicPinConfig();
      let retriedCount = 0;
      await withTopicPinMutation(async () => {
        const tasks = await getTopicPinTasks();
        const next = tasks.map((t) => {
          if (t.status !== "error" && t.status !== "timeout") return t;
          retriedCount += 1;
          const resetTopics = (t.topics || []).map((tp) =>
            tp && (tp.status === "error" || tp.status === "timeout")
              ? { ...tp, status: "pending", note: "等待重试", pinAttempts: 0 }
              : tp
          );
          return {
            ...t,
            status: "pending",
            error: "",
            nextCheckAt: null,
            deadlineAt: Date.now() + cfg.maxWaitSec * 1000,
            topics: resetTopics,
            updatedAt: Date.now(),
          };
        });
        await saveTopicPinTasks(next);
      });
      if (retriedCount > 0) processTopicPinQueue().catch(() => {});
      return { ok: true, retriedCount };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "REMOVE_TOPIC_PIN_TASK") {
    withTopicPinMutation(async () => {
      const tasks = await getTopicPinTasks();
      await saveTopicPinTasks(tasks.filter((t) => t.id !== request.taskId));
    })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_DONE_TOPIC_PIN_TASKS") {
    withTopicPinMutation(async () => {
      const tasks = await getTopicPinTasks();
      await saveTopicPinTasks(tasks.filter((t) => ["pending", "running", "waiting_review"].includes(t.status)));
    })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "RUN_TOPIC_MONITOR_NOW") {
    checkWeiboMonitorOnce({ manual: true })
      .then((res) => sendResponse({ ok: true, res }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "GET_HOTSEARCH_STATE") {
    Promise.all([
      typeof getHotsearchConfig === "function" ? getHotsearchConfig() : {},
      typeof getHotsearchHistory === "function" ? getHotsearchHistory() : [],
      typeof getHotsearchBatchState === "function" ? getHotsearchBatchState() : null,
    ])
      .then(([config, history, batchState]) => sendResponse({ ok: true, config, history, batchState }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "TEST_HOTSEARCH_ENDPOINT") {
    testHotsearchEndpoint(request.endpoint || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "PROCESS_HOTSEARCH_BATCH") {
    processHotsearchBatchTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "WRITE_HOTSEARCH_PREPARED_ROW") {
    writeHotsearchPreparedRowTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "TOGGLE_HOTSEARCH_TOPIC_TYPE") {
    if (typeof toggleHotsearchRecordTopicTypeTask !== "function") {
      sendResponse({ ok: false, error: "热搜写表模块未加载" });
      return false;
    }
    toggleHotsearchRecordTopicTypeTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "UPDATE_HOTSEARCH_RECORD_FIELDS") {
    if (typeof updateHotsearchRecordFieldsTask !== "function") {
      sendResponse({ ok: false, error: "热搜写表模块未加载" });
      return false;
    }
    updateHotsearchRecordFieldsTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "SYNC_PLATFORM_AUTH_TOKEN") {
    handleSyncPlatformAuthToken(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "CHECK_PLATFORM_LOGIN_NOW") {
    runPreSchedulePlatformLoginCheck({ force: true })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "GET_PLATFORM_LOGIN_STATUS") {
    chrome.storage.local.get([PLATFORM_LOGIN_PRECHECK_STATE_KEY])
      .then((stored) => sendResponse({ ok: true, state: stored?.[PLATFORM_LOGIN_PRECHECK_STATE_KEY] || null }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "SAVE_HOTSEARCH_CONFIG") {
    saveHotsearchConfig(request.config || {})
      .then((config) => sendResponse({ ok: true, config }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "RUN_HOTSEARCH_BOARD_WATCH_NOW") {
    if (typeof runHotsearchAutoBoardWatchOnce !== "function") {
      sendResponse({ ok: false, error: "自动抓榜模块未加载" });
      return false;
    }
    runHotsearchAutoBoardWatchOnce({ manual: true })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "ORGANIZE_TODAY_HOTSEARCH_ROWS") {
    if (typeof organizeTodayHotsearchRowsTask !== "function") {
      sendResponse({ ok: false, error: "热搜写表模块未加载" });
      return false;
    }
    organizeTodayHotsearchRowsTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (request.action === "RESET_HOTSEARCH_CONFIG") {
    resetHotsearchConfig()
      .then((config) => sendResponse({ ok: true, config }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "FETCH_HOTSEARCH_MODELS") {
    fetchHotsearchModels(request.endpoint || {})
      .then((models) => sendResponse({ ok: true, models }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "PROCESS_HOTSEARCH_IMAGE") {
    processHotsearchImageTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "PROCESS_HOTSEARCH_TEXT") {
    processHotsearchTextTask(request.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (request.action === "CLEAR_HOTSEARCH_HISTORY") {
    clearHotsearchHistory()
      .then((history) => sendResponse({ ok: true, history }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }
});

async function handleResolvePendingSubmission(payload = {}) {
  const ledgerId = String(payload.ledgerId || "").trim();
  if (!ledgerId) return { ok: false, error: "缺少账本记录编号" };
  return withScheduleMutation(async () => {
    // 校验必须落在临界区内，避免"已写库、未加内存标记"窗口期被并发解除。
    if (activePendingSubmissionIds.has(ledgerId)) {
      return { ok: false, error: "该任务正在发布中，请等待流水线结束后再核实" };
    }
    const {
      publishLedger = [],
      __unwrittenReceipts__ = [],
      scheduledTasks = [],
    } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__", "scheduledTasks"]);
    const entries = [...publishLedger, ...__unwrittenReceipts__].filter((item) => item && item.id === ledgerId);
    if (!entries.length) return { ok: false, error: "未找到待核对记录，请刷新账本" };
    if (entries.some((item) => !item.submittedWithoutReceipt)) {
      return { ok: false, error: "记录状态已变化，请刷新账本后重试" };
    }
    const scheduleId = String(entries.find((item) => item.scheduleId)?.scheduleId || "").trim();
    const nextPublishLedger = publishLedger.filter((item) => !item || item.id !== ledgerId);
    const nextUnwritten = __unwrittenReceipts__.filter((item) => !item || item.id !== ledgerId);
    const remainingReceipts = [...nextPublishLedger, ...nextUnwritten];
    const siblingEntries = scheduleId
      ? remainingReceipts.filter((item) => item && item.scheduleId === scheduleId)
      : [];
    const siblingStillPending = siblingEntries.some((item) => item.submittedWithoutReceipt);
    const allSiblingsWrittenBack = !siblingStillPending && siblingEntries.length > 0 && siblingEntries.every((item) => Boolean(item.writeBackOk));
    const siblingUrls = Array.from(new Set(siblingEntries.map((item) => String(item.postUrl || "").trim()).filter(Boolean)));
    const nextScheduled = scheduledTasks.map((item) => {
      if (!item || !(item.id === ledgerId || (scheduleId && item.id === scheduleId))) return item;
      if (siblingStillPending || siblingUrls.length > 0) {
        return {
          ...item,
          submittedWithoutReceipt: siblingStillPending,
          postUrl: siblingUrls.join("\n"),
          ...(allSiblingsWrittenBack ? { writeBackOk: true } : {}),
          ...(allSiblingsWrittenBack && item.status === "error" ? { status: "done", error: "" } : {}),
          ...(!siblingStillPending ? { writeBackError: "" } : {}),
        };
      }
      return {
        ...item,
        status: "error",
        submittedWithoutReceipt: false,
        postUrl: "",
        writeBackOk: false,
        writeBackError: "",
        error: "已人工核实未发布，阻断已解除，可重新排程",
        resolvedAt: Date.now(),
      };
    });
    await chrome.storage.local.set({
      publishLedger: nextPublishLedger,
      __unwrittenReceipts__: nextUnwritten,
      scheduledTasks: nextScheduled,
    });
    const lockKeysToRelease = new Set();
    for (const entry of entries) {
      const acct = String(entry.resolvedAccount || entry.account || "").trim();
      const body = String(entry.fullContent || "").trim();
      if (!body) continue;
      const stillReferenced = remainingReceipts.some((item) =>
        item && item.mode === "真实发布" &&
        String(item.resolvedAccount || item.account || "").trim() === acct &&
        String(item.fullContent || "").trim() === body
      );
      if (!stillReferenced) {
        lockKeysToRelease.add(`post::${acct}::${body}`);
      }
    }
    for (const lockKey of lockKeysToRelease) {
      await releasePublishTaskLock(lockKey).catch(() => {});
    }
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
    return { ok: true };
  });
}

async function handleClearPendingReceipts() {
  return withScheduleMutation(async () => {
    const {
      publishLedger = [],
      __unwrittenReceipts__ = [],
      scheduledTasks = [],
    } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__", "scheduledTasks"]);

    const isPendingIssue = (item) => {
      if (!item || item.mode !== "真实发布") return false;
      if (item.submittedWithoutReceipt && !item.postUrl) return true;
      const hasDoc = Boolean(item.docUrl && item.targetCell && item.targetCell !== "-");
      return Boolean(hasDoc && item.postUrl && !item.writeBackOk);
    };
    const cellKey = (it) => (it && it.docUrl && it.targetCell && it.targetCell !== "-")
      ? `${it.docUrl}|${String(it.targetSheetId || "")}|${it.targetCell}`
      : "";

    const activeIds = new Set();
    const activeCellKeys = new Set();
    const clearedMap = new Map();
    const clearedAnonymous = [];

    for (const item of [...publishLedger, ...__unwrittenReceipts__]) {
      if (!item) continue;
      const isActive = Boolean(item.id && activePendingSubmissionIds.has(item.id));
      if (isActive && isPendingIssue(item)) {
        activeIds.add(item.id);
        const ck = cellKey(item);
        if (ck) activeCellKeys.add(ck);
        continue;
      }
      if (isPendingIssue(item) && !isActive) {
        if (item.id) {
          if (!clearedMap.has(item.id)) clearedMap.set(item.id, item);
        } else {
          clearedAnonymous.push(item);
        }
      }
    }

    const clearedEntries = [...clearedMap.values(), ...clearedAnonymous];
    const clearedIds = new Set(clearedMap.keys());
    const clearedScheduleIds = new Set(
      clearedEntries.map((e) => String(e.scheduleId || "").trim()).filter(Boolean)
    );

    const nextPublishLedger = publishLedger.filter((item) => !(isPendingIssue(item) && (!item.id || !activePendingSubmissionIds.has(item.id))));
    const nextUnwritten = __unwrittenReceipts__.filter((item) => {
      if (!item) return false;
      if (item.id && activePendingSubmissionIds.has(item.id)) return true;
      const ck = cellKey(item);
      return Boolean(ck && activeCellKeys.has(ck));
    });
    const remainingReceipts = [...nextPublishLedger, ...nextUnwritten];

    const nextScheduled = scheduledTasks.map((t) => {
      if (!t) return t;
      const matched = clearedScheduleIds.has(t.id) || clearedIds.has(t.id);
      if (!matched) return t;
      const remEntries = remainingReceipts.filter((r) => r && (r.scheduleId === t.id || r.id === t.id));
      if (remEntries.some((r) => isPendingIssue(r) || r.submittedWithoutReceipt)) {
        return t;
      }
      const remUrls = Array.from(new Set(remEntries.map((r) => String(r.postUrl || "").trim()).filter(Boolean)));
      if (t.submittedWithoutReceipt && remUrls.length === 0) {
        return {
          ...t,
          status: "error",
          submittedWithoutReceipt: false,
          postUrl: "",
          writeBackOk: false,
          writeBackError: "",
          error: "已一键清空待处理，可重新核对或排程",
          resolvedAt: Date.now(),
        };
      }
      const allSiblingsWrittenBack = remEntries.length > 0 && remEntries.every((r) => Boolean(r.writeBackOk));
      return {
        ...t,
        submittedWithoutReceipt: false,
        writeBackError: "",
        ...(remUrls.length > 0 ? { postUrl: remUrls.join("\n") } : {}),
        ...(allSiblingsWrittenBack ? { writeBackOk: true, ...(t.status === "error" ? { status: "done", error: "" } : {}) } : {}),
      };
    });

    await chrome.storage.local.set({
      publishLedger: nextPublishLedger,
      __unwrittenReceipts__: nextUnwritten,
      scheduledTasks: nextScheduled,
    });

    const lockKeysToRelease = new Set();
    for (const entry of clearedEntries) {
      if (!entry.submittedWithoutReceipt) continue;
      const acct = String(entry.resolvedAccount || entry.account || "").trim();
      const body = String(entry.fullContent || "").trim();
      if (!body) continue;
      const stillReferenced = remainingReceipts.some((item) =>
        item && item.mode === "真实发布" &&
        String(item.resolvedAccount || item.account || "").trim() === acct &&
        String(item.fullContent || "").trim() === body
      );
      if (!stillReferenced) {
        lockKeysToRelease.add(`post::${acct}::${body}`);
      }
    }
    for (const lockKey of lockKeysToRelease) {
      await releasePublishTaskLock(lockKey).catch(() => {});
    }

    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
    return { ok: true, cleared: clearedEntries.length, skippedActive: activeIds.size };
  });
}

function isVerifiedWeiboPostUrl(raw) {
  try {
    const url = new URL(String(raw || "").trim());
    if (!/^https?:$/.test(url.protocol)) return false;
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.replace(/\/+$/, "");
    if (host === "t.cn") return /^\/[A-Za-z0-9]+$/.test(path);
    if (host === "m.weibo.cn") return /^\/(?:status|detail|\d+)\/[A-Za-z0-9_-]+$/.test(path);
    if (host === "weibo.com" || host === "weibo.cn") {
      if (/^\/detail\/[A-Za-z0-9_-]+$/.test(path)) return true;
      const m = path.match(/^\/(\d+)\/([A-Za-z0-9_-]+)$/);
      if (!m) return false;
      return !/^(?:profile|follow|fans|home|about|info|manage|myfollow|mygroups|friends|like|likes|album|p|u|n)$/i.test(m[2]);
    }
    return false;
  } catch {
    return false;
  }
}

async function handleManualReceiptWriteBack(payload = {}) {
  const ledgerId = String(payload.ledgerId || "").trim();
  const postUrl = String(payload.postUrl || "").trim();
  if (!ledgerId) return { ok: false, error: "缺少账本记录编号" };
  if (!isVerifiedWeiboPostUrl(postUrl)) {
    return { ok: false, error: "请输入具体博文链接（账号主页不可作为回执）" };
  }
  if (activePendingSubmissionIds.has(ledgerId)) {
    return { ok: false, error: "该任务正在发布中，请等待流水线结束后再补录" };
  }
  const identity = (value) => {
    try {
      const url = new URL(value);
      return `${url.hostname.toLowerCase().replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`;
    } catch { return ""; }
  };
  const prepared = await withScheduleMutation(async () => {
    // 校验必须落在临界区内，避免"已写库、未加内存标记"窗口期被并发补录/解除。
    if (activePendingSubmissionIds.has(ledgerId)) {
      return { error: "该任务正在发布中，请等待流水线结束后再补录" };
    }
    const { publishLedger = [], __unwrittenReceipts__ = [], scheduledTasks = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__", "scheduledTasks"]);
    const entries = [...publishLedger, ...__unwrittenReceipts__];
    const copies = entries.filter((item) => item && item.id === ledgerId);
    const entry = copies[0];
    if (!entry || copies.some((item) => item.mode !== "真实发布" || item.writeBackOk || (!item.submittedWithoutReceipt && !item.postUrl))) {
      return { error: "记录不存在或状态不允许人工补录" };
    }
    if (copies.some((item) => item.postUrl && identity(item.postUrl) !== identity(postUrl))) {
      return { error: "该记录已有不同链接，拒绝覆盖" };
    }
    if (entries.some((item) => item && item.id !== ledgerId && item.postUrl && identity(item.postUrl) === identity(postUrl))) {
      return { error: "该微博链接已归属于其他记录" };
    }
    const hasDocTarget = Boolean(entry.docUrl && entry.targetCell && entry.targetCell !== "-");
    const savedUrl = copies.find((item) => item.postUrl)?.postUrl || postUrl;
    const scheduleId = String(entry.scheduleId || "").trim();
    const update = (item) => item && item.id === ledgerId
      ? { ...item, postUrl: savedUrl, submittedWithoutReceipt: false, ...(hasDocTarget ? {} : { writeBackOk: true, writeBackError: "" }) }
      : item;
    const updatedLedger = publishLedger.map(update);
    const updatedUnwritten = hasDocTarget
      ? __unwrittenReceipts__.map(update)
      : __unwrittenReceipts__.filter((item) => !item || item.id !== ledgerId);
    const updatedSiblings = scheduleId
      ? [...updatedLedger, ...updatedUnwritten].filter((item) => item && item.scheduleId === scheduleId)
      : [];
    const anySiblingStillPending = updatedSiblings.some((item) => item.submittedWithoutReceipt);
    const mergedSiblingUrls = Array.from(new Set(
      [savedUrl, ...updatedSiblings.map((item) => String(item.postUrl || "").trim())].filter(Boolean)
    )).join("\n");
    const nextScheduled = scheduleId
      ? scheduledTasks.map((item) => item && item.id === scheduleId
          ? {
              ...item,
              postUrl: mergedSiblingUrls || savedUrl,
              submittedWithoutReceipt: anySiblingStillPending,
              ...(hasDocTarget ? {} : { writeBackOk: !anySiblingStillPending, writeBackError: "" }),
            }
          : item)
      : scheduledTasks;
    await chrome.storage.local.set({ publishLedger: updatedLedger, __unwrittenReceipts__: updatedUnwritten, scheduledTasks: nextScheduled });
    return { entry: { ...entry, postUrl: savedUrl, scheduleId }, hasDocTarget };
  });
  if (prepared.error) return { ok: false, error: prepared.error };
  if (!prepared.hasDocTarget) {
    chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    return { ok: true, skippedWriteBack: true, postUrl: prepared.entry.postUrl };
  }
  return handleRetryWriteBack({ ...prepared.entry, ledgerId, scheduleId: prepared.entry.scheduleId || "", strictLedgerId: true });
}

let writeBackSerialQueue = Promise.resolve();
function withWriteBackLock(operation) {
  const run = writeBackSerialQueue.then(operation, operation);
  writeBackSerialQueue = run.then(() => undefined, () => undefined);
  return run;
}

const asyncWriteBackState = {
  pending: 0,
  total: 0,
  completed: 0,
  failed: 0,
  inFlightKeyCounts: new Map(),
  keepAliveTimer: null,
};

function startAsyncWriteBackKeepAlive() {
  if (asyncWriteBackState.keepAliveTimer) return;
  asyncWriteBackState.keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
}

function stopAsyncWriteBackKeepAlive() {
  if (asyncWriteBackState.keepAliveTimer) {
    clearInterval(asyncWriteBackState.keepAliveTimer);
    asyncWriteBackState.keepAliveTimer = null;
  }
}

async function executeSingleRowWriteBack(params) {
  return withWriteBackLock(async () => {
    const {
      bDocName,
      bDocUrl,
      bSheetId,
      bTask,
      combinedPostUrl,
      postUrl,
      bDryRun,
      preparedOnly,
      scheduled,
      allAccountsResolvedForRow,
      resolvedLedgerIds = [],
      resolvedAccts = [],
      resolvedEntryCount = 1,
      preferredDocTab = null,
      asyncMode = false,
      onProgress = null,
      onResolvedDocTab = null,
      manualImagesRequired = false,
    } = params;

    let writeBackOk = false;
    let writeBackError = "";
    let workingDocTab = preferredDocTab;
    let usedBgTencentTab = false;

    try {
      if (workingDocTab?.id) {
        const liveDocTabId = resolveLiveTabId(workingDocTab.id);
        const aliveDocTab = await chrome.tabs.get(liveDocTabId).catch(() => null);
        if (aliveDocTab?.id) workingDocTab = aliveDocTab;
        const targetDocBase = bDocUrl ? bDocUrl.split("?")[0].split("#")[0] : "";
        let tabQueryConflict = false;
        if (aliveDocTab?.url && bDocUrl) {
          try {
            const actualU = new URL(aliveDocTab.url);
            const wantedU = new URL(bDocUrl);
            for (const key of ["tab", "sheet", "sheetId", "docId", "id", "nodeId"]) {
              const w = wantedU.searchParams.get(key);
              const a = actualU.searchParams.get(key);
              if (w && a && w !== a) {
                tabQueryConflict = true;
                break;
              }
            }
          } catch (_) {}
        }
        if (!aliveDocTab || tabQueryConflict || (targetDocBase && aliveDocTab.url && !String(aliveDocTab.url).includes(targetDocBase))) {
          workingDocTab = null;
        } else if (aliveDocTab.discarded || aliveDocTab.status === "unloaded" || aliveDocTab.status === "loading") {
          await waitForTabLoaded(workingDocTab.id, 15000, false).catch(() => {});
        }
      }
      if (!workingDocTab?.id && bDocUrl) {
        let docTabCreated = false;
        workingDocTab = await findOrCreateTab(bDocUrl.split("?")[0], bDocUrl, false, () => {
          docTabCreated = true;
        });
        if (workingDocTab?.id) {
          const expectNav = docTabCreated || Boolean(workingDocTab.discarded || workingDocTab.status === "unloaded");
          await waitForTabLoaded(workingDocTab.id, 15000, expectNav).catch(() => {});
        }
      }
      if (!workingDocTab?.id) throw new Error("目标云文档未连接");
      if (typeof onProgress === "function") onProgress();

      let writeRes;
      if (isDingTalkDocUrl(bDocUrl)) {
        const dtWriteTab = await getOrCreateBackgroundDingTalkWriteTab(bDocUrl, workingDocTab);
        appendLog(
          dtWriteTab?.id !== workingDocTab.id
            ? "检测到您正在浏览钉钉文档，已启用专属后台页无感写回（云端实时同步到当前视图，不抢光标）"
            : "钉钉链接写回使用已打开的文档标签，不切换当前页面，也不移动鼠标",
          "info"
        );
        const dingTalkSignal = { aborted: false };
        let dtWriteTimer = null;
        try {
          writeRes = await Promise.race([
            writeDingTalkCellInTab(dtWriteTab.id, bTask.targetCell, combinedPostUrl, bSheetId, { signal: dingTalkSignal, snapshot: bTask.writeSnapshot || bTask }),
            new Promise((_, reject) => {
              dtWriteTimer = setTimeout(() => {
                dingTalkSignal.aborted = true;
                releaseStuckDingTalkWriteTab(dtWriteTab.id);
                reject(new Error("钉钉写回超时（45秒），请手动核对单元格"));
              }, 45000);
            }),
          ]);
        } finally {
          if (dtWriteTimer) clearTimeout(dtWriteTimer);
        }
      } else {
        const txWriteTab = await getOrCreateBackgroundTencentWriteTab(bDocUrl, workingDocTab);
        usedBgTencentTab = Boolean(txWriteTab?.id && txWriteTab.id !== workingDocTab.id);
        writeRes = await writeTencentCellQuietly(txWriteTab.id, bTask.targetCell, combinedPostUrl, bSheetId, bTask.writeSnapshot, bDocUrl);
      }
      if (!writeRes?.ok) throw new Error(writeRes?.error || "回写未验证成功");
      writeBackOk = true;
      if (!isDingTalkDocUrl(bDocUrl) && !usedBgTencentTab && writeRes?.tabId && workingDocTab?.id !== writeRes.tabId) {
        workingDocTab = { ...(workingDocTab || {}), id: writeRes.tabId };
      }
      if (typeof onResolvedDocTab === "function") {
        onResolvedDocTab(workingDocTab, usedBgTencentTab);
      }
      appendLog(
        resolvedEntryCount > 1
          ? `${asyncMode ? "[异步回写] " : ""}单元格 ${bTask.targetCell} [${bDocName}] 多账号链接写回成功（共 ${resolvedEntryCount} 条）`
          : `${asyncMode ? "[异步回写] " : ""}单元格 ${bTask.targetCell} [${bDocName}] 链接写回成功`,
        "success"
      );
    } catch (error) {
      writeBackError = error?.message || String(error);
      appendLog(
        `${asyncMode ? "[异步回写] " : ""}博文已发布，回执已保存，但 ${bTask.targetCell} 回写失败: ${writeBackError}。请补写链接，不要重新发布`,
        "error"
      );
    }

    if (scheduled && allAccountsResolvedForRow) {
      await updateScheduledTask(bTask.id, { writeBackOk, writeBackError, writeBackPending: false });
      chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    }
    const ledgerIdSet = new Set(resolvedLedgerIds);
    const acctSet = new Set(resolvedAccts);
    await withScheduleMutation(async () => {
      const { publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["publishLedger", "__unwrittenReceipts__"]);
      const nextLedger = publishLedger.map((item) =>
        ledgerIdSet.has(item.id) ? { ...item, writeBackOk, writeBackError, writeBackPending: false } : item
      );
      const nextUnwritten = writeBackOk
        ? __unwrittenReceipts__.filter((item) => !(
            item.docUrl === bDocUrl &&
            item.targetCell === bTask.targetCell &&
            String(item.targetSheetId || "") === String(bSheetId || "") &&
            acctSet.has(item.resolvedAccount) &&
            item.fullContent === bTask.content
          ))
        : __unwrittenReceipts__.map((item) =>
            ledgerIdSet.has(item.id) ? { ...item, writeBackOk, writeBackError, writeBackPending: false } : item
          );
      await chrome.storage.local.set({ publishLedger: nextLedger, __unwrittenReceipts__: nextUnwritten });
    });
    chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
    chrome.runtime.sendMessage({
      action: "TASK_ITEM_COMPLETED",
      payload: {
        row: bTask.row,
        targetCell: bTask.targetCell,
        postUrl,
        docId: bTask.docId,
        docUrl: bDocUrl,
        targetSheetId: bSheetId,
        dryRun: bDryRun,
        preparedOnly,
        writeBackOk,
        writeBackPending: false,
        writeBackError,
        manualImagesRequired,
      },
    }).catch(() => {});

    return { writeBackOk, writeBackError };
  });
}

function enqueueAsyncWriteBack(params) {
  const dedupeKey = `${params.bDocUrl || ""}|${params.bSheetId || ""}|${params.bTask?.targetCell || ""}`;
  if (asyncWriteBackState.pending === 0) {
    asyncWriteBackState.total = 0;
    asyncWriteBackState.completed = 0;
    asyncWriteBackState.failed = 0;
  }
  asyncWriteBackState.pending += 1;
  asyncWriteBackState.total += 1;
  asyncWriteBackState.inFlightKeyCounts.set(dedupeKey, (asyncWriteBackState.inFlightKeyCounts.get(dedupeKey) || 0) + 1);
  startAsyncWriteBackKeepAlive();

  const reportRunning = (stageText) => {
    const doneNow = asyncWriteBackState.completed + asyncWriteBackState.failed;
    const pct = asyncWriteBackState.total > 0 ? Math.min(99, Math.round((doneNow / asyncWriteBackState.total) * 100)) : 0;
    reportGlobalJobProgress("asyncWriteBack", {
      label: "异步文档回写",
      stage: stageText,
      percentage: pct,
      isRunning: true,
      status: "running",
    });
  };
  reportRunning(`待回写 ${asyncWriteBackState.pending} 项 · [${params.bDocName}] ${params.bTask?.targetCell || ""}`);

  const promise = executeSingleRowWriteBack({
    ...params,
    asyncMode: true,
    onProgress: () => {
      reportRunning(`正在回写 [${params.bDocName}] ${params.bTask?.targetCell || ""} (剩余 ${asyncWriteBackState.pending} 项)...`);
    },
  })
    .then((res) => {
      if (res?.writeBackOk) asyncWriteBackState.completed += 1;
      else asyncWriteBackState.failed += 1;
      return res;
    })
    .catch((err) => {
      asyncWriteBackState.failed += 1;
      appendLog(`[异步回写] 异常: ${err?.message || err}`, "error");
      return { writeBackOk: false, writeBackError: err?.message || String(err) };
    })
    .finally(() => {
      asyncWriteBackState.pending = Math.max(0, asyncWriteBackState.pending - 1);
      const nextCnt = (asyncWriteBackState.inFlightKeyCounts.get(dedupeKey) || 1) - 1;
      if (nextCnt <= 0) asyncWriteBackState.inFlightKeyCounts.delete(dedupeKey);
      else asyncWriteBackState.inFlightKeyCounts.set(dedupeKey, nextCnt);

      if (asyncWriteBackState.pending === 0) {
        stopAsyncWriteBackKeepAlive();
        const okCount = asyncWriteBackState.completed;
        const failCount = asyncWriteBackState.failed;
        reportGlobalJobProgress("asyncWriteBack", {
          label: "异步文档回写",
          stage: failCount > 0 ? `完成 ${okCount} 条，失败 ${failCount} 条（可补写）` : `已异步回写 ${okCount} 条`,
          percentage: 100,
          isRunning: false,
          status: failCount > 0 ? "error" : "done",
        });
      } else {
        reportRunning(`后台回写中（剩余 ${asyncWriteBackState.pending} 项）...`);
      }
    });

  return promise;
}

async function handleRetryWriteBack(payload = {}) {
  return withWriteBackLock(() => handleRetryWriteBackInner(payload));
}

async function handleRetryWriteBackInner(payload = {}) {
  const docUrl = String(payload.docUrl || "").trim();
  const origTargetCell = String(payload.targetCell || "").trim();
  const overrideCell = String(payload.overrideTargetCell || "").trim().toUpperCase();
  const targetCell = /^[A-Z]+[1-9]\d*$/.test(overrideCell) ? overrideCell : origTargetCell;
  const targetSheetId = String(payload.targetSheetId || "").trim();
  const postUrl = String(payload.postUrl || "").trim();
  const scheduleId = String(payload.scheduleId || "").trim();
  const ledgerId = String(payload.ledgerId || "").trim();
  const docName = String(payload.docName || "云文档").trim();

  if (!docUrl || !docUrl.startsWith("http")) {
    return { ok: false, error: "缺少有效的云文档链接，无法补写" };
  }
  if (!targetCell || targetCell === "-") {
    return { ok: false, error: "缺少目标回写单元格坐标" };
  }
  const validUrlLineRe = /^https?:\/\/(?:www\.)?(?:weibo\.com|m\.weibo\.cn|weibo\.cn|t\.cn)\/\S+$/i;
  const inputUrlLines = postUrl.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (inputUrlLines.length === 0 || !inputUrlLines.every((u) => validUrlLineRe.test(u))) {
    return { ok: false, error: "缺少有效的微博回执链接，已拒绝补写" };
  }

  let writeValue = inputUrlLines.join("\n");
  let peerUrlsSet = new Set(inputUrlLines);
  let anchorContent = "";
  const splitValidUrlLines = (raw) => String(raw || "").split(/\r?\n/).map((s) => s.trim()).filter((u) => validUrlLineRe.test(u) && !/mock_dryrun_/i.test(u));
  const entryMatchesUrls = (entryPostUrl) => {
    const lines = String(entryPostUrl || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return lines.length > 0 && lines.every((u) => peerUrlsSet.has(u));
  };
  try {
    const preStored = await chrome.storage.local.get(["scheduledTasks", "publishLedger", "__unwrittenReceipts__"]);
    const allPre = [...(preStored.publishLedger || []), ...(preStored.__unwrittenReceipts__ || []), ...(preStored.scheduledTasks || [])];
    const anchorRecord = allPre.find((u) => u && ((ledgerId && u.id === ledgerId) || (scheduleId && (u.id === scheduleId || u.scheduleId === scheduleId))));
    const anchorScheduleId = String(scheduleId || anchorRecord?.scheduleId || "").trim();
    anchorContent = String(anchorRecord?.fullContent || anchorRecord?.content || "").trim();
    const seenPeerIds = new Set();
    const sameCellPeers = allPre.filter((u) => {
      if (!u || u.docUrl !== docUrl || u.targetCell !== origTargetCell) return false;
      if (String(u.targetSheetId || "") !== targetSheetId) return false;
      if (u.dryRun === true) return false;
      if (u.mode && u.mode !== "真实发布") return false;
      if (splitValidUrlLines(u.postUrl).length === 0) return false;
      // 仅聚合同一排程或同一文案的兄弟账号，避免跨日复用单元格时混入历史旧链
      const itemSchedId = String(u.scheduleId || (String(u.id || "").startsWith("sched_") ? u.id : "")).trim();
      if (anchorScheduleId && itemSchedId && itemSchedId !== anchorScheduleId) return false;
      if (anchorContent && (u.fullContent || u.content) && String(u.fullContent || u.content).trim() !== anchorContent) return false;
      if (u.id) {
        if (seenPeerIds.has(u.id)) return false;
        seenPeerIds.add(u.id);
      }
      return true;
    });
    if (sameCellPeers.length > 1) {
      for (const peer of sameCellPeers) {
        for (const line of splitValidUrlLines(peer.postUrl)) {
          peerUrlsSet.add(line);
        }
      }
      writeValue = Array.from(peerUrlsSet).join("\n");
    }
  } catch (_) {}

  let writeBackOk = false;
  let writeBackError = "";
  try {
    let docTabCreated = false;
    const docTab = await findOrCreateTab(docUrl.split("?")[0], docUrl, false, () => {
      docTabCreated = true;
    });
    if (!docTab?.id) throw new Error("目标云文档未连接");
    const expectNav = docTabCreated || Boolean(docTab.discarded || docTab.status === "unloaded");
    await waitForTabLoaded(docTab.id, 15000, expectNav).catch(() => {});

    let writeRes;
    if (isDingTalkDocUrl(docUrl)) {
      const stored = await chrome.storage.local.get(["scheduledTasks", "publishLedger", "__unwrittenReceipts__"]);
      const matched = [...(stored.scheduledTasks || []), ...(stored.publishLedger || []), ...(stored.__unwrittenReceipts__ || [])]
        .filter((item) => item && ((scheduleId && (item.id === scheduleId || item.scheduleId === scheduleId)) || (ledgerId && item.id === ledgerId)) &&
          item.docUrl === docUrl && item.targetCell === origTargetCell && String(item.targetSheetId || "") === targetSheetId && entryMatchesUrls(item.postUrl));
      const entry = matched.find((e) => e.writeSnapshot) || matched[0];
      const snapshot = entry?.writeSnapshot || (entry && { account: entry.account, content: entry.fullContent || entry.content });
      const dtWriteTab = await getOrCreateBackgroundDingTalkWriteTab(docUrl, docTab);
      const dingTalkSignal = { aborted: false };
      let retryDtTimer = null;
      try {
        writeRes = await Promise.race([
          writeDingTalkCellInTab(dtWriteTab.id, targetCell, writeValue, targetSheetId, { signal: dingTalkSignal, snapshot }),
          new Promise((_, reject) => {
            retryDtTimer = setTimeout(() => {
              dingTalkSignal.aborted = true;
              releaseStuckDingTalkWriteTab(dtWriteTab.id);
              reject(new Error("钉钉补写超时（45秒），请手动核对单元格"));
            }, 45000);
          }),
        ]);
      } finally {
        if (retryDtTimer) clearTimeout(retryDtTimer);
      }
    } else {
      const { scheduledTasks = [], publishLedger = [], __unwrittenReceipts__ = [] } = await chrome.storage.local.get(["scheduledTasks", "publishLedger", "__unwrittenReceipts__"]);
      const matched = [...scheduledTasks, ...publishLedger, ...__unwrittenReceipts__].filter((entry) => entry &&
        ((scheduleId && (entry.id === scheduleId || entry.scheduleId === scheduleId)) || (ledgerId && entry.id === ledgerId)) &&
        entry.docUrl === docUrl && entry.targetCell === origTargetCell &&
        String(entry.targetSheetId || "") === targetSheetId && entryMatchesUrls(entry.postUrl));
      const saved = matched.find((e) => e.writeSnapshot) || matched[0];
      let effectiveSnapshot = saved?.writeSnapshot;
      if (effectiveSnapshot && overrideCell && overrideCell !== origTargetCell) {
        const colMatch = overrideCell.match(/^[A-Z]+/);
        if (colMatch) {
          const overrideCol0 = Array.from(colMatch[0]).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
          effectiveSnapshot = { ...effectiveSnapshot, linkCol: overrideCol0 };
        }
      }
      const txWriteTab = await getOrCreateBackgroundTencentWriteTab(docUrl, docTab);
      writeRes = await writeTencentCellQuietly(txWriteTab.id, targetCell, writeValue, targetSheetId, effectiveSnapshot, docUrl);
    }
    if (!writeRes?.ok) throw new Error(writeRes?.error || "回写未验证成功");
    writeBackOk = true;
    appendLog(`[${docName}] 单元格 ${targetCell} 补写成功: ${writeValue}`, "success");
  } catch (err) {
    writeBackError = err?.message || String(err);
    appendLog(`[${docName}] 单元格 ${targetCell} 补写失败: ${writeBackError}`, "error");
  }

  await withScheduleMutation(async () => {
    const {
      scheduledTasks = [],
      publishLedger = [],
      __unwrittenReceipts__ = [],
    } = await chrome.storage.local.get(["scheduledTasks", "publishLedger", "__unwrittenReceipts__"]);

    const linkedScheduleId = scheduleId || [...publishLedger, ...__unwrittenReceipts__]
      .find((entry) => entry && ledgerId && entry.id === ledgerId)?.scheduleId || "";
    const matchesEntry = (entry) => {
      if (!entry) return false;
      const idHit = Boolean((scheduleId && entry.id === scheduleId) || (ledgerId && entry.id === ledgerId));
      const sameTarget = entryMatchesUrls(entry.postUrl) && entry.targetCell === origTargetCell && entry.docUrl === docUrl &&
        String(entry.targetSheetId || "") === targetSheetId;
      const linked = linkedScheduleId && (entry.id === linkedScheduleId || entry.scheduleId === linkedScheduleId);
      // 旧账本没有 scheduleId，按同一回执链接及完整目标关联，不能仅凭单元格关联。
      const legacyReceipt = scheduleId && !entry.scheduleId && sameTarget;
      if (sameTarget) return (scheduleId || ledgerId) ? Boolean(idHit || linked || legacyReceipt || peerUrlsSet.size > 1) : true;
      // 只兼容旧记录缺少子表标识；编号相同也不能修改其他回执或子表。
      return idHit && entry.docUrl === docUrl && entry.targetCell === origTargetCell &&
        entryMatchesUrls(entry.postUrl) && !entry.targetSheetId;
    };

    const nextTargetCell = writeBackOk ? targetCell : origTargetCell;
    const overrideCol0 = (writeBackOk && overrideCell && overrideCell !== origTargetCell)
      ? (() => {
          const m = overrideCell.match(/^[A-Z]+/);
          return m ? Array.from(m[0]).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : -1;
        })()
      : -1;
    const patchSnapshotCol = (snap) => (snap && overrideCol0 >= 0 ? { ...snap, linkCol: overrideCol0 } : snap);
    const hasPendingCellSibling = [...publishLedger, ...__unwrittenReceipts__].some((u) => {
      if (!u || u.mode !== "真实发布" || !u.submittedWithoutReceipt) return false;
      if (u.docUrl !== docUrl || u.targetCell !== origTargetCell || String(u.targetSheetId || "") !== targetSheetId) return false;
      // 与 sameCellPeers 保持一致的同源过滤，避免跨日复用单元格时被历史待核对记录永久卡死
      if (linkedScheduleId && u.scheduleId && String(u.scheduleId) !== linkedScheduleId) return false;
      if (anchorContent && (u.fullContent || u.content) && String(u.fullContent || u.content).trim() !== anchorContent) return false;
      return true;
    });
    const shouldUpdateItem = (item) => {
      if (!matchesEntry(item)) return false;
      // 补写失败时，绝不把同格已写回成功的兄弟账号翻回 writeBackOk: false
      if (!writeBackOk && item.writeBackOk === true) return false;
      return true;
    };
    const nextScheduled = scheduledTasks.map((t) => {
      if (!shouldUpdateItem(t)) return t;
      if (typeof ReceiptStore !== "undefined" && typeof ReceiptStore.reconcileScheduledTaskReceipt === "function") {
        return ReceiptStore.reconcileScheduledTaskReceipt(t, {
          writeBackOk,
          writeBackError,
          hasPendingSibling: hasPendingCellSibling,
          nextTargetCell,
          patchSnapshotCol,
        });
      }
      const effectiveWbOk = writeBackOk && !hasPendingCellSibling;
      return {
        ...t,
        ...(effectiveWbOk && t.status === "error" ? { status: "done", error: "" } : {}),
        targetCell: nextTargetCell,
        writeBackOk: effectiveWbOk,
        writeBackError: effectiveWbOk ? "" : (writeBackError || (hasPendingCellSibling ? "同单元格仍有待核对账号，待补全后完成写回" : "")),
        ...(t.writeSnapshot ? { writeSnapshot: patchSnapshotCol(t.writeSnapshot) } : {}),
      };
    });
    const nextLedger = publishLedger.map((item) => (
      shouldUpdateItem(item)
        ? {
            ...item,
            targetCell: nextTargetCell,
            writeBackOk,
            writeBackError,
            ...(item.writeSnapshot ? { writeSnapshot: patchSnapshotCol(item.writeSnapshot) } : {}),
          }
        : item
    ));
    const existingLedgerIds = new Set(nextLedger.map((item) => item?.id).filter(Boolean));
    for (const retainedEntry of __unwrittenReceipts__.filter(shouldUpdateItem)) {
      const rid = retainedEntry?.id;
      if (rid && !existingLedgerIds.has(rid)) {
        existingLedgerIds.add(rid);
        nextLedger.unshift({
          ...retainedEntry,
          targetCell: nextTargetCell,
          writeBackOk,
          writeBackError,
          ...(retainedEntry.writeSnapshot ? { writeSnapshot: patchSnapshotCol(retainedEntry.writeSnapshot) } : {}),
        });
      }
    }
    const cappedNextLedger = nextLedger.slice(0, 500);
    const evictedUnwritten = nextLedger
      .slice(500)
      .filter((item) => item && item.mode === "真实发布" && (item.submittedWithoutReceipt || (item.postUrl && !item.writeBackOk)));
    const baseNextUnwritten = writeBackOk
      ? __unwrittenReceipts__.filter((u) => payload.strictLedgerId
          ? !matchesEntry(u)
          : !(matchesEntry(u) || (u && entryMatchesUrls(u.postUrl) && u.targetCell === origTargetCell &&
              u.docUrl === docUrl && String(u.targetSheetId || "") === targetSheetId)))
      : __unwrittenReceipts__.map((item) => shouldUpdateItem(item) ? { ...item, writeBackOk, writeBackError } : item);
    const seenUnwrittenIds = new Set();
    const nextUnwritten = [...evictedUnwritten, ...baseNextUnwritten].filter((item) => {
      if (!item) return false;
      if (!item.id) return true;
      if (seenUnwrittenIds.has(item.id)) return false;
      seenUnwrittenIds.add(item.id);
      return true;
    });

    await chrome.storage.local.set({
      scheduledTasks: nextScheduled,
      publishLedger: cappedNextLedger,
      __unwrittenReceipts__: nextUnwritten,
    });
  });

  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  chrome.runtime.sendMessage({ action: "LEDGER_UPDATED" }).catch(() => {});
  return writeBackOk ? { ok: true, targetCell } : { ok: false, error: writeBackError };
}

async function handleFetchPreviewImage(imageUrl, docUrl) {
  const cleanUrl = String(imageUrl || "").trim().replace(/&amp;/g, "&");
  if (!cleanUrl) return { dataUrl: "" };
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(cleanUrl)) {
    return { dataUrl: cleanUrl };
  }
  if (cleanUrl.startsWith(LOCAL_IMG_URI_PREFIX)) {
    const asset = await loadLocalImageAsset(cleanUrl);
    return { dataUrl: asset?.dataUrl || "" };
  }

  const cleanDocUrl = String(docUrl || "").trim();
  const isDingTalkImg = isDingTalkDocUrl(cleanUrl);

  async function tryDocTabDownload() {
    if (!cleanDocUrl.startsWith("http") && !isDingTalkImg) return "";
    try {
      const tabs = await chrome.tabs.query({});
      let matchedTab = null;
      if (cleanDocUrl.startsWith("http")) {
        const targetUrl = new URL(cleanDocUrl);
        const targetHost = targetUrl.hostname.toLowerCase();
        const targetPath = targetUrl.pathname;
        matchedTab = tabs.find((tab) => {
          if (!tab.url || isProtectedBrowserUrl(tab.url)) return false;
          try {
            const parsed = new URL(tab.url);
            return parsed.hostname.toLowerCase() === targetHost && parsed.pathname === targetPath;
          } catch (_) {
            return false;
          }
        });
      }
      if (!matchedTab && isDingTalkImg) {
        matchedTab = tabs.find((tab) => tab.url && !isProtectedBrowserUrl(tab.url) && isDingTalkDocUrl(tab.url));
      }
      if (matchedTab) {
        const items = await downloadImagesViaDocTab(matchedTab.id, cleanDocUrl || matchedTab.url, [cleanUrl]);
        if (items && items[0]?.dataUrl) {
          return items[0].dataUrl;
        }
      }
    } catch (err) {
      console.warn("handleFetchPreviewImage doc tab fallback failed:", err);
    }
    return "";
  }

  // 钉钉图片在扩展后台直接 fetch 会因跨站缺少 SameSite=Lax Cookie 返回 HTTP 200 的「暂无权限访问」占位图，
  // 因此必须优先在已打开的钉钉文档标签页同源上下文中拉取。
  if (isDingTalkImg) {
    const tabDataUrl = await tryDocTabDownload();
    if (tabDataUrl) return { dataUrl: tabDataUrl };
  }

  let effectiveUrl = cleanUrl;
  const driveMatch = cleanUrl.match(/^https?:\/\/drive\.docs\.qq\.com\/([a-f0-9]{16,})(?:$|\?)/i);
  if (driveMatch && !cleanUrl.includes("sign=")) {
    const tabs = await chrome.tabs.query({}).catch(() => []);
    const docTab = tabs.find((tab) => tab.url && !isProtectedBrowserUrl(tab.url) && tab.url.includes("docs.qq.com/"));
    if (docTab?.id) {
      const resolved = await resolveDriveUrlsInDocTab(docTab.id, cleanDocUrl || docTab.url, [driveMatch[1]]);
      if (resolved[driveMatch[1].toLowerCase()]) {
        effectiveUrl = resolved[driveMatch[1].toLowerCase()];
      }
    }
  }

  let direct = await fetchImageAsBase64(effectiveUrl);
  if ((!direct || !direct.dataUrl) && driveMatch) {
    const tabs = await chrome.tabs.query({}).catch(() => []);
    const docTab = tabs.find((tab) => tab.url && !isProtectedBrowserUrl(tab.url) && tab.url.includes("docs.qq.com/"));
    if (docTab?.id) {
      const resolved = await resolveDriveUrlsInDocTab(docTab.id, cleanDocUrl || docTab.url, [driveMatch[1]]);
      const refreshedUrl = resolved[driveMatch[1].toLowerCase()];
      if (refreshedUrl && refreshedUrl !== effectiveUrl) {
        direct = await fetchImageAsBase64(refreshedUrl);
      }
    }
  }
  if (direct && direct.dataUrl) {
    return { dataUrl: direct.dataUrl };
  }

  if (!isDingTalkImg) {
    const tabDataUrl = await tryDocTabDownload();
    if (tabDataUrl) return { dataUrl: tabDataUrl };
  }

  return { dataUrl: "" };
}

async function handleAddScheduleTasks(newTasks) {
  ensureScheduleHeartbeat();
  if (!Array.isArray(newTasks)) throw new Error("定时任务格式无效");
  const { addedTasks, finalTasks } = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const ids = new Set(scheduledTasks.map((task) => task.id));
    const added = newTasks.map((task, index) => {
      if (!task || typeof task.content !== "string" || !task.content.trim()) throw new Error("定时任务正文不能为空");
      if (!Number.isFinite(task.fireAtTimestamp) || task.fireAtTimestamp <= 0) throw new Error("定时任务时间无效");
      const id = task.id || `sched_${Date.now()}_${index}_${Math.random().toString(36).substring(2, 8)}`;
      const reservedAlarmNames = new Set([HEARTBEAT_ALARM_NAME, MAINTENANCE_ALARM_NAME, "topicPinTick", "topicMonitorTick", "hotsearchOcrIdleClose", "hotsearchBoardWatchTick"]);
      if (typeof id !== "string" || ids.has(id) || reservedAlarmNames.has(id)) throw new Error("定时任务ID重复或无效");
      ids.add(id);
      return {
        ...task,
        id,
        status: "pending",
        error: "",
        postUrl: "",
        firingAt: 0,
        completedAt: 0,
        resolvedAt: 0,
        submittedWithoutReceipt: false,
        writeBackOk: false,
        writeBackError: "",
        dryRun: task.dryRun !== false,
      };
    });
    const merged = pruneExpiredDoneSchedules([...scheduledTasks, ...added]).tasks;
    // 待核对及待补写无条件保留，数量上限仅适用于可安全清理的完成历史。
    const needsFollowUp = (t) => t && (t.submittedWithoutReceipt || (t.postUrl && !t.writeBackOk && t.dryRun !== true && !t.preparedOnly && !/mock_dryrun_/i.test(String(t.postUrl))));
    const doneTasks = merged.filter((t) => t && t.status === "done" && !needsFollowUp(t));
    let nextTasks = merged;
    if (doneTasks.length > 300) {
      const keepDoneIds = new Set(
        doneTasks
          .slice()
          .sort((a, b) => Number(b.fireAtTimestamp || b.createdAt || 0) - Number(a.fireAtTimestamp || a.createdAt || 0))
          .slice(0, 300)
          .map((t) => t.id)
      );
      nextTasks = merged.filter((t) => !t || t.status !== "done" || needsFollowUp(t) || keepDoneIds.has(t.id));
    }
    await chrome.storage.local.set({ scheduledTasks: nextTasks });
    await Promise.all(added.map((task) => armSchedule(task)));
    return { addedTasks: added, finalTasks: nextTasks };
  });
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  if (addedTasks.some((task) => task.fireAtTimestamp <= Date.now())) {
    sweepAndRunDueSchedules().catch((error) => appendLog(`调度启动失败: ${error.message}`, "error"));
  }
  return { added: addedTasks.length, scheduledTasks: finalTasks };
}

async function armSchedule(task) {
  await chrome.alarms.clear(task.id);
  if (task.fireAtTimestamp <= Date.now()) return;
  await chrome.alarms.create(task.id, { when: task.fireAtTimestamp });
  const delayMs = task.fireAtTimestamp - Date.now();
  if (delayMs > 0 && delayMs <= 65000) {
    setTimeout(() => sweepAndRunDueSchedules().catch((error) =>
      appendLog(`短时排程唤醒失败: ${error.message}`, "error")), delayMs + 200);
  }
}

async function handleFireScheduleNow(taskId) {
  return handleBatchFireSchedule([taskId]);
}

async function handleCancelScheduleTask(taskId) {
  return handleBatchCancelSchedule([taskId]);
}

async function handleBatchCancelSchedule(taskIds) {
  if (!Array.isArray(taskIds) || !taskIds.length) return { canceled: 0 };
  const canceled = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    if (scheduledTasks.some((task) => taskIds.includes(task.id) && task.status === "firing")) {
      throw new Error("发布中的任务不能删除，请先停止并等待当前处理结束");
    }
    const reservedAlarmNames = new Set([HEARTBEAT_ALARM_NAME, MAINTENANCE_ALARM_NAME, "topicPinTick", "topicMonitorTick", "hotsearchOcrIdleClose", "hotsearchBoardWatchTick"]);
    const removedIds = scheduledTasks
      .filter((task) => task && taskIds.includes(task.id) && !reservedAlarmNames.has(task.id))
      .map((task) => task.id);
    const remaining = scheduledTasks.filter((task) => !taskIds.includes(task.id));
    await chrome.storage.local.set({ scheduledTasks: remaining });
    await Promise.all(removedIds.map((id) => chrome.alarms.clear(id)));
    return scheduledTasks.length - remaining.length;
  });
  removeScheduleTasksFromQueue(taskIds);
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  return { canceled };
}

async function handleBatchFireSchedule(taskIds) {
  if (!Array.isArray(taskIds) || !taskIds.length) return { queued: 0 };
  await stateReady;

  // 若当前已有任务在执行或排队中，直接加入排队队列（方案 A），不阻断用户操作
  if (state.isRunning || pipelineReservation || pipelineQueue.length > 0) {
    const { schedulePaused = false } = await chrome.storage.local.get(["schedulePaused"]);
    if (schedulePaused) {
      throw new Error("定时队列当前已暂停，请先恢复定时后再执行立即发布");
    }
    const queuedTargets = await withScheduleMutation(async () => {
      const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
      const selected = scheduledTasks.filter((task) => taskIds.includes(task.id));
      if (!selected.length) throw new Error("未找到该定时任务");
      if (selected.some((task) => !["pending", "error"].includes(task.status))) {
        throw new Error("所选任务包含发布中或已完成项，不可重复发布");
      }
      if (selected.some((task) => task.queuedImmediate || isScheduleTaskQueued(task.id))) {
        throw new Error("所选任务已在排队队列中，请勿重复提交");
      }
      const selectedIdSet = new Set(selected.map((t) => t.id));
      await chrome.storage.local.set({
        scheduledTasks: scheduledTasks.map((task) => (selectedIdSet.has(task.id) ? { ...task, queuedImmediate: true } : task)),
      });
      await Promise.all(selected.map((task) => chrome.alarms.clear(task.id)));
      return selected;
    });
    pipelineQueue.push({
      id: `q_sched_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      kind: "schedule_fire",
      taskIds: queuedTargets.map((t) => t.id),
      createdAt: Date.now(),
    });
    const pos = pipelineQueue.length;
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    syncPipelineQueueProgress();
    appendLog(`当前有任务执行中，已将 ${queuedTargets.length} 条任务加入排队队列（第 ${pos} 位），完成后将自动发布`, "info");
    if (!state.isRunning && !pipelineReservation && !pipelineQueueDraining) {
      Promise.resolve().then(() => drainPipelineQueue().catch(() => {}));
    }
    return { queued: queuedTargets.length, deferred: true, queuePosition: pos };
  }

  // 同步占坑，防止同 tick 并发点击两次立即发布同时进入执行分支
  const reservation = {};
  pipelineReservation = reservation;
  try {
    const { dryRun: globalDryRun, silentMode, schedulePaused = false } = await chrome.storage.local.get(["dryRun", "silentMode", "schedulePaused"]);
    if (schedulePaused) {
      throw new Error("定时队列当前已暂停，请先恢复定时后再执行立即发布");
    }
    const targets = await withScheduleMutation(async () => {
      const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
      const selected = scheduledTasks.filter((task) => taskIds.includes(task.id));
      if (!selected.length) throw new Error("未找到该定时任务");
      if (selected.some((task) => !["pending", "error"].includes(task.status))) {
        throw new Error("所选任务包含发布中或已完成项，不可重复发布");
      }
      const claimed = selected.map((task) => ({ ...task, status: "firing", queuedImmediate: false, firingAt: Date.now(), fromSchedule: true,
        dryRun: typeof task.dryRun === "boolean" ? task.dryRun : globalDryRun !== false }));
      await chrome.storage.local.set({ scheduledTasks: scheduledTasks.map((task) => claimed.find((item) => item.id === task.id) || task) });
      await Promise.all(claimed.map((task) => chrome.alarms.clear(task.id)));
      return claimed;
    });
    chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
    const run = async () => {
      let error = "任务未完成，请核对运行日志";
      const startedScheduleIds = new Set();
      try {
        await startPipeline({ dryRun: globalDryRun !== false, useTaskDryRun: true,
          silentMode: silentMode !== false, asyncWriteBack: true, selectedTasks: targets, __startedScheduleIds: startedScheduleIds }, reservation);
      } catch (pipelineError) {
        error = pipelineError.message;
        appendLog(`立即发布异常: ${error}`, "error");
      } finally {
        try { await finalizeScheduledBatch(targets.map((task) => task.id), error, startedScheduleIds); }
        finally {
          if (pipelineReservation === reservation) pipelineReservation = null;
          scheduleNextPipelineDrain();
        }
      }
    };
    run().catch((error) => console.error("保存排程执行结果失败:", error));
    return { queued: targets.length, deferred: false };
  } catch (error) {
    if (pipelineReservation === reservation) pipelineReservation = null;
    scheduleNextPipelineDrain();
    throw error;
  }
}

async function handleUpdateScheduleTask(taskId, updates) {
  if (!updates || typeof updates !== "object" || Array.isArray(updates)) throw new Error("任务更新格式无效");
  const rescheduled = updates.fireAtTimestamp != null;
  if (rescheduled && (!Number.isFinite(updates.fireAtTimestamp) || updates.fireAtTimestamp <= 0)) throw new Error("定时任务时间无效");
  if ("account" in updates && typeof updates.account !== "string") throw new Error("账号格式无效");
  if ("content" in updates && (typeof updates.content !== "string" || !updates.content.trim())) throw new Error("正文不能为空");
  if ("dryRun" in updates && typeof updates.dryRun !== "boolean") throw new Error("演练模式参数无效");
  if ("imgUrls" in updates && !Array.isArray(updates.imgUrls)) throw new Error("配图列表格式无效");
  if (updates.poll && (!Array.isArray(updates.poll.options) || updates.poll.options.filter(Boolean).length < 2)) throw new Error("投票至少需要两个选项");
  const sanitizedImgUrls = "imgUrls" in updates
    ? Array.from(new Set(updates.imgUrls.map((u) => String(u || "").trim()).filter(Boolean))).slice(0, 9)
    : null;
  const task = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const current = scheduledTasks.find((item) => item.id === taskId);
    if (!current) throw new Error("未找到要修改的定时任务");
    if (current.status === "firing") throw new Error("任务正在发布中，不能编辑");
    if (current.status === "done") throw new Error("任务已完成，不能重新排程发布");
    const isDocLinked = Boolean(current.docUrl && current.targetCell && current.targetCell !== "-");
    const normEditText = (v) => String(v || "").replace(/\r\n/g, "\n").trim();
    const nextAccount = "account" in updates ? updates.account.trim() : current.account;
    const nextContent = "content" in updates ? updates.content.trim() : current.content;
    let overridePatch = {};
    if (isDocLinked) {
      const nextOverrides = (current.localOverrides && typeof current.localOverrides === "object")
        ? { ...current.localOverrides }
        : {};
      const origAccount = current.writeSnapshot && typeof current.writeSnapshot.account === "string"
        ? current.writeSnapshot.account.trim()
        : String(current.originalAccount ?? current.account ?? "").trim();
      const origContent = current.writeSnapshot && typeof current.writeSnapshot.content === "string"
        ? normEditText(current.writeSnapshot.content)
        : normEditText(current.originalContent ?? current.content);
      const origImgUrls = Array.isArray(current.originalImgUrls)
        ? current.originalImgUrls
        : (Array.isArray(current.imgUrls) ? current.imgUrls : []);

      if ("account" in updates) {
        const curAcctTrim = String(current.account || "").trim();
        if (nextAccount === origAccount) delete nextOverrides.account;
        else if (nextAccount !== curAcctTrim) nextOverrides.account = true;
      }
      if ("content" in updates) {
        const nextContentNorm = normEditText(nextContent);
        const curContentNorm = normEditText(current.content);
        if (nextContentNorm === origContent) delete nextOverrides.content;
        else if (nextContentNorm !== curContentNorm) nextOverrides.content = true;
      }
      if (sanitizedImgUrls !== null) {
        const imgsDiff = sanitizedImgUrls.length !== origImgUrls.length
          || sanitizedImgUrls.some((u, idx) => String(u || "") !== String(origImgUrls[idx] || ""));
        if (imgsDiff) nextOverrides.imgUrls = true;
        else delete nextOverrides.imgUrls;
      }
      const hasAnyOverride = Boolean(nextOverrides.account || nextOverrides.content || nextOverrides.imgUrls);
      overridePatch = {
        localOverrides: hasAnyOverride ? nextOverrides : null,
        ...(!current.writeSnapshot && nextOverrides.account && current.originalAccount == null ? { originalAccount: String(current.account || "").trim() } : {}),
        ...(!current.writeSnapshot && nextOverrides.content && current.originalContent == null ? { originalContent: String(current.content || "") } : {}),
        ...(nextOverrides.imgUrls && !Array.isArray(current.originalImgUrls) ? { originalImgUrls: [...origImgUrls] } : {}),
      };
    }
    const next = { ...current,
      ...("account" in updates ? { account: nextAccount } : {}),
      ...("content" in updates ? { content: nextContent } : {}),
      ...("dryRun" in updates ? { dryRun: updates.dryRun } : {}),
      ...(sanitizedImgUrls !== null ? { imgUrls: sanitizedImgUrls } : {}),
      ...("poll" in updates ? { poll: updates.poll } : {}),
      ...overridePatch,
      ...(rescheduled ? { fireAtTimestamp: updates.fireAtTimestamp,
        fireAtTime: updates.fireAtTime || new Date(updates.fireAtTimestamp).toLocaleString(),
        status: "pending", queuedImmediate: false, error: "", firingAt: 0, completedAt: 0, resolvedAt: 0 } : {}) };
    await chrome.storage.local.set({ scheduledTasks: scheduledTasks.map((item) => item.id === taskId ? next : item) });
    if (rescheduled) {
      removeScheduleTasksFromQueue([taskId]);
      await releasePublishTaskLock(`sched::${taskId}`);
      await armSchedule(next);
    }
    return next;
  });
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  if (rescheduled && task.fireAtTimestamp <= Date.now()) {
    sweepAndRunDueSchedules().catch((error) => appendLog(`调度启动失败: ${error.message}`, "error"));
  }
  return { ok: true, task };
}

async function handleClearAllSchedule() {
  const clearedIds = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    if (scheduledTasks.some((task) => task.status === "firing")) throw new Error("存在发布中任务，请停止并等待处理结束后再清空");
    await chrome.storage.local.set({ scheduledTasks: [] });
    await Promise.all(scheduledTasks.map((task) => chrome.alarms.clear(task.id)));
    return scheduledTasks.map((task) => task.id);
  });
  removeScheduleTasksFromQueue(clearedIds);
  ensureScheduleHeartbeat();
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  appendLog("已清空定时任务队列及对应闹钟", "warn");
}

async function handleClearDoneSchedule() {
  const result = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    let cleared = 0;
    let keptWriteBackFailed = 0;
    const remaining = [];
    for (const task of scheduledTasks) {
      if (task && task.status === "done") {
        const needsRetryWriteBack = task.submittedWithoutReceipt || (task.postUrl && !task.writeBackOk && task.dryRun === false && !task.preparedOnly
          && task.targetCell && task.targetCell !== "-" && task.docUrl);
        if (needsRetryWriteBack) {
          keptWriteBackFailed += 1;
          remaining.push(task);
        } else {
          cleared += 1;
        }
      } else {
        remaining.push(task);
      }
    }
    if (cleared > 0) {
      await chrome.storage.local.set({ scheduledTasks: remaining });
    }
    return { cleared, keptWriteBackFailed };
  });
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  if (result.cleared > 0) {
    appendLog(`已清理 ${result.cleared} 条已完成定时记录${result.keptWriteBackFailed > 0 ? `（保留 ${result.keptWriteBackFailed} 条待补写文档记录）` : ""}`, "info");
  }
  return result;
}

async function handleBatchRescheduleTasks(taskIds, options = {}) {
  if (!Array.isArray(taskIds) || !taskIds.length) return { updated: 0 };
  const delayMinutes = options.delayMinutes != null ? Number(options.delayMinutes) : null;
  const fixedTs = options.fireAtTimestamp != null ? Number(options.fireAtTimestamp) : null;
  if (delayMinutes != null && (!Number.isFinite(delayMinutes) || delayMinutes <= 0)) {
    throw new Error("推迟分钟数必须为正数");
  }
  if (fixedTs != null && (!Number.isFinite(fixedTs) || fixedTs <= 0)) {
    throw new Error("指定触发时间无效");
  }
  if (delayMinutes == null && fixedTs == null) {
    throw new Error("缺少改期参数");
  }

  const updatedTasks = await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    const selected = scheduledTasks.filter((t) => taskIds.includes(t.id));
    if (!selected.length) throw new Error("未找到要改期的定时任务");
    if (selected.some((t) => t.status === "firing")) {
      throw new Error("所选任务包含正在发布中的任务，无法改期");
    }
    const editable = selected.filter((t) => t.status === "pending" || t.status === "error");
    if (!editable.length) {
      throw new Error("所选任务均为已完成状态，无法改期");
    }

    const now = Date.now();
    const editableIds = new Set(editable.map((t) => t.id));
    const nextMap = new Map();
    const nextTasks = scheduledTasks.map((t) => {
      if (!editableIds.has(t.id)) return t;
      const baseTs = Math.max(now, Number(t.fireAtTimestamp || 0));
      const newTs = delayMinutes != null ? baseTs + delayMinutes * 60 * 1000 : fixedTs;
      const newTimeStr = options.fireAtTime || new Date(newTs).toLocaleString();
      const next = {
        ...t,
        fireAtTimestamp: newTs,
        fireAtTime: newTimeStr,
        status: "pending",
        queuedImmediate: false,
        error: "",
        firingAt: 0,
        completedAt: 0,
        resolvedAt: 0,
      };
      nextMap.set(t.id, next);
      return next;
    });

    // 认领锁必须与发布流程共用同一串行队列，避免与并发的 claim/release 互相覆盖。
    await withPublishClaim(async () => {
      const { __publishClaims__ = {} } = await chrome.storage.local.get(["__publishClaims__"]);
      const nextClaims = Object.fromEntries(
        Object.entries(__publishClaims__).filter(([key]) => !editableIds.has(key.replace(/^sched::/, "")))
      );
      await chrome.storage.local.set({ __publishClaims__: nextClaims });
    });
    await chrome.storage.local.set({ scheduledTasks: nextTasks });
    removeScheduleTasksFromQueue(Array.from(editableIds));
    await Promise.all(Array.from(nextMap.values(), (next) => armSchedule(next)));
    return Array.from(nextMap.values());
  });

  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
  if (updatedTasks.some((t) => t.fireAtTimestamp <= Date.now())) {
    sweepAndRunDueSchedules().catch((error) => appendLog(`调度启动失败: ${error.message}`, "error"));
  }
  return { updated: updatedTasks.length };
}

async function handleSetDryRunMode(dryRun) {
  if (typeof dryRun !== "boolean") throw new Error("演练模式必须为布尔值");
  await withScheduleMutation(async () => {
    const { scheduledTasks = [] } = await chrome.storage.local.get(["scheduledTasks"]);
    await chrome.storage.local.set({ dryRun, scheduledTasks: scheduledTasks.map((task) =>
      task.status === "pending" ? { ...task, dryRun } : task) });
  });
  chrome.runtime.sendMessage({ action: "SCHEDULE_UPDATED" }).catch(() => {});
}

let badgeUpdateSeq = 0;
async function updateActionErrorBadge(preloadedTasks = null) {
  const seq = ++badgeUpdateSeq;
  try {
    if (typeof chrome === "undefined" || !chrome.action || typeof chrome.action.setBadgeText !== "function") {
      return 0;
    }
    const scheduledTasks = Array.isArray(preloadedTasks)
      ? preloadedTasks
      : (await chrome.storage.local.get(["scheduledTasks"]))?.scheduledTasks || [];
    if (seq !== badgeUpdateSeq) return 0;
    const errorCount = (Array.isArray(scheduledTasks) ? scheduledTasks : [])
      .filter((t) => t && t.status === "error")
      .length;
    const text = errorCount > 0 ? (errorCount > 99 ? "99+" : String(errorCount)) : "";
    await chrome.action.setBadgeText({ text }).catch(() => {});
    if (errorCount > 0 && typeof chrome.action.setBadgeBackgroundColor === "function") {
      await chrome.action.setBadgeBackgroundColor({ color: "#DC2626" }).catch(() => {});
    }
    if (errorCount > 0 && typeof chrome.action.setBadgeTextColor === "function") {
      await chrome.action.setBadgeTextColor({ color: "#FFFFFF" }).catch(() => {});
    }
    return errorCount;
  } catch (_) {
    return 0;
  }
}

if (typeof chrome !== "undefined" && chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.scheduledTasks) {
      updateActionErrorBadge(changes.scheduledTasks.newValue).catch(() => {});
    }
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => {
    updateActionErrorBadge().catch(() => {});
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onInstalled?.addListener) {
  chrome.runtime.onInstalled.addListener(() => {
    updateActionErrorBadge().catch(() => {});
  });
}

if (typeof chrome !== "undefined" && chrome.storage?.session?.get) {
  chrome.storage.session.get(["__actionBadgeReady"]).then((res) => {
    if (!res?.__actionBadgeReady) {
      updateActionErrorBadge().catch(() => {});
      chrome.storage.session.set({ __actionBadgeReady: true }).catch(() => {});
    }
  }).catch(() => updateActionErrorBadge().catch(() => {}));
} else {
  updateActionErrorBadge().catch(() => {});
}

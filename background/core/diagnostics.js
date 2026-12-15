/**
 * background/core/diagnostics.js
 * 脱敏诊断包生成器 & 扫描任务风险分析器：
 * - sanitizeDiagnosticValue：递归掩码任何 API Key / Token / Secret / Cookie，绝不泄露敏感凭据
 * - buildDiagnosticBundle：打包版本、日志、异常账本/排程/置顶快照供远程排错
 * - analyzeScannedTaskRisks：识别推断列回写、多账号同格、超长正文、多图截断等运营风险
 */

(function (root) {
  const SENSITIVE_KEY_RE = /(?:api.?key|secret|token|cookie|password|passwd|authorization|auth.?header)/i;

  function maskSecret(val) {
    const s = String(val || "").trim();
    if (!s) return "";
    if (s.length <= 8) return `***(len=${s.length})`;
    return `${s.slice(0, 3)}***${s.slice(-3)}(len=${s.length})`;
  }

  function sanitizeDiagnosticValue(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (depth > 8) return "[MAX_DEPTH]";
    if (typeof value === "string") {
      if (value.startsWith("data:image/") && value.length > 120) {
        return `[data:image omitted, len=${value.length}]`;
      }
      return value.length > 800 ? `${value.slice(0, 800)}...(truncated,len=${value.length})` : value;
    }
    if (typeof value !== "object") return value;
    if (Array.isArray(value)) {
      return value.slice(0, 120).map((item) => sanitizeDiagnosticValue(item, depth + 1));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = typeof v === "string" ? maskSecret(v) : "[REDACTED]";
      } else {
        out[k] = sanitizeDiagnosticValue(v, depth + 1);
      }
    }
    return out;
  }

  function buildDiagnosticBundle(input = {}) {
    const now = Date.now();
    const {
      manifestVersion = "unknown",
      state = {},
      storage = {},
      errorLogs = [],
      pendingSummary = null,
      alarms = [],
    } = input;

    const scheduledTasks = Array.isArray(storage.scheduledTasks) ? storage.scheduledTasks : [];
    const publishLedger = Array.isArray(storage.publishLedger) ? storage.publishLedger : [];
    const unwrittenReceipts = Array.isArray(storage.__unwrittenReceipts__) ? storage.__unwrittenReceipts__ : [];
    const topicPinTasks = Array.isArray(storage.topicPinTasks) ? storage.topicPinTasks : [];

    return {
      schemaVersion: 1,
      exportedAt: new Date(now).toISOString(),
      extensionVersion: manifestVersion,
      runtimeState: {
        isRunning: Boolean(state.isRunning),
        stage: String(state.stage || ""),
        percentage: Number(state.percentage || 0),
        lastSummary: sanitizeDiagnosticValue(state.lastSummary || null),
      },
      pendingSummary: pendingSummary || null,
      settings: sanitizeDiagnosticValue({
        dryRun: storage.dryRun,
        silentMode: storage.silentMode,
        schedulePaused: storage.schedulePaused,
        docSlotsCount: Array.isArray(storage.docPresets || storage.docSlots) ? (storage.docPresets || storage.docSlots).length : 0,
        docSlots: Array.isArray(storage.docPresets || storage.docSlots)
          ? (storage.docPresets || storage.docSlots).map((d) => ({ id: d?.id, name: d?.name, linkCol: d?.linkCol, manualLinkCol: Boolean(d?.manualLinkCol), hasUrl: Boolean(d?.url) }))
          : [],
        disabledAccountsCount: Array.isArray(storage.disabledAccounts) ? storage.disabledAccounts.length : 0,
        accountAliasesCount: storage.accountAliases && typeof storage.accountAliases === "object" ? Object.keys(storage.accountAliases).length : 0,
        hotsearchConfig: storage.hotsearchConfig || null,
        topicPinConfig: storage.topicPinConfig || null,
      }),
      alarms: (Array.isArray(alarms) ? alarms : []).slice(0, 60).map((a) => ({
        name: a?.name || "",
        scheduledTime: a?.scheduledTime || 0,
        periodInMinutes: a?.periodInMinutes || null,
      })),
      counts: {
        scheduledTotal: scheduledTasks.length,
        scheduledPending: scheduledTasks.filter((t) => t?.status === "pending").length,
        scheduledFiring: scheduledTasks.filter((t) => t?.status === "firing").length,
        scheduledError: scheduledTasks.filter((t) => t?.status === "error").length,
        ledgerTotal: publishLedger.length,
        unwrittenTotal: unwrittenReceipts.length,
        topicPinTotal: topicPinTasks.length,
        topicPinError: topicPinTasks.filter((t) => t?.status === "error" || t?.status === "timeout").length,
      },
      recentIssues: sanitizeDiagnosticValue({
        scheduleErrors: scheduledTasks.filter((t) => t?.status === "error" || t?.status === "firing").slice(0, 20),
        unwrittenReceipts: unwrittenReceipts.slice(0, 20),
        topicPinErrors: topicPinTasks.filter((t) => t?.status === "error" || t?.status === "timeout").slice(0, 20),
      }),
      recentLogs: sanitizeDiagnosticValue((Array.isArray(state.logs) ? state.logs : []).slice(-100)),
      recentErrorLogs: sanitizeDiagnosticValue((Array.isArray(errorLogs) ? errorLogs : []).slice(-50)),
    };
  }

  function analyzeScannedTaskRisks(task = {}, docLinkColInfo = null) {
    const risks = [];
    const acctRaw = String(task.account || "").trim();
    const content = String(task.content || "").trim();
    const imgs = Array.isArray(task.imgUrls) ? task.imgUrls : [];

    if (!acctRaw) {
      risks.push({ level: "warn", code: "empty_account", label: "未指定账号", tip: "表格账号列为空，发博将沿用当前中台默认账号" });
    } else if (/[/、，,\r\n+]/.test(acctRaw)) {
      const cnt = acctRaw.split(/[/、，,\r\n+]+/).map((s) => s.trim()).filter(Boolean).length;
      if (cnt > 1) {
        risks.push({ level: "info", code: "multi_account", label: `多账号同格(${cnt})`, tip: "单行包含多个账号，发布后将合并多行链接写回同一单元格" });
      }
    }

    if (docLinkColInfo && docLinkColInfo.source && !/^表头/.test(String(docLinkColInfo.source))) {
      risks.push({
        level: "warn",
        code: "inferred_link_col",
        label: `推断列 ${docLinkColInfo.col || ""}`,
        tip: `回写列通过「${docLinkColInfo.source}」确定，非明确表头，请核对回写单元格`,
      });
    }

    if (content.length > 2000) {
      risks.push({ level: "warn", code: "long_content", label: `超长(${content.length}字)`, tip: "正文超过 2000 字，可能触发微博字数限制" });
    }

    if (imgs.length > 9) {
      risks.push({ level: "warn", code: "img_overflow", label: `多图截断(${imgs.length}→9)`, tip: "微博单条最多 9 张图，超出部分将自动忽略" });
    }

    const schedStr = String(task.time || task.scheduleTime || "").trim();
    if (schedStr.startsWith("=")) {
      risks.push({ level: "warn", code: "raw_formula_time", label: "时间公式未求值", tip: `定时列保留了原始公式 (${schedStr.slice(0, 24)})，请检查时间` });
    }

    return risks;
  }

  const DiagnosticsKit = {
    maskSecret,
    sanitizeDiagnosticValue,
    buildDiagnosticBundle,
    analyzeScannedTaskRisks,
  };

  root.DiagnosticsKit = DiagnosticsKit;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = DiagnosticsKit;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);

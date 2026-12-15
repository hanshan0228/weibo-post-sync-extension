/**
 * background/core/receipt_store.js
 * 统一回执与待处理状态机（单一真源）：
 * - 统一合并 publishLedger / __unwrittenReceipts__ 去重口径
 * - 统一排程任务回写状态流转（reconcileScheduledTaskReceipt）
 * - 统一聚合全插件待处理中心计数（缺回执 / 写回失败 / 排程异常 / 话题置顶异常）
 */

(function (root) {
  function mergeReceiptLists(publishLedger = [], unwrittenReceipts = []) {
    const out = [];
    const seenIds = new Set();
    for (const item of [...(Array.isArray(publishLedger) ? publishLedger : []), ...(Array.isArray(unwrittenReceipts) ? unwrittenReceipts : [])]) {
      if (!item || typeof item !== "object") continue;
      if (item.id) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
      }
      out.push(item);
    }
    return out;
  }

  function isMissingReceiptEntry(item) {
    return Boolean(item && item.mode === "真实发布" && item.submittedWithoutReceipt && !item.postUrl);
  }

  function isWriteBackFailedEntry(item) {
    return Boolean(
      item &&
      item.mode === "真实发布" &&
      !item.submittedWithoutReceipt &&
      item.postUrl &&
      !item.writeBackOk &&
      item.docUrl &&
      item.targetCell &&
      item.targetCell !== "-"
    );
  }

  function summarizePendingActionCenter(snapshot = {}) {
    const scheduledTasks = Array.isArray(snapshot.scheduledTasks) ? snapshot.scheduledTasks : [];
    const mergedReceipts = mergeReceiptLists(snapshot.publishLedger, snapshot.unwrittenReceipts);
    const topicPinTasks = Array.isArray(snapshot.topicPinTasks) ? snapshot.topicPinTasks : [];

    let missingReceiptCount = 0;
    let writeBackFailCount = 0;
    for (const r of mergedReceipts) {
      if (isMissingReceiptEntry(r)) missingReceiptCount += 1;
      else if (isWriteBackFailedEntry(r)) writeBackFailCount += 1;
    }

    const scheduleErrorCount = scheduledTasks.filter((t) => t && t.status === "error").length;
    const topicPinErrorCount = topicPinTasks.filter((t) => t && (t.status === "error" || t.status === "timeout")).length;

    return {
      missingReceiptCount,
      writeBackFailCount,
      ledgerPendingCount: missingReceiptCount + writeBackFailCount,
      scheduleErrorCount,
      topicPinErrorCount,
      totalPending: missingReceiptCount + writeBackFailCount + scheduleErrorCount + topicPinErrorCount,
    };
  }

  function reconcileScheduledTaskReceipt(task, opts = {}) {
    if (!task || typeof task !== "object") return task;
    const {
      writeBackOk = false,
      writeBackError = "",
      hasPendingSibling = false,
      nextTargetCell = task.targetCell,
      patchSnapshotCol = null,
    } = opts;
    const effectiveWbOk = Boolean(writeBackOk && !hasPendingSibling);
    return {
      ...task,
      ...(effectiveWbOk && task.status === "error" ? { status: "done", error: "" } : {}),
      targetCell: nextTargetCell,
      writeBackOk: effectiveWbOk,
      writeBackError: effectiveWbOk
        ? ""
        : (writeBackError || (hasPendingSibling ? "同单元格仍有待核对账号，待补全后完成写回" : "")),
      ...(task.writeSnapshot && typeof patchSnapshotCol === "function"
        ? { writeSnapshot: patchSnapshotCol(task.writeSnapshot) }
        : {}),
    };
  }

  const ReceiptStore = {
    mergeReceiptLists,
    isMissingReceiptEntry,
    isWriteBackFailedEntry,
    summarizePendingActionCenter,
    reconcileScheduledTaskReceipt,
  };

  root.ReceiptStore = ReceiptStore;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = ReceiptStore;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);

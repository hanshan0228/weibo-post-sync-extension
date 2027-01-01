/**
 * content_scripts/weibo_copy_bridge.js
 * 1) 旁路只读桥接：点击 Weibo Toolkit「完整」按钮时缓存 bid/mid 与图片，供「快捷直发」粘贴带图。
 * 2) 一键直发按钮：在 Weibo Toolkit 工具栏「下载」后面（无下载按钮时追加在末尾）注入「直发」按钮，
 *    点击后提取完整正文与 1~9 张原图，直接覆盖写入扩展「快捷直发」草稿（保留已选账号）。
 */
(function () {
  if (window.__weiboSyncCopyBridgeInstalledV4) return;
  try { window.__weiboSyncCopyBridgeCleanup?.(); } catch (_) {}
  window.__weiboSyncCopyBridgeInstalledV4 = true;

  const DIRECT_BTN_ATTR = "data-wb-sync-direct-send";
  const SCATTER_BTN_ATTR = "data-wb-sync-scatter-send";
  const DIRECT_SEP_ATTR = "data-wb-sync-direct-sep";
  const NON_POST_SLUGS = new Set([
    "u", "p", "n", "ttarticle", "tv", "friends", "fans", "profile",
    "home", "mygroups", "at", "fav", "like", "comment", "message", "settings",
  ]);
  let lastCaptureAt = 0;
  let lastCaptureBtn = null;
  let suppressNextFullCopyCapture = false;
  let directSendBusy = false;
  let toastTimer = null;

  function upgradeSinaImageUrl(rawUrl) {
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

  function extractBidOrMidFromUrl(href) {
    try {
      const clean = String(href || "").trim().replace(/^\/\//, "https://");
      if (!clean) return { bid: "", mid: "" };
      const u = new URL(clean, window.location.origin);
      const path = u.pathname || "";
      let m = path.match(/^\/detail\/(\d{10,22})\/?$/);
      if (m) return { bid: "", mid: m[1], postUrl: `https://weibo.com/detail/${m[1]}` };
      m = path.match(/^\/status\/([A-Za-z0-9]{6,22})\/?$/);
      if (m) {
        return /^\d{10,22}$/.test(m[1])
          ? { bid: "", mid: m[1], postUrl: `https://weibo.com/detail/${m[1]}` }
          : { bid: m[1], mid: "", postUrl: "" };
      }
      m = path.match(/^\/(\d{5,15})\/([A-Za-z0-9]{6,20})\/?$/);
      if (m && !NON_POST_SLUGS.has(m[2].toLowerCase())) {
        return { bid: m[2], mid: "", postUrl: `https://weibo.com/${m[1]}/${m[2]}` };
      }
    } catch (_) {}
    return { bid: "", mid: "", postUrl: "" };
  }

  function findOwningCard(targetEl) {
    if (!(targetEl instanceof Element)) return null;
    const direct = targetEl.closest(
      'article, [mid], [data-mid], .card-wrap, .wb-item-wrap, [class*="Feed_body"], [class*="wbpro-feed"], [class*="detail_box"]'
    );
    if (direct) return direct;
    let cur = targetEl.parentElement;
    for (let depth = 0; depth < 14 && cur && cur !== document.body; depth++) {
      if (cur.querySelector('a[href*="/detail/"], a[href*="weibo.com/"], img[src*="sinaimg.cn"]')) {
        const textLen = String(cur.innerText || "").trim().length;
        if (textLen >= 10 && textLen < 20000) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function extractCardPayload(btnEl, card) {
    // 优先直接读取 Weibo Toolkit 写在工具栏容器上的权威 bid/mid（100% 对齐油猴脚本内部识别结果）
    const barEl = btnEl?.closest?.("[data-weibo-copy-bid], [data-weibo-copy-mid]") || btnEl?.parentElement || null;
    let bid = String(barEl?.dataset?.weiboCopyBid || "").trim();
    let mid = String(barEl?.dataset?.weiboCopyMid || "").trim();
    let postUrl = "";
    let isVideoCard = false;
    let isVoteCard = false;
    const domImageUrls = [];
    const seenImg = new Set();

    if (card instanceof Element) {
      if (!mid) {
        const attrMid = String(card.getAttribute("mid") || card.getAttribute("data-mid") || "").trim();
        if (/^\d{10,22}$/.test(attrMid)) mid = attrMid;
      }

      if (!bid || !mid || !postUrl) {
        const links = card.querySelectorAll("a[href]");
        for (const a of links) {
          const href = a.getAttribute("href") || a.href || "";
          const found = extractBidOrMidFromUrl(href);
          if (found.bid && !bid) bid = found.bid;
          if (found.mid && !mid) mid = found.mid;
          if (found.postUrl && !postUrl) postUrl = found.postUrl;
          if (bid && mid && postUrl) break;
        }
      }

      const explicitVoteEl = card.querySelector(
        'a[href*="vote.weibo.com"], [class*="card-vote"], [class*="vote-card"], [class*="VoteCard"], [class*="wbpro-vote"], [data-type="vote"], [node-type*="vote"]'
      );
      if (explicitVoteEl) {
        isVoteCard = true;
      } else {
        const voteContainers = card.querySelectorAll('[class*="vote"], [class*="Vote"], [class*="poll"], [class*="Poll"]');
        for (const vc of voteContainers) {
          const vTxt = String(vc.innerText || vc.textContent || "");
          if (/(?:单选|多选|人参与|已投票|发起投票|微博投票|距结束|已结束)/.test(vTxt)) {
            isVoteCard = true;
            break;
          }
        }
      }

      const isSearchWeiboHost = /(?:^|\.)s\.weibo\.com$/i.test(String(window.location.hostname || ""));
      const hasVideoSignal = Boolean(
        card.querySelector(
          'video, [action-type*="video"], [node-type*="video"], [data-media-type="video"], [data-type="video"], [data-video-id], [data-fid^="1034:"], [class*="wbpv"], [class*="video-player"], [class*="VideoPlayer"], [class*="card-video"], [class*="play-btn"], [class*="icon-play"], a[href*="video.weibo.com"], a[href*="/tv/show/"]'
        )
      );
      const explicitPhotoImgs = card.querySelectorAll(
        '.media-piclist li img, [node-type="feed_list_media_prev"] ul li img, [class*="woo-picture"] img, [class*="Picture_"] img, [class*="picture-box"] img, [class*="nine-grid"] img'
      );
      const hasExplicitPhotoGallery = explicitPhotoImgs.length > 0;
      const candidateImgs = isSearchWeiboHost
        ? explicitPhotoImgs
        : hasVideoSignal && !hasExplicitPhotoGallery
          ? []
          : card.querySelectorAll("img");

      for (const img of candidateImgs) {
        if (
          img.closest(
            'video, [action-type*="video"], [node-type*="video"], [data-media-type="video"], [data-type="video"], [data-video-id], [data-fid^="1034:"], a[href*="video.weibo.com"], a[href*="/tv/show/"], .m-auto-box, [class*="avatar"], [class*="Avatar"], [class*="head_"], [class*="icon"], [class*="face"], [class*="woo-avatar"], [class*="video"], [class*="Video"], [class*="wbpv"], [class*="player"], [class*="Player"], [class*="poster"], [class*="Poster"], [class*="play-btn"], [class*="icon-play"], [class*="FeedCard"], [class*="card-video"], [class*="article"], [class*="Article"], [class*="live"], [class*="Live"], [class*="vote"], [class*="Vote"], [class*="poll"], [class*="Poll"]'
          )
        ) {
          continue;
        }
        const nearWrap = img.parentElement?.parentElement || img.parentElement;
        if (
          nearWrap &&
          nearWrap !== card &&
          nearWrap.querySelector?.('video, [action-type*="video"], [class*="wbpv"], [class*="video-play"], [class*="play-btn"], [class*="icon-play"], [class*="Video_"]')
        ) {
          continue;
        }
        const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
        if (rect && rect.width > 0 && rect.height > 0 && rect.width < 42 && rect.height < 42) {
          continue;
        }
        const rawSrc = img.getAttribute("src") || img.getAttribute("data-src") || img.currentSrc || "";
        const upgraded = upgradeSinaImageUrl(rawSrc);
        if (upgraded && !seenImg.has(upgraded)) {
          seenImg.add(upgraded);
          domImageUrls.push(upgraded);
          if (domImageUrls.length >= 9) break;
        }
      }

      if (hasVideoSignal && !hasExplicitPhotoGallery) {
        domImageUrls.length = 0;
      }
      isVideoCard = Boolean(hasVideoSignal && !hasExplicitPhotoGallery);
    }

    if (!bid || !mid || !postUrl) {
      const pageFound = extractBidOrMidFromUrl(window.location.href);
      if (!bid && pageFound.bid) bid = pageFound.bid;
      if (!mid && pageFound.mid) mid = pageFound.mid;
      if (!postUrl && pageFound.postUrl) postUrl = pageFound.postUrl;
    }
    if (!postUrl && /^\d{10,22}$/.test(mid)) {
      postUrl = `https://weibo.com/detail/${mid}`;
    }

    const rawCardText = card ? String(card.innerText || "").trim() : "";
    const cardText = rawCardText
      .replace(/(?:直发\s*[|｜]\s*)?⚡快转\s*[|｜]\s*完整[\s\S]{0,80}(?:\s*[|｜]\s*直发)?/g, "")
      .slice(0, 3000)
      .trim();

    return {
      bid,
      mid,
      postUrl,
      domImageUrls,
      isVideoCard: Boolean(isVideoCard),
      isVoteCard: Boolean(isVoteCard),
      cardText,
      pageUrl: String(window.location.href || ""),
      capturedAt: Date.now(),
    };
  }

  function resolveToolkitFullCopyButton(target) {
    if (!(target instanceof Element)) return null;
    const btn = target.closest('button, a, [role="button"], span');
    if (!btn) return null;
    const txt = String(btn.textContent || "").trim();
    if (txt !== "完整") return null;
    if (btn.closest("[data-weibo-copy-bid], [data-weibo-copy-mid]")) return btn;
    const parentText = String(btn.parentElement?.textContent || "");
    if (/(?:快转|内容|链接|图片|视频|下载)/.test(parentText)) return btn;
    return null;
  }

  function handleToolkitFullCopyTrigger(e) {
    try {
      if (suppressNextFullCopyCapture) return;
      const btn = resolveToolkitFullCopyButton(e.target);
      if (!btn) return;
      const now = Date.now();
      if (btn === lastCaptureBtn && now - lastCaptureAt < 1200) return;
      lastCaptureBtn = btn;
      lastCaptureAt = now;

      const card = findOwningCard(btn);
      const payload = extractCardPayload(btn, card);
      if (!payload.bid && !payload.mid && !payload.domImageUrls.length) return;
      chrome.runtime?.sendMessage?.({
        action: "WEIBO_TOOLKIT_COPY_CAPTURE",
        payload,
      })?.catch?.(() => {});
    } catch (_) {}
  }

  function showDirectToast(message, isError = false) {
    try {
      let el = document.getElementById("wb-sync-direct-toast");
      if (!el) {
        el = document.createElement("div");
        el.id = "wb-sync-direct-toast";
        el.style.cssText = [
          "position:fixed",
          "top:72px",
          "left:50%",
          "transform:translateX(-50%)",
          "z-index:2147483647",
          "padding:8px 15px",
          "border-radius:999px",
          "color:#fff",
          "font-size:12.5px",
          "line-height:1.4",
          "box-shadow:0 6px 20px rgba(0,0,0,0.22)",
          "pointer-events:none",
          "transition:opacity .18s ease",
          "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif",
        ].join(";");
        document.body.appendChild(el);
      }
      el.style.background = isError ? "rgba(190,18,60,0.94)" : "rgba(24,24,27,0.88)";
      el.textContent = String(message || "");
      el.style.opacity = "1";
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        if (el) el.style.opacity = "0";
      }, isError ? 3000 : 2200);
    } catch (_) {}
  }

  async function readClipboardTextSilent() {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        const text = await Promise.race([
          navigator.clipboard.readText(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 400)),
        ]);
        if (typeof text === "string") return text;
      }
    } catch (_) {}

    // 兜底：扩展具备 clipboardRead 权限，尝试隐藏 textarea + execCommand('paste')
    try {
      const activeEl = document.activeElement;
      const ta = document.createElement("textarea");
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none;";
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      const ok = document.execCommand("paste");
      const val = ok ? String(ta.value || "") : "";
      ta.remove();
      if (activeEl instanceof HTMLElement && activeEl.isConnected) {
        try { activeEl.focus({ preventScroll: true }); } catch (_) {}
      }
      if (ok) return val;
    } catch (_) {}

    return null;
  }

  function normalizeForMatch(text) {
    return String(text || "")
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/[\s\u200B-\u200D\uFEFF\u00A0]+/g, "")
      .toLowerCase();
  }

  function looksLikeSameCardText(clipText, cardText) {
    const a = normalizeForMatch(clipText);
    const b = normalizeForMatch(cardText);
    if (!a || !b) return false;
    const probe = a.slice(0, Math.min(24, a.length));
    return probe.length >= 6 && b.includes(probe);
  }

  function findSiblingFullCopyButton(barEl) {
    if (!(barEl instanceof Element)) return null;
    const btns = barEl.querySelectorAll('button, a, [role="button"], span');
    for (const el of btns) {
      if (el.hasAttribute(DIRECT_BTN_ATTR)) continue;
      if (String(el.textContent || "").trim() === "完整") return el;
    }
    return null;
  }

  async function captureFullCopyTextViaToolkit(barEl, cardText) {
    const fullBtn = findSiblingFullCopyButton(barEl);
    if (!fullBtn) return "";

    const prevClip = await readClipboardTextSilent();
    let capturedFromCopyEvent = "";
    const onCopy = (ev) => {
      try {
        const direct = ev.clipboardData?.getData?.("text/plain") || "";
        if (direct && direct.trim()) {
          capturedFromCopyEvent = direct;
          return;
        }
        const active = document.activeElement;
        if (active instanceof HTMLTextAreaElement && active.value && active.value.trim()) {
          capturedFromCopyEvent = active.value;
        }
      } catch (_) {}
    };

    document.addEventListener("copy", onCopy, true);
    try {
      suppressNextFullCopyCapture = true;
      try {
        fullBtn.click();
      } finally {
        setTimeout(() => { suppressNextFullCopyCapture = false; }, 0);
      }

      const deadline = Date.now() + 2500;
      const startAt = Date.now();
      while (Date.now() < deadline) {
        if (capturedFromCopyEvent.trim()) {
          return capturedFromCopyEvent.trim();
        }
        await new Promise((r) => setTimeout(r, 90));
        const curClip = await readClipboardTextSilent();
        if (typeof curClip === "string" && curClip.trim()) {
          if (prevClip === null) {
            if (Date.now() - startAt >= 450 && looksLikeSameCardText(curClip, cardText)) {
              return curClip.trim();
            }
          } else if (curClip !== prevClip) {
            return curClip.trim();
          } else if (Date.now() - startAt >= 650 && looksLikeSameCardText(curClip, cardText)) {
            // 用户连续对同一条微博点「直发」时剪贴板内容相同，确认匹配本卡片后直接复用
            return curClip.trim();
          }
        }
      }

      const finalClip = await readClipboardTextSilent();
      if (typeof finalClip === "string" && finalClip.trim() && (finalClip !== prevClip || looksLikeSameCardText(finalClip, cardText))) {
        return finalClip.trim();
      }
      return "";
    } finally {
      document.removeEventListener("copy", onCopy, true);
    }
  }

  async function handleDirectSendClick(directBtn, barEl) {
    if (directSendBusy) {
      showDirectToast("正在处理上一条直发，请稍候…");
      return;
    }
    directSendBusy = true;
    const origText = directBtn.textContent;
    directBtn.textContent = "直发中…";
    directBtn.style.opacity = "0.6";
    try {
      const card = findOwningCard(barEl || directBtn);
      const payload = extractCardPayload(directBtn, card);
      const copiedText = payload.isVoteCard
        ? ""
        : await captureFullCopyTextViaToolkit(barEl, payload.cardText);

      const resp = await chrome.runtime?.sendMessage?.({
        action: "SEND_WEIBO_TO_QUICK_POST",
        payload: {
          ...payload,
          copiedText,
        },
      });

      if (!resp || !resp.ok) {
        showDirectToast(`直发失败：${resp?.error || "请确认扩展已启用并重试"}`, true);
        return;
      }

      if (resp.targetTab === "parser" || resp.isVote) {
        if (resp.pollParsed) {
          const pTitle = String(resp.pollTitle || "参与投票").slice(0, 24);
          const pCount = Number(resp.pollOptionCount || 0);
          if (resp.popupOpened) {
            showDirectToast(`已直接解析投票【${pTitle}】（${pCount} 个选项）`);
          } else {
            showDirectToast(`已解析投票【${pTitle}】（${pCount} 个选项），点右上角图标即可发布`);
          }
        } else if (resp.popupOpened) {
          showDirectToast("检测到投票微博，已填入「任务解析」输入框");
        } else {
          showDirectToast("检测到投票微博，已填入插件「任务解析」，点右上角图标即可解析");
        }
        return;
      }

      const imgCount = Number(resp.imageCount || 0);
      const imgDesc = imgCount > 0 ? `含 ${imgCount} 张图` : "纯文案";
      if (resp.popupOpened) {
        showDirectToast(`已直发填入（${imgDesc}）`);
      } else {
        showDirectToast(`已填入插件「快捷直发」（${imgDesc}），点右上角图标即可发布`);
      }
    } catch (err) {
      showDirectToast(`直发异常：${err?.message || "请刷新页面后重试"}`, true);
    } finally {
      directBtn.textContent = origText || "直发";
      directBtn.style.opacity = "1";
      directSendBusy = false;
    }
  }

  let scatterMenuEl = null;
  let scatterMenuOutsideHandler = null;
  let scatterMenuScrollHandler = null;

  function dismissScatterMenu() {
    if (scatterMenuOutsideHandler) {
      try { document.removeEventListener("pointerdown", scatterMenuOutsideHandler, true); } catch (_) {}
      scatterMenuOutsideHandler = null;
    }
    if (scatterMenuScrollHandler) {
      try { window.removeEventListener("scroll", scatterMenuScrollHandler, true); } catch (_) {}
      scatterMenuScrollHandler = null;
    }
    if (scatterMenuEl) {
      try { scatterMenuEl.remove(); } catch (_) {}
      scatterMenuEl = null;
    }
  }

  async function runCardScatterWithPreset(scatterBtn, barEl, presetId) {
    if (directSendBusy) {
      showDirectToast("正在处理上一条任务，请稍候…");
      return;
    }
    directSendBusy = true;
    const origText = scatterBtn.textContent;
    scatterBtn.textContent = "提取中…";
    scatterBtn.style.opacity = "0.6";
    try {
      const card = findOwningCard(barEl || scatterBtn);
      const payload = extractCardPayload(scatterBtn, card);
      const copiedText = payload.isVoteCard
        ? ""
        : await captureFullCopyTextViaToolkit(barEl, payload.cardText);
      const resp = await chrome.runtime?.sendMessage?.({
        action: "PREPARE_CARD_SCATTER_RELAY",
        payload: { ...payload, copiedText, presetId },
      });
      if (!resp || !resp.ok) {
        showDirectToast(`散列准备失败：${resp?.error || "请重试"}`, true);
        return;
      }
      if (resp.firedImmediately) {
        showDirectToast(
          resp.queued
            ? `已加入散列队列 → ${resp.presetName} (${resp.accountCount}号)`
            : `已立即散列 → ${resp.presetName} (${resp.accountCount}号)`
        );
      } else if (resp.shouldPrompt) {
        showAutoRelayBanner(resp);
      }
    } catch (err) {
      showDirectToast(`散列异常：${err?.message || "请刷新页面后重试"}`, true);
    } finally {
      scatterBtn.textContent = origText || "散列";
      scatterBtn.style.opacity = "1";
      directSendBusy = false;
    }
  }

  let cachedScatterMeta = { presets: [], defaultPresetId: "", defaultPresetName: "", mode: "countdown", delaySec: 8 };

  async function fetchQuickScatterMeta() {
    if (!chrome?.runtime?.id || typeof chrome?.runtime?.sendMessage !== "function") {
      return { ...cachedScatterMeta, error: "插件已重载，请按 F5 刷新当前微博页面后再点散列" };
    }
    try {
      const resp = await chrome.runtime.sendMessage({ action: "GET_QUICK_SCATTER_PRESETS" });
      if (resp && resp.ok && Array.isArray(resp.presets)) {
        cachedScatterMeta = {
          presets: resp.presets,
          defaultPresetId: String(resp.defaultPresetId || ""),
          defaultPresetName: String(resp.defaultPresetName || ""),
          mode: resp.mode === "instant" ? "instant" : "countdown",
          delaySec: Number(resp.delaySec) || 8,
        };
        refreshAllScatterButtonTitles();
        return { ...cachedScatterMeta, error: "" };
      }
      return { ...cachedScatterMeta, error: resp?.error || "获取分组失败，请刷新当前微博页面后重试" };
    } catch (err) {
      const msg = String(err?.message || err || "");
      const isInvalidated = /Extension context invalidated|Receiving end does not exist|message port closed/i.test(msg);
      return {
        ...cachedScatterMeta,
        error: isInvalidated
          ? "插件已重载，请按 F5 刷新当前微博页面后再点散列"
          : `连接插件失败：${msg || "请刷新页面后重试"}`,
      };
    }
  }

  function refreshAllScatterButtonTitles() {
    try {
      const defName = cachedScatterMeta.defaultPresetName;
      const modeTip = cachedScatterMeta.mode === "instant" ? "0秒立即散列" : `${cachedScatterMeta.delaySec}秒可取消`;
      const mainTitle = defName
        ? `一键散列至默认分组【${defName}】（${modeTip}；点右侧 ▾ 可切换默认分组）`
        : `点击选择分组并设为默认（${modeTip}）`;
      document.querySelectorAll(`[${SCATTER_BTN_ATTR}="1"][data-scatter-role="main"]`).forEach((b) => {
        b.title = mainTitle;
      });
    } catch (_) {}
  }

  async function handleScatterPrimaryClick(scatterBtn, anchorBtn, barEl) {
    dismissScatterMenu();
    const meta = await fetchQuickScatterMeta();
    if (meta.error) {
      showDirectToast(meta.error, true);
      return;
    }
    if (!meta.presets.length) {
      showDirectToast("插件「快捷直发」中暂无已保存分组，请先添加分组", true);
      return;
    }
    const defPreset = meta.defaultPresetId
      ? meta.presets.find((p) => p.id === meta.defaultPresetId || p.name === meta.defaultPresetId)
      : null;
    if (defPreset) {
      await runCardScatterWithPreset(scatterBtn, barEl, defPreset.id);
      return;
    }
    await handleScatterMenuClick(scatterBtn, anchorBtn || scatterBtn, barEl);
  }

  async function handleScatterMenuClick(scatterBtn, anchorBtn, barEl) {
    const triggerEl = anchorBtn || scatterBtn;
    if (scatterMenuEl && scatterMenuEl.dataset.ownerBtn === triggerEl.dataset.wbScatterUid) {
      dismissScatterMenu();
      return;
    }
    dismissScatterMenu();
    if (!document.body) return;

    const meta = await fetchQuickScatterMeta();
    if (meta.error) {
      showDirectToast(meta.error, true);
      return;
    }
    const presets = meta.presets;
    if (!presets.length) {
      showDirectToast("插件「快捷直发」中暂无已保存分组，请先添加分组", true);
      return;
    }

    const rect = triggerEl.getBoundingClientRect();
    const menu = document.createElement("div");
    menu.id = "wb-sync-card-scatter-menu";
    const ownerUid = triggerEl.dataset.wbScatterUid || `sb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    triggerEl.dataset.wbScatterUid = ownerUid;
    menu.dataset.ownerBtn = ownerUid;
    menu.style.cssText = [
      "position:fixed",
      "z-index:2147483646",
      "min-width:170px",
      "max-width:250px",
      "padding:6px",
      "border-radius:11px",
      "background:linear-gradient(180deg, rgba(255,255,255,0.98) 0%, rgba(246,248,255,0.95) 100%)",
      "backdrop-filter:blur(18px) saturate(160%)",
      "-webkit-backdrop-filter:blur(18px) saturate(160%)",
      "border:1px solid rgba(15,23,42,0.11)",
      "box-shadow:0 12px 28px -8px rgba(15,23,42,0.18), inset 0 1px 0 rgba(255,255,255,0.94)",
      "font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI','PingFang SC','Microsoft YaHei',sans-serif",
      "display:flex",
      "flex-direction:column",
      "gap:3px",
      "box-sizing:border-box",
    ].join(";");

    const header = document.createElement("div");
    header.textContent = meta.mode === "instant"
      ? "选分组并设为默认（0秒直发）"
      : `选分组并设为默认（${meta.delaySec}秒可取消）`;
    header.style.cssText = "font-size:10.5px;color:#64748B;padding:2px 6px 4px;border-bottom:1px solid rgba(15,23,42,0.07);margin-bottom:2px;";
    menu.appendChild(header);

    for (const p of presets) {
      const isDef = Boolean(meta.defaultPresetId && (p.id === meta.defaultPresetId || p.name === meta.defaultPresetId));
      const item = document.createElement("button");
      item.type = "button";
      const baseBg = isDef ? "rgba(67,56,202,0.08)" : "transparent";
      const baseColor = isDef ? "#4338CA" : "#18181B";
      item.style.cssText = [
        "display:flex",
        "align-items:center",
        "justify-content:space-between",
        "gap:8px",
        "width:100%",
        "border:0",
        `background:${baseBg}`,
        `color:${baseColor}`,
        "padding:6px 8px",
        "border-radius:7px",
        "font-size:12px",
        `font-weight:${isDef ? "600" : "500"}`,
        "cursor:pointer",
        "text-align:left",
        "transition:background .12s ease,color .12s ease",
        "font-family:inherit",
      ].join(";");
      const nameSpan = document.createElement("span");
      nameSpan.textContent = isDef ? `✓ ${p.name}` : p.name;
      nameSpan.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      const cntSpan = document.createElement("span");
      cntSpan.textContent = isDef ? `默认·${p.count}号` : `${p.count}号`;
      cntSpan.style.cssText = "font-size:10.5px;color:#4338CA;background:rgba(67,56,202,0.09);padding:1px 6px;border-radius:999px;flex-shrink:0;";
      item.appendChild(nameSpan);
      item.appendChild(cntSpan);
      item.addEventListener("mouseenter", () => { item.style.background = "rgba(67,56,202,0.13)"; item.style.color = "#4338CA"; });
      item.addEventListener("mouseleave", () => { item.style.background = baseBg; item.style.color = baseColor; });
      item.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dismissScatterMenu();
        cachedScatterMeta.defaultPresetId = p.id;
        cachedScatterMeta.defaultPresetName = p.name;
        refreshAllScatterButtonTitles();
        void runCardScatterWithPreset(scatterBtn, barEl, p.id);
      });
      menu.appendChild(item);
    }

    if (presets.length >= 2) {
      const curIdx = presets.findIndex((p) => p.id === meta.defaultPresetId || p.name === meta.defaultPresetId);
      const nextPreset = presets[(curIdx >= 0 ? curIdx + 1 : 0) % presets.length];
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.textContent = `↻ 仅切换默认 → ${nextPreset.name}`;
      switchBtn.title = "仅切换默认分组到下一个，不发送当前微博";
      switchBtn.style.cssText = [
        "margin-top:2px",
        "padding:5px 8px",
        "border:0",
        "border-top:1px solid rgba(15,23,42,0.07)",
        "background:transparent",
        "color:#475569",
        "font-size:11px",
        "font-weight:500",
        "cursor:pointer",
        "text-align:center",
        "border-radius:0 0 7px 7px",
        "font-family:inherit",
      ].join(";");
      switchBtn.addEventListener("mouseenter", () => { switchBtn.style.background = "rgba(15,23,42,0.05)"; switchBtn.style.color = "#18181B"; });
      switchBtn.addEventListener("mouseleave", () => { switchBtn.style.background = "transparent"; switchBtn.style.color = "#475569"; });
      switchBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        dismissScatterMenu();
        try {
          await chrome.runtime?.sendMessage?.({ action: "SET_CARD_SCATTER_DEFAULT_PRESET", presetId: nextPreset.id });
        } catch (_) {}
        cachedScatterMeta.defaultPresetId = nextPreset.id;
        cachedScatterMeta.defaultPresetName = nextPreset.name;
        refreshAllScatterButtonTitles();
        showDirectToast(`已切换默认散列分组 → ${nextPreset.name} (${nextPreset.count}号)`);
      });
      menu.appendChild(switchBtn);
    }

    document.body.appendChild(menu);
    const mRect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - mRect.width - 8, rect.left));
    const openUp = rect.bottom + mRect.height + 10 > window.innerHeight && rect.top - mRect.height - 6 > 8;
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(openUp ? rect.top - mRect.height - 6 : rect.bottom + 6)}px`;
    scatterMenuEl = menu;

    scatterMenuOutsideHandler = (ev) => {
      if (scatterMenuEl && !scatterMenuEl.contains(ev.target) && ev.target !== triggerEl && ev.target !== scatterBtn) {
        dismissScatterMenu();
      }
    };
    scatterMenuScrollHandler = () => dismissScatterMenu();
    document.addEventListener("pointerdown", scatterMenuOutsideHandler, true);
    window.addEventListener("scroll", scatterMenuScrollHandler, true);
  }

  function injectDirectButtonIntoBar(barEl) {
    if (!(barEl instanceof HTMLElement) || !barEl.isConnected) return;
    if (barEl.querySelector(`[${DIRECT_BTN_ATTR}="1"]`)) return;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute(DIRECT_BTN_ATTR, "1");
    btn.textContent = "直发";
    btn.title = "一键提取完整内容与配图，覆盖写入扩展「快捷直发」（保留已选账号）";
    btn.style.cssText = [
      "border:0",
      "background:transparent",
      "color:#8c8c8c",
      "padding:0 4px",
      "cursor:pointer",
      "font-size:12px",
      "line-height:16px",
      "white-space:nowrap",
      "transition:color .15s ease",
    ].join(";");

    btn.addEventListener("mouseenter", () => { btn.style.color = "#eb7350"; });
    btn.addEventListener("mouseleave", () => { btn.style.color = "#8c8c8c"; });
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void handleDirectSendClick(btn, barEl);
    });

    const mkSep = () => {
      const s = document.createElement("span");
      s.setAttribute(DIRECT_SEP_ATTR, "1");
      s.textContent = "|";
      s.style.cssText = "color:#d0d0d0;font-size:12px;line-height:16px;padding:0 2px;user-select:none;";
      return s;
    };
    const sep = mkSep();
    const sep2 = mkSep();

    const scatterBtn = document.createElement("button");
    scatterBtn.type = "button";
    scatterBtn.setAttribute(SCATTER_BTN_ATTR, "1");
    scatterBtn.dataset.scatterRole = "main";
    scatterBtn.textContent = "散列";
    scatterBtn.title = cachedScatterMeta.defaultPresetName
      ? `一键散列至默认分组【${cachedScatterMeta.defaultPresetName}】（点右侧 ▾ 可切换默认分组）`
      : "一键散列至默认分组（首次点击选择分组并记住，点右侧 ▾ 可切换默认）";
    scatterBtn.style.cssText = [
      "border:0",
      "background:transparent",
      "color:#8c8c8c",
      "padding:0 1px 0 4px",
      "cursor:pointer",
      "font-size:12px",
      "line-height:16px",
      "white-space:nowrap",
      "transition:color .15s ease",
    ].join(";");
    scatterBtn.addEventListener("mouseenter", () => { scatterBtn.style.color = "#4338CA"; });
    scatterBtn.addEventListener("mouseleave", () => { scatterBtn.style.color = "#8c8c8c"; });
    scatterBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void handleScatterPrimaryClick(scatterBtn, scatterCaretBtn, barEl);
    });

    const scatterCaretBtn = document.createElement("button");
    scatterCaretBtn.type = "button";
    scatterCaretBtn.setAttribute(SCATTER_BTN_ATTR, "1");
    scatterCaretBtn.dataset.scatterRole = "caret";
    scatterCaretBtn.textContent = "▾";
    scatterCaretBtn.title = "选择或切换默认散列分组";
    scatterCaretBtn.style.cssText = [
      "border:0",
      "background:transparent",
      "color:#8c8c8c",
      "padding:0 4px 0 1px",
      "cursor:pointer",
      "font-size:11px",
      "line-height:16px",
      "white-space:nowrap",
      "transition:color .15s ease",
    ].join(";");
    scatterCaretBtn.addEventListener("mouseenter", () => { scatterCaretBtn.style.color = "#4338CA"; });
    scatterCaretBtn.addEventListener("mouseleave", () => { scatterCaretBtn.style.color = "#8c8c8c"; });
    scatterCaretBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void handleScatterMenuClick(scatterBtn, scatterCaretBtn, barEl);
    });

    const downloadBtn = Array.from(barEl.children || []).find(
      (el) => String(el.textContent || "").trim() === "下载"
    );
    if (downloadBtn && downloadBtn.parentNode === barEl) {
      const afterDownload = downloadBtn.nextSibling;
      barEl.insertBefore(sep, afterDownload);
      barEl.insertBefore(btn, afterDownload);
      barEl.insertBefore(sep2, afterDownload);
      barEl.insertBefore(scatterBtn, afterDownload);
      barEl.insertBefore(scatterCaretBtn, afterDownload);
    } else {
      barEl.appendChild(sep);
      barEl.appendChild(btn);
      barEl.appendChild(sep2);
      barEl.appendChild(scatterBtn);
      barEl.appendChild(scatterCaretBtn);
    }
  }

  function scanAndInjectDirectButtons() {
    try {
      const bars = document.querySelectorAll(".weibo-copy-actions-bar");
      for (const bar of bars) {
        injectDirectButtonIntoBar(bar);
      }
    } catch (_) {}
  }

  let injectDebounceTimer = null;
  function scheduleInjectDirectButtons() {
    if (injectDebounceTimer) return;
    injectDebounceTimer = setTimeout(() => {
      injectDebounceTimer = null;
      if (!document.hidden) scanAndInjectDirectButtons();
    }, 120);
  }

  const barObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.addedNodes && m.addedNodes.length > 0) {
        scheduleInjectDirectButtons();
        break;
      }
    }
  });
  if (document.body) {
    barObserver.observe(document.body, { childList: true, subtree: true });
  }
  scanAndInjectDirectButtons();

  let autoRelayBannerEl = null;
  let autoRelayTimer = null;
  let autoRelayKeydownHandler = null;

  function dismissAutoRelayBanner() {
    if (autoRelayTimer) {
      clearInterval(autoRelayTimer);
      autoRelayTimer = null;
    }
    if (autoRelayKeydownHandler) {
      try { window.removeEventListener("keydown", autoRelayKeydownHandler, true); } catch (_) {}
      autoRelayKeydownHandler = null;
    }
    if (autoRelayBannerEl) {
      try { autoRelayBannerEl.remove(); } catch (_) {}
      autoRelayBannerEl = null;
    }
  }

  function showAutoRelayBanner(info) {
    dismissAutoRelayBanner();
    if (!document.body || !info || !info.relayId) return;

    const relayId = String(info.relayId);
    let activePresetId = String(info.presetId || "");
    let activePresetName = String(info.presetName || "默认分组");
    let activeCount = Number(info.accountCount || 0);
    const presets = Array.isArray(info.presets) ? info.presets : [];
    const mode = String(info.mode || "countdown");
    const totalDelaySec = Math.max(1, Number(info.delaySec || 8));
    let remainSec = totalDelaySec;
    let executing = false;
    let pausedForSwitch = false;
    let pausedByHover = false;

    const box = document.createElement("div");
    box.id = "wb-sync-auto-relay-banner";
    box.style.cssText = [
      "position:fixed",
      "top:62px",
      "left:50%",
      "transform:translate(-50%,-6px)",
      "opacity:0",
      "z-index:2147483647",
      "width:max-content",
      "max-width:min(420px, calc(100vw - 24px))",
      "overflow:hidden",
      "background:linear-gradient(180deg, rgba(255,255,255,0.97) 0%, rgba(246,248,255,0.93) 100%)",
      "backdrop-filter:blur(20px) saturate(170%)",
      "-webkit-backdrop-filter:blur(20px) saturate(170%)",
      "color:#18181B",
      "border:1px solid rgba(15,23,42,0.11)",
      "border-radius:12px",
      "padding:6px 8px 8px 10px",
      "box-shadow:0 10px 26px -8px rgba(15,23,42,0.16), 0 2px 8px -2px rgba(15,23,42,0.07), inset 0 1px 0 rgba(255,255,255,0.94)",
      "font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI','PingFang SC','Microsoft YaHei',sans-serif",
      "font-size:12px",
      "line-height:1.3",
      "box-sizing:border-box",
      "transition:transform 0.2s cubic-bezier(0.22,1,0.36,1), opacity 0.16s ease",
    ].join(";");

    const mainRow = document.createElement("div");
    mainRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:9px;";

    const leftWrap = document.createElement("div");
    leftWrap.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;flex:1;";

    const dotEl = document.createElement("span");
    dotEl.style.cssText = "width:6px;height:6px;border-radius:999px;background:#4338CA;box-shadow:0 0 0 2.5px rgba(67,56,202,0.13);flex-shrink:0;";

    const badgeEl = document.createElement("span");
    badgeEl.style.cssText = [
      "flex-shrink:0",
      "padding:1px 6px",
      "border-radius:999px",
      "font-size:11px",
      "font-weight:700",
      "font-variant-numeric:tabular-nums",
      "background:rgba(67,56,202,0.09)",
      "color:#4338CA",
      "border:1px solid rgba(67,56,202,0.20)",
      "white-space:nowrap",
    ].join(";");

    const titleEl = document.createElement("span");
    titleEl.style.cssText = "font-weight:600;color:#18181B;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:150px;";
    if (info.summary) titleEl.title = info.summary;

    leftWrap.appendChild(dotEl);
    leftWrap.appendChild(badgeEl);
    leftWrap.appendChild(titleEl);

    const btnRow = document.createElement("div");
    btnRow.style.cssText = "display:flex;align-items:center;gap:5px;flex-shrink:0;";

    const mkBtn = (text, variant) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      const base = "display:inline-flex;align-items:center;justify-content:center;gap:3px;height:26px;border-radius:7px;padding:0 9px;font-size:11.5px;font-weight:600;cursor:pointer;line-height:1;white-space:nowrap;transition:background .15s ease,border-color .15s ease,color .15s ease;font-family:inherit;box-sizing:border-box;";
      if (variant === "primary") {
        b.style.cssText = `${base}border:1px solid #18181B;background:#18181B;color:#FFFFFF;`;
        b.addEventListener("mouseenter", () => { if (!b.disabled) b.style.background = "#27272A"; });
        b.addEventListener("mouseleave", () => { if (!b.disabled) b.style.background = "#18181B"; });
      } else if (variant === "secondary") {
        b.style.cssText = `${base}border:1px solid rgba(15,23,42,0.11);background:rgba(15,23,42,0.05);color:#18181B;font-weight:500;padding:0 8px;`;
        b.addEventListener("mouseenter", () => { if (!b.disabled) { b.style.background = "rgba(15,23,42,0.09)"; b.style.borderColor = "rgba(15,23,42,0.20)"; } });
        b.addEventListener("mouseleave", () => { if (!b.disabled) { b.style.background = "rgba(15,23,42,0.05)"; b.style.borderColor = "rgba(15,23,42,0.11)"; } });
      } else if (variant === "danger") {
        b.style.cssText = `${base}min-width:62px;padding:0 11px;border:1px solid rgba(220,38,38,0.32);background:rgba(220,38,38,0.08);color:#B91C1C;`;
        b.addEventListener("mouseenter", () => {
          if (!b.disabled) {
            b.style.background = "rgba(220,38,38,0.16)";
            b.style.borderColor = "rgba(220,38,38,0.52)";
            b.style.color = "#991B1B";
          }
        });
        b.addEventListener("mouseleave", () => {
          if (!b.disabled) {
            b.style.background = "rgba(220,38,38,0.08)";
            b.style.borderColor = "rgba(220,38,38,0.32)";
            b.style.color = "#B91C1C";
          }
        });
      } else {
        b.style.cssText = `${base}height:24px;border:1px solid rgba(15,23,42,0.10);background:#FFFFFF;color:#18181B;padding:0 8px;font-size:11px;font-weight:500;`;
        b.addEventListener("mouseenter", () => { if (!b.disabled) { b.style.background = "rgba(67,56,202,0.08)"; b.style.borderColor = "rgba(67,56,202,0.28)"; b.style.color = "#4338CA"; } });
        b.addEventListener("mouseleave", () => { if (!b.disabled) { b.style.background = "#FFFFFF"; b.style.borderColor = "rgba(15,23,42,0.10)"; b.style.color = "#18181B"; } });
      }
      return b;
    };

    const btnSend = mkBtn(mode === "manual" ? "散列" : "立即发", "primary");
    const btnSwitch = presets.length > 1 ? mkBtn("换组", "secondary") : null;
    const btnCancel = mkBtn("取消", "danger");
    btnCancel.title = "取消本次自动散列并记住该话题24小时（快捷键 Esc）";

    const pickerRow = document.createElement("div");
    pickerRow.style.cssText = "display:none;margin-top:7px;padding-top:7px;border-top:1px solid rgba(15,23,42,0.08);gap:5px;flex-wrap:wrap;";

    const progressTrack = document.createElement("div");
    progressTrack.style.cssText = "position:absolute;left:0;right:0;bottom:0;height:2.5px;background:rgba(15,23,42,0.06);overflow:hidden;";
    const progressFill = document.createElement("div");
    progressFill.style.cssText = "height:100%;width:100%;background:linear-gradient(90deg,#4338CA,#6366F1);transition:width 0.95s linear;";
    progressTrack.appendChild(progressFill);

    const renderTitle = () => {
      titleEl.textContent = `${activePresetName}(${activeCount}号)`;
      if (executing) {
        badgeEl.textContent = "发送中";
        progressFill.style.width = "100%";
      } else if (mode === "countdown" && pausedForSwitch) {
        badgeEl.textContent = "选组";
      } else if (mode === "countdown" && pausedByHover) {
        badgeEl.textContent = `${remainSec}s 停`;
      } else if (mode === "countdown") {
        badgeEl.textContent = `${remainSec}s`;
        const pct = Math.max(0, Math.min(100, Math.round((remainSec / totalDelaySec) * 100)));
        progressFill.style.width = `${pct}%`;
      } else {
        badgeEl.textContent = "待确认";
        progressFill.style.width = "0%";
      }
    };

    const runExecute = async () => {
      if (executing) return;
      executing = true;
      if (autoRelayTimer) {
        clearInterval(autoRelayTimer);
        autoRelayTimer = null;
      }
      if (autoRelayKeydownHandler) {
        try { window.removeEventListener("keydown", autoRelayKeydownHandler, true); } catch (_) {}
        autoRelayKeydownHandler = null;
      }
      btnSend.disabled = true;
      if (btnSwitch) btnSwitch.disabled = true;
      btnCancel.disabled = true;
      renderTitle();
      try {
        const resp = await chrome.runtime?.sendMessage?.({
          action: "AUTO_RELAY_EXECUTE",
          relayId,
          presetId: activePresetId,
        });
        dismissAutoRelayBanner();
        if (resp && resp.ok) {
          if (resp.queued) {
            showDirectToast(`已加入排队：散列至【${resp.presetName || activePresetName}(${resp.accountCount || activeCount}号)】`);
          } else {
            showDirectToast(`已触发自动散列至【${resp.presetName || activePresetName}(${resp.accountCount || activeCount}号)】`);
          }
        } else {
          showDirectToast(`自动散列失败：${resp?.error || "请检查插件日志"}`, true);
        }
      } catch (err) {
        dismissAutoRelayBanner();
        showDirectToast(`自动散列异常：${err?.message || "请重试"}`, true);
      }
    };

    const runCancel = async () => {
      if (executing) return;
      dismissAutoRelayBanner();
      let mutedTopic = "";
      try {
        const resp = await chrome.runtime?.sendMessage?.({ action: "AUTO_RELAY_CANCEL", relayId });
        if (resp && Array.isArray(resp.mutedTopics) && resp.mutedTopics[0]) {
          mutedTopic = String(resp.mutedTopics[0]).trim();
        }
      } catch (_) {}
      showDirectToast(
        mutedTopic
          ? `已取消，24h内跳过 #${mutedTopic}#`
          : "已取消本次自动散列"
      );
    };

    box.addEventListener("mouseenter", () => {
      if (mode === "countdown" && !executing) {
        pausedByHover = true;
        renderTitle();
      }
    });
    box.addEventListener("mouseleave", () => {
      if (mode === "countdown" && !executing) {
        pausedByHover = false;
        renderTitle();
      }
    });

    autoRelayKeydownHandler = (e) => {
      if (e && e.key === "Escape" && !executing) {
        e.preventDefault();
        void runCancel();
      }
    };
    window.addEventListener("keydown", autoRelayKeydownHandler, true);

    btnSend.addEventListener("click", () => { void runExecute(); });
    btnCancel.addEventListener("click", () => { void runCancel(); });

    if (btnSwitch) {
      for (const p of presets) {
        const chip = mkBtn(`${p.name} (${p.count})`, "chip");
        chip.addEventListener("click", () => {
          activePresetId = String(p.id || p.name);
          activePresetName = String(p.name);
          activeCount = Number(p.count || 0);
          void runExecute();
        });
        pickerRow.appendChild(chip);
      }
      btnSwitch.addEventListener("click", () => {
        pausedForSwitch = true;
        if (autoRelayTimer) {
          clearInterval(autoRelayTimer);
          autoRelayTimer = null;
        }
        pickerRow.style.display = pickerRow.style.display === "none" ? "flex" : "none";
        renderTitle();
      });
    }

    btnRow.appendChild(btnSend);
    if (btnSwitch) btnRow.appendChild(btnSwitch);
    btnRow.appendChild(btnCancel);
    mainRow.appendChild(leftWrap);
    mainRow.appendChild(btnRow);
    box.appendChild(mainRow);
    if (btnSwitch) box.appendChild(pickerRow);
    if (mode === "countdown") box.appendChild(progressTrack);
    document.body.appendChild(box);
    autoRelayBannerEl = box;
    renderTitle();

    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (autoRelayBannerEl === box) {
          box.style.transform = "translate(-50%,0)";
          box.style.opacity = "1";
        }
      });
    } else {
      box.style.transform = "translate(-50%,0)";
      box.style.opacity = "1";
    }

    if (mode === "countdown") {
      autoRelayTimer = setInterval(() => {
        if (executing || pausedForSwitch || pausedByHover) return;
        remainSec -= 1;
        if (remainSec <= 0) {
          void runExecute();
        } else {
          renderTitle();
        }
      }, 1000);
    } else {
      let idleSec = 0;
      autoRelayTimer = setInterval(() => {
        if (pausedByHover || pausedForSwitch) return;
        idleSec += 1;
        if (idleSec >= 45) {
          void runCancel();
        }
      }, 1000);
    }
  }

  async function handleAutoRelayWindowMessage(event) {
    try {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const msg = event.data;
      if (!msg || msg.source !== "wb-sync-post-observer" || msg.type !== "WEIBO_POST_CREATED") return;
      const resp = await chrome.runtime?.sendMessage?.({
        action: "AUTO_RELAY_DETECTED",
        payload: msg.payload || {},
      });
      if (!resp || !resp.ok || resp.ignored) return;
      if (resp.firedImmediately) {
        showDirectToast(
          resp.queued
            ? `已自动排队散列至【${resp.presetName}(${resp.accountCount}号)】`
            : `已自动散列发布至【${resp.presetName}(${resp.accountCount}号)】`
        );
        return;
      }
      if (resp.shouldPrompt) {
        showAutoRelayBanner(resp);
      }
    } catch (_) {}
  }

  // 发稿中台（ai-publish-platform.weibo.com）手动发布只读旁路感知 + 登录 Token 被动镜像：
  // 仅观察发布结果弹窗或成功轻提示出现，并把 localStorage 里的 user-store.userInfo.token 同步给后台用于发前 15 分钟静默预检。
  let platformObserver = null;
  let platformHintDebounce = null;
  let lastPlatformHintAt = 0;
  let lastPlatformSignalKey = "";
  let lastSyncedPlatformToken = "";
  let lastPlatformTokenSyncAt = 0;
  let handlePlatformStorageSync = null;
  const isAiPublishPlatform = /^ai-publish-platform\.weibo\.com$/i.test(String(window.location.hostname || ""));
  if (isAiPublishPlatform && document.body) {
    const syncPlatformAuthToken = (force = false) => {
      try {
        const now = Date.now();
        if (!force && now - lastPlatformTokenSyncAt < 5000) return;
        const raw = window.localStorage?.getItem("user-store");
        if (!raw) return;
        const parsed = JSON.parse(raw);
        const token = String(parsed?.userInfo?.token || "").trim();
        if (!token || (!force && token === lastSyncedPlatformToken)) return;
        lastSyncedPlatformToken = token;
        lastPlatformTokenSyncAt = now;
        chrome.runtime?.sendMessage?.({
          action: "SYNC_PLATFORM_AUTH_TOKEN",
          payload: { token, ts: now },
        })?.catch?.(() => {});
      } catch (_) {}
    };
    syncPlatformAuthToken(true);
    handlePlatformStorageSync = (evt) => {
      if (!evt || evt.key === "user-store") syncPlatformAuthToken(true);
    };
    window.addEventListener("storage", handlePlatformStorageSync);
    const isNodeShown = (el) => {
      if (!el || typeof el.getBoundingClientRect !== "function") return false;
      const st = window.getComputedStyle(el);
      if (!st || st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const detectPlatformPublishSignal = () => {
      const modal = document.querySelector(".publish_model");
      if (modal && isNodeShown(modal)) {
        const txt = String(modal.innerText || modal.textContent || "").replace(/\s+/g, " ").trim();
        if (!/失败|错误|异常/.test(txt) && (/发布成功|复制链接|查看微博|weibo\.com|已完成/.test(txt) || modal.querySelector("a[href*='weibo.com']"))) {
          return { signal: "publish_model", key: `publish_model:${txt.slice(0, 80)}` };
        }
      }
      const msgs = document.querySelectorAll('.n-message, .n-notification, [role="alert"]');
      for (const m of msgs) {
        if (!isNodeShown(m)) continue;
        const txt = String(m.innerText || m.textContent || "").replace(/\s+/g, " ").trim();
        if (/发布成功|提交成功|发送成功/.test(txt) && !/失败|错误|异常/.test(txt)) {
          return { signal: "success_toast", key: `success_toast:${txt.slice(0, 80)}` };
        }
      }
      return null;
    };
    const schedulePlatformHintScan = () => {
      syncPlatformAuthToken(false);
      if (platformHintDebounce) clearTimeout(platformHintDebounce);
      platformHintDebounce = setTimeout(() => {
        platformHintDebounce = null;
        const detected = detectPlatformPublishSignal();
        if (!detected) {
          lastPlatformSignalKey = "";
          return;
        }
        if (detected.key === lastPlatformSignalKey) return;
        const now = Date.now();
        if (now - lastPlatformHintAt < 6000) return;
        lastPlatformSignalKey = detected.key;
        lastPlatformHintAt = now;
        try {
          chrome.runtime?.sendMessage?.({
            action: "TOPIC_PIN_PLATFORM_PUBLISH_HINT",
            payload: { url: window.location.href, signal: detected.signal, ts: now },
          })?.catch?.(() => {});
        } catch (_) {}
      }, 260);
    };
    platformObserver = new MutationObserver(() => {
      schedulePlatformHintScan();
    });
    platformObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
  }

  window.addEventListener("message", handleAutoRelayWindowMessage);
  window.addEventListener("pointerdown", handleToolkitFullCopyTrigger, { capture: true, passive: true });
  window.addEventListener("click", handleToolkitFullCopyTrigger, { capture: true, passive: true });
  window.__weiboSyncCopyBridgeCleanup = () => {
    window.removeEventListener("message", handleAutoRelayWindowMessage);
    window.removeEventListener("pointerdown", handleToolkitFullCopyTrigger, { capture: true });
    window.removeEventListener("click", handleToolkitFullCopyTrigger, { capture: true });
    dismissAutoRelayBanner();
    dismissScatterMenu();
    if (handlePlatformStorageSync) window.removeEventListener("storage", handlePlatformStorageSync);
    try { barObserver.disconnect(); } catch (_) {}
    try { platformObserver?.disconnect?.(); } catch (_) {}
    if (platformHintDebounce) {
      clearTimeout(platformHintDebounce);
      platformHintDebounce = null;
    }
    if (injectDebounceTimer) {
      clearTimeout(injectDebounceTimer);
      injectDebounceTimer = null;
    }
    try {
      document.querySelectorAll(`[${DIRECT_BTN_ATTR}="1"], [${SCATTER_BTN_ATTR}="1"], [${DIRECT_SEP_ATTR}="1"]`).forEach((n) => n.remove());
    } catch (_) {}
  };
})();

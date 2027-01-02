/**
 * content_scripts/weibo_post_observer.js (MAIN world, passive read-only)
 * 仅旁路监听 PC 微博网页版发博成功响应（不修改任何请求或响应），
 * 通过 window.postMessage 通知 isolated world 桥接脚本处理自动散列直发。
 */
(function () {
  if (window.__weiboSyncPostObserverInstalled) return;
  window.__weiboSyncPostObserverInstalled = true;

  const MSG_SOURCE = "wb-sync-post-observer";
  const PUBLISH_URL_RE = /(?:\/ajax\/statuses\/(?:update|normal_post)|\/aj\/mblog\/add)(?:[?#]|$)/i;
  const EXCLUDE_URL_RE = /(?:\/repost|\/comments|\/buildComments|\/destroy|\/edit)(?:[?#]|$)/i;
  const emittedMap = new Map();

  function isPublishUrl(rawUrl) {
    try {
      const s = String(rawUrl || "");
      if (!s || EXCLUDE_URL_RE.test(s)) return false;
      return PUBLISH_URL_RE.test(s);
    } catch (_) {
      return false;
    }
  }

  function extractVisibleFromRequestBody(body) {
    try {
      if (!body) return null;
      let raw = null;
      if (typeof FormData === "function" && body instanceof FormData) {
        raw = body.get("visible");
      } else if (typeof URLSearchParams === "function" && body instanceof URLSearchParams) {
        raw = body.get("visible");
      } else if (typeof body === "string") {
        const s = body.trim();
        if (s.startsWith("{")) {
          const parsed = JSON.parse(s);
          raw = parsed && typeof parsed === "object" ? (parsed.visible?.type ?? parsed.visible) : null;
        } else if (s.includes("visible=")) {
          raw = new URLSearchParams(s).get("visible");
        }
      }
      if (raw != null && raw !== "") {
        const n = Number(raw);
        if (Number.isFinite(n)) return n;
      }
    } catch (_) {}
    return null;
  }

  function extractPostFromResponse(json, reqVisibleType = null) {
    if (!json || typeof json !== "object") return null;
    const okFlag = json.ok === 1 || json.ok === true || String(json.code || "") === "100000";
    if (!okFlag) return null;
    const rawData = json.data && typeof json.data === "object"
      ? (json.data.data && typeof json.data.data === "object" && (json.data.data.mid || json.data.data.mblogid)
          ? json.data.data
          : json.data)
      : json;
    if (!rawData || typeof rawData !== "object") return null;
    const bid = String(rawData.mblogid || rawData.bid || "").trim();
    const mid = String(rawData.idstr || rawData.mid || (rawData.id ? String(rawData.id) : "")).trim();
    if (!bid && !mid) return null;
    const author = String(rawData.user?.screen_name || rawData.screen_name || "").trim();
    const uid = String(rawData.user?.idstr || rawData.user?.id || "").trim();
    const isRetweet = Boolean(rawData.retweeted_status && typeof rawData.retweeted_status === "object");
    const decodeHtml = (s) => {
      let out = String(s || "");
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
    };
    const textRaw = decodeHtml(String(rawData.text_raw || rawData.text || "").replace(/<[^>]+>/g, "")).trim().slice(0, 2000);
    const piType = String(rawData.page_info?.object_type || rawData.page_info?.type || "").toLowerCase();
    const piUrl = String(rawData.page_info?.page_url || rawData.page_info?.short_url || "");
    const isVote = Boolean(
      rawData.is_vote ||
      rawData.vote ||
      rawData.vote_id ||
      piType.includes("vote") ||
      piType.includes("poll") ||
      /vote\.weibo\.com/i.test(piUrl) ||
      /https?:\/\/vote\.weibo\.com\/\S+/i.test(textRaw)
    );
    let visibleType = null;
    let visibleListId = 0;
    const rawVisible = rawData.visible;
    if (rawVisible && typeof rawVisible === "object") {
      if (rawVisible.type != null && rawVisible.type !== "") {
        const n = Number(rawVisible.type);
        if (Number.isFinite(n)) visibleType = n;
      }
      if (rawVisible.list_id != null && rawVisible.list_id !== "") {
        const l = Number(rawVisible.list_id);
        if (Number.isFinite(l)) visibleListId = l;
      }
    } else if (rawVisible != null && rawVisible !== "") {
      const n = Number(rawVisible);
      if (Number.isFinite(n)) visibleType = n;
    }
    if (visibleType === null && reqVisibleType != null && Number.isFinite(Number(reqVisibleType))) {
      visibleType = Number(reqVisibleType);
    }
    return { bid, mid, uid, author, isRetweet, isVote, visibleType, visibleListId, textRaw, ts: Date.now() };
  }

  function emitPostCreated(json, reqVisibleType = null) {
    try {
      const payload = extractPostFromResponse(json, reqVisibleType);
      if (!payload) return;
      const key = payload.mid || payload.bid;
      const now = Date.now();
      for (const [k, ts] of emittedMap.entries()) {
        if (now - ts > 60000) emittedMap.delete(k);
      }
      if (emittedMap.has(key)) return;
      emittedMap.set(key, now);
      window.postMessage(
        { source: MSG_SOURCE, type: "WEIBO_POST_CREATED", payload },
        window.location.origin
      );
    } catch (_) {}
  }

  // 1. Passive fetch observer
  try {
    if (typeof window.fetch === "function") {
      const origFetch = window.fetch;
      window.fetch = function (...args) {
        const req = args[0];
        const init = args[1];
        let url = "";
        let method = "GET";
        let reqVisibleType = null;
        try {
          url = typeof req === "string" ? req : String(req?.url || "");
          method = String(init?.method || (typeof req === "object" && req?.method) || "GET").toUpperCase();
          if (method === "POST" && isPublishUrl(url)) {
            reqVisibleType = extractVisibleFromRequestBody(init?.body);
          }
        } catch (_) {}
        const promise = origFetch.apply(this, args);
        if (method === "POST" && isPublishUrl(url) && promise && typeof promise.then === "function") {
          promise.then((res) => {
            try {
              if (!res || !res.ok || typeof res.clone !== "function") return;
              res.clone().json().then((json) => emitPostCreated(json, reqVisibleType)).catch(() => {});
            } catch (_) {}
          }).catch(() => {});
        }
        return promise;
      };
    }
  } catch (_) {}

  // 2. Passive XMLHttpRequest observer
  try {
    if (typeof XMLHttpRequest === "function" && XMLHttpRequest.prototype) {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        try {
          this.__wbSyncMethod = String(method || "GET").toUpperCase();
          this.__wbSyncUrl = String(url || "");
        } catch (_) {}
        return origOpen.call(this, method, url, ...rest);
      };
      XMLHttpRequest.prototype.send = function (...args) {
        try {
          if (this.__wbSyncMethod === "POST" && isPublishUrl(this.__wbSyncUrl)) {
            const reqVisibleType = extractVisibleFromRequestBody(args[0]);
            this.addEventListener("load", function () {
              try {
                if (this.status < 200 || this.status >= 300) return;
                let json = null;
                if (this.responseType === "json") {
                  json = this.response;
                } else if (!this.responseType || this.responseType === "text") {
                  json = JSON.parse(String(this.responseText || ""));
                }
                if (json) emitPostCreated(json, reqVisibleType);
              } catch (_) {}
            }, { once: true });
          }
        } catch (_) {}
        return origSend.apply(this, args);
      };
    }
  } catch (_) {}
})();

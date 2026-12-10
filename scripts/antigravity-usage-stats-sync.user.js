// ==UserScript==
// @name         Antigravity Usage Stats Sync
// @namespace    https://zerexa.net/
// @version      1.0.0
// @description  Sync my Antigravity (反重力) quota usage to my blog
// @match        https://antigravity.google.com/*
// @match        https://antigravity.google/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      www.io.hk.cn
// @run-at       document-start
// ==/UserScript==

(function () {
  "use strict";

  // Antigravity 没有公开的网页用量接口，额度只在网页版/App 自己的请求里
  // 以 remainingFraction（剩余比例）+ resetTime 的形式出现。本脚本在
  // Antigravity 网页版里旁路观察页面自己发出的请求响应，提取额度窗口后
  // 同步到博客；它不读取 Google Cookie、OAuth token 或任何凭据，
  // 也不会自己向 Google 发起额度查询。打开网页版并查看用量
  // （或等待页面刷新额度）后即会同步。
  const WORKER_URL =
    "https://www.io.hk.cn/api/token-stats/antigravity/update";

  const SYNC_TOKEN =
    "REPLACE_WITH_YOUR_SYNC_TOKEN";

  const SYNC_INTERVAL = 30 * 60 * 1000;
  const LAST_SYNC_KEY = "zerexa-antigravity-last-sync";
  const PENDING_KEY = "zerexa-antigravity-pending";
  // 最近一次成功上传的观测时间单独保留：pending 上传后会被删除，
  // 没有它，其他标签页里后读完的旧响应仍能把旧额度重新上传覆盖新数据。
  const UPLOADED_KEY = "zerexa-antigravity-uploaded-captured-at";
  const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;

  const BUCKET_LABELS = {
    "gemini-5h": "Gemini · 5 小时窗口",
    "gemini-weekly": "Gemini · 每周窗口",
    "3p-5h": "Claude / GPT · 5 小时窗口",
    "3p-weekly": "Claude / GPT · 每周窗口"
  };

  function fractionOf(bucket) {
    const value = bucket.remainingFraction ?? bucket.remaining_fraction;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1.0001
      ? Math.min(1, value)
      : null;
  }

  function windowFrom(bucket, groupName, index) {
    const remaining = fractionOf(bucket);
    if (remaining === null) return null;
    const bucketId = bucket.bucketId || bucket.bucket_id || "";
    const id = (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucketId) ? bucketId : "quota-" + index).slice(0, 64);
    const label = BUCKET_LABELS[bucketId] ||
      [groupName, bucket.displayName || bucket.display_name || bucket.window]
        .filter(value => typeof value === "string" && value.trim())
        .join(" · ") ||
      "额度窗口";
    const window = { id, label: label.slice(0, 80), usedPercent: (1 - remaining) * 100 };
    const reset = bucket.resetTime || bucket.reset_time;
    if (typeof reset === "string" && Number.isFinite(Date.parse(reset))) {
      window.resetAt = new Date(reset).toISOString();
    }
    return window;
  }

  // 递归寻找 { groups: [{ displayName, buckets: [...] }] } 形状的额度响应，
  // 也接受顶层直接是 buckets 数组的形状；其余响应一律忽略。
  function extractWindows(data) {
    const found = new Map();
    const seen = new Set();
    // 节点预算：大响应只遍历有限节点，限制采集的 CPU/内存开销。
    let budget = 20000;
    function visit(node, depth) {
      if (!node || typeof node !== "object" || depth > 8 || seen.has(node) || budget-- <= 0) return;
      seen.add(node);
      if (Array.isArray(node.groups)) {
        node.groups.forEach((group, groupIndex) => {
          if (!group || !Array.isArray(group.buckets)) return;
          group.buckets.forEach((bucket, bucketIndex) => {
            if (!bucket || typeof bucket !== "object") return;
            const window = windowFrom(bucket, group.displayName || group.display_name, groupIndex + "-" + bucketIndex);
            if (window) found.set(window.id, window);
          });
        });
      }
      if (Array.isArray(node.buckets)) {
        node.buckets.forEach((bucket, index) => {
          if (!bucket || typeof bucket !== "object") return;
          const window = windowFrom(bucket, "", index);
          if (window) found.set(window.id, window);
        });
      }
      for (const [key, value] of Object.entries(node)) {
        // groups / buckets 已在上面转换过，不再递归进入，避免重复窗口。
        if ((key === "groups" && Array.isArray(node.groups)) || (key === "buckets" && Array.isArray(node.buckets))) continue;
        visit(value, depth + 1);
      }
    }
    visit(data, 0);
    return [...found.values()].slice(0, 12);
  }

  function maybeUpload() {
    if (!SYNC_TOKEN || SYNC_TOKEN.includes("REPLACE_WITH")) return;
    try { uploadPending(); } catch (error) { console.error("[Antigravity Stats] Upload error:", error); }
  }

  let uploading = false;
  function uploadPending(force) {
    // 跨标签页串行化：Web Lock 覆盖整个上传，避免旧快照后写覆盖新快照。
    if (navigator.locks && navigator.locks.request) {
      navigator.locks.request("antigravity-stats-upload", () => uploadCore(force))
        .catch(error => console.error("[Antigravity Stats] Upload lock error:", error));
    } else {
      uploadCore(force);
    }
  }
  function uploadCore(force) {
    return new Promise(resolve => {
    if (uploading) { resolve(); return; }
    let pending = null;
    const pendingText = localStorage.getItem(PENDING_KEY);
    try { pending = JSON.parse(pendingText || "null"); } catch { pending = null; }
    if (!pending || !Array.isArray(pending.windows) || !pending.windows.length) { resolve(); return; }
    // 待传记录带捕获时间；过期的旧额度直接丢弃，等下一次新捕获，
    // 不能把几天前的读数重新标记为刚同步。
    if (!Number.isFinite(pending.capturedAt) || Date.now() - pending.capturedAt > SYNC_INTERVAL * 2) {
      if (localStorage.getItem(PENDING_KEY) === pendingText) localStorage.removeItem(PENDING_KEY);
      resolve();
      return;
    }
    // 上传锁内再比一次：不晚于已上传观测的待传记录直接丢弃。
    const uploadedAt = Number(localStorage.getItem(UPLOADED_KEY) || 0);
    if (Number.isFinite(uploadedAt) && pending.capturedAt <= uploadedAt) {
      if (localStorage.getItem(PENDING_KEY) === pendingText) localStorage.removeItem(PENDING_KEY);
      resolve();
      return;
    }
    const lastSync = Number(localStorage.getItem(LAST_SYNC_KEY) || 0);
    if (!force && Date.now() - lastSync < SYNC_INTERVAL) { resolve(); return; }
    uploading = true;
    const finish = () => {
      uploading = false;
      resolve();
      // 上传期间捕获到了更新的数据，立即接着传，避免旧数据覆盖新数据。
      const current = localStorage.getItem(PENDING_KEY);
      if (current && current !== pendingText) uploadPending(true);
    };
    GM_xmlhttpRequest({
      method: "POST",
      url: WORKER_URL,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SYNC_TOKEN}`
      },
      data: JSON.stringify({ windows: pending.windows }),
      timeout: 30000,
      onload(res) {
        try {
          if (res.status >= 200 && res.status < 300) {
            try { localStorage.setItem(LAST_SYNC_KEY, String(Date.now())); } catch { /* 存储异常不阻塞 */ }
            try {
              const uploaded = Number(localStorage.getItem(UPLOADED_KEY) || 0);
              if (!Number.isFinite(uploaded) || pending.capturedAt > uploaded) {
                localStorage.setItem(UPLOADED_KEY, String(pending.capturedAt));
              }
            } catch { /* 存储异常不阻塞 */ }
            // 上传期间若已捕获到更新的数据，保留它供后续上传，只清本次这份。
            try {
              if (localStorage.getItem(PENDING_KEY) === pendingText) localStorage.removeItem(PENDING_KEY);
            } catch { /* 存储异常不阻塞 */ }
            console.log("[Antigravity Stats] Synced successfully");
          } else {
            console.error("[Antigravity Stats] Upload failed:", res.status, res.responseText);
          }
        } finally { finish(); }
      },
      onerror(error) {
        console.error("[Antigravity Stats] Worker request failed:", error);
        finish();
      },
      ontimeout() { finish(); },
      onabort() { finish(); }
    });
    });
  }

  // 观测顺序在读取响应体之前记录：先开始读取的旧响应可能后读完，
  // 提交时拒绝早于已接受观测的结果，避免旧采集覆盖新采集。
  let captureSeq = 0;
  let acceptedSeq = 0;
  function capture(data, seq, observedAt) {
    try {
      const windows = extractWindows(data);
      if (!windows.length) return;
      if (seq < acceptedSeq) return;
      // 其他标签页已写入更新的待传记录时，同样不能用旧观测覆盖。
      try {
        const existing = JSON.parse(localStorage.getItem(PENDING_KEY) || "null");
        if (existing && Number.isFinite(existing.capturedAt) && existing.capturedAt > observedAt) return;
      } catch { /* 待传记录损坏时按无记录处理 */ }
      localStorage.setItem(PENDING_KEY, JSON.stringify({ windows, capturedAt: observedAt }));
      acceptedSeq = seq;
      maybeUpload();
    } catch (error) {
      console.error("[Antigravity Stats] Capture error:", error);
    }
  }

  function captureText(text, seq, observedAt) {
    if (typeof text !== "string" || text.length > 2 * 1024 * 1024) return;
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return;
    if (!text.includes("remainingFraction") && !text.includes("remaining_fraction")) return;
    try { capture(JSON.parse(text), seq, observedAt); } catch { /* 不是 JSON 响应，忽略 */ }
  }

  // 旁路观察页面自己的 fetch / XHR 响应，不改请求、不改响应。
  const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
  async function captureResponse(response) {
    const seq = ++captureSeq;
    const observedAt = Date.now();
    try {
      // 非 2xx 是失败响应，即使带额度字段也不能记为新观测。
      if (!(response.status >= 200 && response.status < 300)) return;
      // 只看 JSON 响应：流式聊天等非 JSON 响应直接跳过，不克隆、不缓冲。
      const type = response.headers && response.headers.get("content-type") || "";
      if (!/json/i.test(type)) return;
      const length = Number(response.headers.get("content-length") || 0);
      if (length > MAX_CAPTURE_BYTES) return;
      const body = response.clone().body;
      if (!body || typeof body.getReader !== "function") return;
      const reader = body.getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_CAPTURE_BYTES) { await reader.cancel(); return; }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      captureText(new TextDecoder().decode(bytes), seq, observedAt);
    } catch { /* ignore */ }
  }
  const originalFetch = pageWindow.fetch;
  if (typeof originalFetch === "function") {
    pageWindow.fetch = function (...args) {
      const result = originalFetch.apply(this, args);
      result.then(captureResponse).catch(() => {});
      return result;
    };
  }
  const xhrProto = pageWindow.XMLHttpRequest && pageWindow.XMLHttpRequest.prototype;
  if (xhrProto && typeof xhrProto.send === "function") {
    const originalSend = xhrProto.send;
    // 同一 XHR 实例可被 open() 复用且监听器不会被清除，每实例只装一次，
    // 否则后续响应会被所有旧监听器重复采集。
    const instrumented = new WeakSet();
    xhrProto.send = function (...args) {
      if (!instrumented.has(this)) {
        instrumented.add(this);
        this.addEventListener("load", () => {
          try {
            if (!(this.status >= 200 && this.status < 300)) return;
            if (this.responseType === "json") capture(this.response, ++captureSeq, Date.now());
            else if (!this.responseType || this.responseType === "text") captureText(this.responseText, ++captureSeq, Date.now());
          } catch { /* ignore */ }
        });
      }
      return originalSend.apply(this, args);
    };
  }

  if (!SYNC_TOKEN || SYNC_TOKEN.includes("REPLACE_WITH")) {
    console.warn("[Antigravity Stats] SYNC_TOKEN is not configured in the userscript");
  }
  setInterval(maybeUpload, 60 * 1000);
  maybeUpload();
})();

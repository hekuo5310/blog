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
  // 最近一次成功上传的观测单独保留：pending 上传后会被删除，
  // 没有它，其他标签页里后读完的旧响应仍能把旧额度重新上传覆盖新数据。
  // 存 { capturedAt, version, order }：Date.now() 同一毫秒可对应多个
  // 不同观测，不能只按 capturedAt 去重。order 是读取响应体之前在共享锁内
  // 从跨标签页计数器领取的观测顺序，提交时按它判断新旧；version 只保证
  // 待传记录不被误判为已上传，不能用读完的先后给旧观测抬升 version。
  const UPLOADED_KEY = "zerexa-antigravity-uploaded-captured-at";
  const ORDER_KEY = "zerexa-antigravity-capture-order";

  function readUploaded() {
    try {
      const parsed = JSON.parse(localStorage.getItem(UPLOADED_KEY) || "null");
      // 旧版只存 capturedAt 数字，按 version = capturedAt 兼容。
      if (typeof parsed === "number" && Number.isFinite(parsed)) {
        return { capturedAt: parsed, version: parsed, order: null };
      }
      if (parsed && Number.isFinite(parsed.capturedAt)) {
        return {
          capturedAt: parsed.capturedAt,
          version: Number.isFinite(parsed.version) ? parsed.version : parsed.capturedAt,
          order: Number.isFinite(parsed.order) ? parsed.order : null
        };
      }
    } catch { /* 记录损坏时按无记录处理 */ }
    return { capturedAt: 0, version: 0, order: null };
  }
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
    // 上传锁内再比一次：版本不晚于已上传观测的待传记录直接丢弃。
    // 同一毫秒的新观测 version 更大，不会被误丢。
    const pendingVersion = Number.isFinite(pending.version) ? pending.version : pending.capturedAt;
    const uploaded = readUploaded();
    if (pendingVersion <= uploaded.version ||
        (Number.isFinite(pending.order) && uploaded.order !== null && pending.order <= uploaded.order)) {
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
            // 水位保存成功（或已有更新水位覆盖本次观测）后才能删 pending：
            // 存储近配额时新增水位可能失败而删除仍成功，若先删 pending，
            // 慢读完的旧响应就失去了 pending 的顺序检查，可能覆盖新值。
            let watermarkSaved = pendingVersion <= readUploaded().version;
            if (!watermarkSaved) {
              try {
                localStorage.setItem(UPLOADED_KEY, JSON.stringify({
                  capturedAt: pending.capturedAt,
                  version: pendingVersion,
                  order: Number.isFinite(pending.order) ? pending.order : null
                }));
                watermarkSaved = true;
              } catch { /* 水位保存失败时保留 pending 挡住旧观测 */ }
            }
            // 上传期间若已捕获到更新的数据，保留它供后续上传，只清本次这份。
            if (watermarkSaved) {
              try {
                if (localStorage.getItem(PENDING_KEY) === pendingText) localStorage.removeItem(PENDING_KEY);
              } catch { /* 存储异常不阻塞 */ }
            }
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
  // 在读取响应体之前领取跨标签页观测顺序：计数器的读改写用一把独立的
  // Web Lock 串行化（不与上传锁共用，避免上传耗时阻塞响应体读取），
  // 先到达的响应先领号。旧响应即使后读完，order 也
  // 小于先提交的新观测，提交时会被拒绝；同毫秒的真正新观测 order 更大，
  // 不会被一概拒绝。无 Web Lock 时退化为 localStorage 读改写（尽力而为）。
  function claimOrder() {
    const claim = () => {
      try {
        const next = (Number(localStorage.getItem(ORDER_KEY)) || 0) + 1;
        localStorage.setItem(ORDER_KEY, String(next));
        return next;
      } catch {
        // 序号没能持久化就不能用：下一次领号会复用同一 order，
        // 新旧观测的先后比较随之失效。返回 null 放弃本次捕获。
        return null;
      }
    };
    if (navigator.locks && navigator.locks.request) {
      return navigator.locks.request("antigravity-stats-order", claim)
        .catch(() => claim());
    }
    return Promise.resolve(claim());
  }
  function capture(data, seq, observedAt, order) {
    try {
      const windows = extractWindows(data);
      if (!windows.length) return;
      // 读改写必须与上传共用同一把 Web Lock：锁外读到的 existing
      // 可能已被其他标签页更新，再写入会覆盖尚未上传的新观测。
      const store = () => {
        if (seq < acceptedSeq) return false;
        let existing = null;
        try { existing = JSON.parse(localStorage.getItem(PENDING_KEY) || "null"); } catch { /* 待传记录损坏时按无记录处理 */ }
        // 其他标签页已写入更新的待传记录时，同样不能用旧观测覆盖：
        // 双方都有 order 时按 order 比（同毫秒也分先后），否则退回时间比较。
        if (existing && Number.isFinite(existing.order) && Number.isFinite(order)) {
          if (existing.order >= order) return false;
        } else if (existing && Number.isFinite(existing.capturedAt) && existing.capturedAt > observedAt) return false;
        const uploaded = readUploaded();
        if (uploaded.order !== null && Number.isFinite(order)) {
          if (order <= uploaded.order) return false;
        } else if (observedAt < uploaded.capturedAt) return false;
        // 同一毫秒的不同观测靠 version 区分：新观测的 version 必须
        // 大于已上传与现有待传记录的 version，否则会被当成已上传丢弃。
        let version = observedAt;
        if (version <= uploaded.version) version = uploaded.version + 1;
        const existingVersion = existing && Number.isFinite(existing.version)
          ? existing.version
          : existing && existing.capturedAt;
        if (Number.isFinite(existingVersion) && version <= existingVersion) version = existingVersion + 1;
        localStorage.setItem(PENDING_KEY, JSON.stringify({ windows, capturedAt: observedAt, version, order }));
        acceptedSeq = seq;
        return true;
      };
      if (navigator.locks && navigator.locks.request) {
        // 退出临界区后再请求上传，避免在锁内排队等自己。
        navigator.locks.request("antigravity-stats-upload", () => store())
          .then(accepted => { if (accepted) maybeUpload(); })
          .catch(error => console.error("[Antigravity Stats] Capture lock error:", error));
      } else if (store()) {
        maybeUpload();
      }
    } catch (error) {
      console.error("[Antigravity Stats] Capture error:", error);
    }
  }

  function captureText(text, seq, observedAt, order) {
    if (typeof text !== "string" || text.length > 2 * 1024 * 1024) return;
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return;
    if (!text.includes("remainingFraction") && !text.includes("remaining_fraction")) return;
    try { capture(JSON.parse(text), seq, observedAt, order); } catch { /* 不是 JSON 响应，忽略 */ }
  }

  // 旁路观察页面自己的 fetch / XHR 响应，不改请求、不改响应。
  const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
  async function captureResponse(response) {
    const seq = ++captureSeq;
    const observedAt = Date.now();
    try {
      // 状态、类型、长度检查与克隆必须在首次 await 前同步完成：
      // 本回调先于页面自己的 then 回调运行，一旦让出执行权，
      // 页面读掉原始响应后 clone() 会因响应体已使用而抛错。
      // 非 2xx 是失败响应，即使带额度字段也不能记为新观测。
      if (!(response.status >= 200 && response.status < 300)) return;
      // 只看 JSON 响应：流式聊天等非 JSON 响应直接跳过，不克隆、不缓冲。
      const type = response.headers && response.headers.get("content-type") || "";
      if (!/json/i.test(type)) return;
      const length = Number(response.headers.get("content-length") || 0);
      if (length > MAX_CAPTURE_BYTES) return;
      const body = response.clone().body;
      if (!body || typeof body.getReader !== "function") return;
      // 观测顺序在读取副本之前领取，旧观测后读完也不能覆盖新观测。
      const order = await claimOrder();
      if (order === null) return;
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
      captureText(new TextDecoder().decode(bytes), seq, observedAt, order);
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
            const seq = ++captureSeq;
            const observedAt = Date.now();
            // responseType 为 "json" 等非文本类型时读 responseText 会抛
            // InvalidStateError，必须先看类型、只读对应分支。
            const responseType = this.responseType;
            const response = responseType === "json" ? this.response : null;
            const responseText = !responseType || responseType === "text" ? this.responseText : null;
            claimOrder().then(order => {
              if (order === null) return;
              if (responseType === "json") capture(response, seq, observedAt, order);
              else if (!responseType || responseType === "text") captureText(responseText, seq, observedAt, order);
            }).catch(() => {});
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

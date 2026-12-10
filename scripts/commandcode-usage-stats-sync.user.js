// ==UserScript==
// @name         Command Code Usage Stats Sync
// @namespace    https://zerexa.net/
// @version      1.0.0
// @description  Sync my Command Code token / credit usage to my blog
// @match        https://commandcode.ai/*
// @grant        GM_xmlhttpRequest
// @connect      www.io.hk.cn
// @connect      api.commandcode.ai
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  // Command Code 的用量接口需要账号 API key（Studio → API Keys 创建，
  // 或 CLI 登录后保存在 ~/.commandcode/auth.json 的 apiKey）。
  // key 只保存在本脚本里、只发给 api.commandcode.ai，不会发给博客；
  // 博客只收到下面归一化后的统计数字。
  const COMMANDCODE_API_KEY =
    "REPLACE_WITH_YOUR_COMMANDCODE_API_KEY";

  const WORKER_URL =
    "https://www.io.hk.cn/api/token-stats/commandcode/update";

  const SYNC_TOKEN =
    "REPLACE_WITH_YOUR_SYNC_TOKEN";

  const API_BASE = "https://api.commandcode.ai";
  const SYNC_INTERVAL = 30 * 60 * 1000;
  const LAST_SYNC_KEY = "zerexa-commandcode-last-sync";

  function numberOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  }

  function apiGet(path) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "GET",
        url: API_BASE + path,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${COMMANDCODE_API_KEY}`
        },
        onload(res) {
          if (res.status < 200 || res.status >= 300) {
            reject(new Error(path + " -> " + res.status));
            return;
          }
          try { resolve(JSON.parse(res.responseText)); }
          catch (error) { reject(error); }
        },
        timeout: 30000,
        onerror: reject,
        ontimeout: () => reject(new Error(path + " -> timeout")),
        onabort: () => reject(new Error(path + " -> aborted"))
      });
    });
  }

  function resetAtText(value) {
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
      return new Date(value).toISOString();
    }
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      // 接口可能给秒或毫秒级 epoch。
      return new Date(value < 1e12 ? value * 1000 : value).toISOString();
    }
    return null;
  }

  function windowFrom(id, label, bucket) {
    if (!bucket || typeof bucket !== "object") return null;
    const used = numberOrNull(bucket.used);
    const cap = numberOrNull(bucket.cap);
    if (used === null) return null;
    const window = { id, label, used, unit: "credits" };
    if (cap !== null && cap > 0) {
      window.cap = cap;
      window.usedPercent = used / cap * 100;
    }
    const resetAt = resetAtText(bucket.resetAt ?? bucket.resetsAt ?? bucket.reset_at);
    if (resetAt) window.resetAt = resetAt;
    return window;
  }

  function toPayload(summaryData, creditsData) {
    const payload = {};
    // /alpha/usage/summary 是账期累计，字段可能平铺或包在 summary 里。
    const summary = (summaryData && (summaryData.summary || summaryData)) || {};
    const totalTokens = numberOrNull(summary.totalTokens);
    const inputTokens = numberOrNull(summary.totalTokensIn);
    const outputTokens = numberOrNull(summary.totalTokensOut);
    const requests = numberOrNull(summary.totalCount);
    const creditsUsed = numberOrNull(summary.totalCredits);
    const costUsd = numberOrNull(summary.totalCost);
    if (totalTokens !== null) payload.totalTokens = totalTokens;
    else if (inputTokens !== null || outputTokens !== null) {
      payload.totalTokens = (inputTokens || 0) + (outputTokens || 0);
    }
    if (inputTokens !== null) payload.inputTokens = inputTokens;
    if (outputTokens !== null) payload.outputTokens = outputTokens;
    if (requests !== null) payload.requests = requests;
    if (creditsUsed !== null) payload.creditsUsed = creditsUsed;
    if (costUsd !== null) payload.costUsd = costUsd;

    const credits = (creditsData && (creditsData.credits || creditsData)) || {};
    const remaining = ["monthlyCredits", "purchasedCredits", "freeCredits"]
      .map(key => numberOrNull(credits[key]))
      .filter(value => value !== null);
    if (remaining.length) {
      payload.creditsRemaining = remaining.reduce((sum, value) => sum + value, 0);
    }

    const limits = (creditsData && creditsData.windowLimits) || {};
    const windows = [
      windowFrom("five-hour", "5 小时窗口", limits.fiveHour),
      windowFrom("weekly", "每周窗口", limits.weekly)
    ].filter(Boolean);
    if (windows.length) payload.windows = windows;

    return Object.keys(payload).length ? payload : null;
  }

  function upload(payload) {
    return new Promise(resolve => {
    GM_xmlhttpRequest({
      method: "POST",
      url: WORKER_URL,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SYNC_TOKEN}`
      },
      data: JSON.stringify(payload),
      timeout: 30000,
      onload(res) {
        try {
          if (res.status >= 200 && res.status < 300) {
            try { localStorage.setItem(LAST_SYNC_KEY, String(Date.now())); } catch { /* 存储异常不阻塞 */ }
            console.log("[Command Code Stats] Synced successfully");
          } else {
            console.error("[Command Code Stats] Upload failed:", res.status, res.responseText);
          }
        } finally { resolve(); }
      },
      onerror(error) {
        console.error("[Command Code Stats] Worker request failed:", error);
        resolve();
      },
      ontimeout() { resolve(); },
      onabort() { resolve(); }
    });
    });
  }

  function fetchExisting() {
    return new Promise(resolve => {
      GM_xmlhttpRequest({
        method: "GET",
        // 公开接口带 5 分钟缓存；加时间戳绕过，避免读到过期的空快照。
        url: WORKER_URL.replace(/\/update$/, "") + "?t=" + Date.now(),
        headers: { "Cache-Control": "no-cache" },
        onload(res) {
          // 区分“成功读到空记录”（首次同步）与读取失败。
          if (res.status !== 200) { resolve({ ok: false }); return; }
          try { resolve({ ok: true, data: JSON.parse(res.responseText) }); }
          catch { resolve({ ok: false }); }
        },
        timeout: 30000,
        onerror() { resolve({ ok: false }); },
        ontimeout() { resolve({ ok: false }); },
        onabort() { resolve({ ok: false }); }
      });
    });
  }

  async function sync() {
    try {
      if (!SYNC_TOKEN || SYNC_TOKEN.includes("REPLACE_WITH")) {
        console.warn("[Command Code Stats] SYNC_TOKEN is not configured in the userscript");
        return;
      }
      if (!COMMANDCODE_API_KEY || COMMANDCODE_API_KEY.includes("REPLACE_WITH")) {
        console.warn("[Command Code Stats] COMMANDCODE_API_KEY is not configured in the userscript");
        return;
      }
      const lastSync = Number(localStorage.getItem(LAST_SYNC_KEY) || 0);
      if (Date.now() - lastSync < SYNC_INTERVAL) return;
      // 组织账号的用量按组织隔离，先取 orgId 并带到用量/账单请求；
      // 个人账号或 whoami 失败时不带参数，行为与之前一致。
      let orgQuery = "";
      try {
        const whoami = await apiGet("/alpha/whoami?limits=1");
        // 缺少 user 时无法确认账号身份，不能当作个人账号处理。
        if (!whoami || !whoami.user) throw new Error("whoami 缺少 user 字段");
        const orgId = whoami && (whoami.orgId || whoami.organizationId ||
          (whoami.org && whoami.org.id) || (whoami.organization && whoami.organization.id) ||
          (whoami.user && whoami.user.orgId));
        if (typeof orgId === "string" && orgId) orgQuery = "?orgId=" + encodeURIComponent(orgId);
      } catch (error) {
        // 组织范围无法确认时跳过本轮，避免把无范围的数据当组织统计发布；
        // 个人账号只是延后一轮，下个间隔重试。
        console.error("[Command Code Stats] whoami failed; skipping sync:", error);
        return;
      }
      // 两个接口任一成功即可同步，另一个失败只记日志（alpha 接口可能变动）。
      const [summary, credits] = await Promise.allSettled([
        apiGet("/alpha/usage/summary" + orgQuery),
        apiGet("/alpha/billing/credits" + orgQuery)
      ]);
      if (summary.status === "rejected") console.error("[Command Code Stats] summary failed:", summary.reason);
      if (credits.status === "rejected") console.error("[Command Code Stats] credits failed:", credits.reason);
      // 2xx 但字段无法识别（alpha 接口改名）同样按部分失败处理，
      // 避免部分数据覆盖已存快照。
      const summaryPayload = summary.status === "fulfilled" ? toPayload(summary.value, null) : null;
      const creditsPayload = credits.status === "fulfilled" ? toPayload(null, credits.value) : null;
      const partial = !summaryPayload || !creditsPayload;
      const payload = (summaryPayload || creditsPayload)
        ? { ...summaryPayload, ...creditsPayload } : null;
      if (!payload) {
        console.error("[Command Code Stats] No usable usage data");
        return;
      }
      // 任一接口失败、或响应只剩部分字段时不发布部分数据：博客保留上次
      // 完整快照及其同步时间，过期提示不会被另一接口的成功掩盖。仅首次
      // 同步（尚无快照）时发布已取得的部分指标；读取旧快照失败则本轮
      // 跳过、下轮重试。
      // 完整性以已有快照为基准而非硬编码必需字段：/alpha/* 是未公开
      // 接口、字段契约未知，硬编码可能让某类账号的同步永久停摆；新负载
      // 若丢了快照里已有的指标或窗口，即视为部分数据。
      const existing = await fetchExisting();
      if (!existing.ok) {
        console.error("[Command Code Stats] Stored snapshot unreadable; skipping publish");
        return;
      }
      if (existing.data) {
        const scalars = ["totalTokens", "inputTokens", "outputTokens", "requests",
          "creditsUsed", "creditsRemaining", "costUsd"];
        const dropped = scalars.filter(key => key in existing.data && !(key in payload));
        const newWindowIds = new Set((payload.windows || []).map(window => window.id));
        const droppedWindows = (existing.data.windows || [])
          .filter(window => window && !newWindowIds.has(window.id));
        if (partial || dropped.length || droppedWindows.length) {
          console.error("[Command Code Stats] Partial fetch; keeping last complete snapshot",
            { dropped, droppedWindows: droppedWindows.map(window => window.id) });
          return;
        }
      }
      await upload(payload); // 等上传结束再释放 Web Lock
    } catch (error) {
      console.error("[Command Code Stats] Sync error:", error);
    }
  }

  // 多标签页同时打开时用 Web Locks 串行化，避免并发上传互相覆盖。
  function syncLocked() {
    if (navigator.locks && navigator.locks.request) {
      return navigator.locks.request("commandcode-stats-sync", { ifAvailable: true }, lock => lock ? sync() : undefined)
        .catch(error => console.error("Sync lock error:", error));
    }
    return sync();
  }
  // 下一轮按上次成功时间排期：固定周期会被上传耗时挤到跳过一轮，
  // 使同步变成每小时一次；本轮未成功则 5 分钟后重试。
  async function runAndSchedule() {
    let delay = 5 * 60 * 1000;
    try {
      const before = Number(localStorage.getItem(LAST_SYNC_KEY) || 0);
      await syncLocked();
      const lastSync = Number(localStorage.getItem(LAST_SYNC_KEY) || 0);
      if (lastSync > before) delay = Math.max(60 * 1000, lastSync + SYNC_INTERVAL - Date.now());
    } catch { /* 存储异常时按失败重试排期 */ }
    setTimeout(runAndSchedule, delay);
  }
  setTimeout(runAndSchedule, 5000);
})();

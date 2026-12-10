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
        onerror: reject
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
    GM_xmlhttpRequest({
      method: "POST",
      url: WORKER_URL,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SYNC_TOKEN}`
      },
      data: JSON.stringify(payload),
      onload(res) {
        if (res.status >= 200 && res.status < 300) {
          localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
          console.log("[Command Code Stats] Synced successfully");
        } else {
          console.error("[Command Code Stats] Upload failed:", res.status, res.responseText);
        }
      },
      onerror(error) {
        console.error("[Command Code Stats] Worker request failed:", error);
      }
    });
  }

  function fetchExisting() {
    return new Promise(resolve => {
      GM_xmlhttpRequest({
        method: "GET",
        url: WORKER_URL.replace(/\/update$/, ""),
        onload(res) {
          try { resolve(res.status === 200 ? JSON.parse(res.responseText) : null); }
          catch { resolve(null); }
        },
        onerror() { resolve(null); }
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
        const orgId = whoami && (whoami.orgId || whoami.organizationId ||
          (whoami.org && whoami.org.id) || (whoami.organization && whoami.organization.id) ||
          (whoami.user && whoami.user.orgId));
        if (typeof orgId === "string" && orgId) orgQuery = "?orgId=" + encodeURIComponent(orgId);
      } catch (error) {
        console.error("[Command Code Stats] whoami failed, continuing without org scope:", error);
      }
      // 两个接口任一成功即可同步，另一个失败只记日志（alpha 接口可能变动）。
      const [summary, credits] = await Promise.allSettled([
        apiGet("/alpha/usage/summary" + orgQuery),
        apiGet("/alpha/billing/credits" + orgQuery)
      ]);
      if (summary.status === "rejected") console.error("[Command Code Stats] summary failed:", summary.reason);
      if (credits.status === "rejected") console.error("[Command Code Stats] credits failed:", credits.reason);
      const payload = toPayload(
        summary.status === "fulfilled" ? summary.value : null,
        credits.status === "fulfilled" ? credits.value : null
      );
      if (!payload) {
        console.error("[Command Code Stats] No usable usage data");
        return;
      }
      // 任一接口失败时先与博客上已存的快照合并，避免部分数据覆盖掉
      // 失败接口上次同步的指标；取不到旧快照则本轮不发布，下轮重试。
      if (summary.status === "rejected" || credits.status === "rejected") {
        const existing = await fetchExisting();
        if (!existing || typeof existing !== "object") {
          console.error("[Command Code Stats] Partial fetch and no stored snapshot; skipping publish");
          return;
        }
        const { updatedAt, ...stored } = existing;
        upload({ ...stored, ...payload });
        return;
      }
      upload(payload);
    } catch (error) {
      console.error("[Command Code Stats] Sync error:", error);
    }
  }

  setTimeout(sync, 5000);
  setInterval(sync, SYNC_INTERVAL);
})();

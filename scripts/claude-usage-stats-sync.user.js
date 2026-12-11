// ==UserScript==
// @name         Claude Usage Stats Sync
// @namespace    https://zerexa.net/
// @version      1.0.0
// @description  Sync my Claude usage limits (5-hour / 7-day windows) to my blog
// @match        https://claude.ai/*
// @grant        GM_xmlhttpRequest
// @connect      www.io.hk.cn
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  // Claude 网页版只公开用量百分比与重置时间，不公开累计 Token 数；
  // 本脚本同步的就是 Settings → Usage 里的同一组窗口数据。
  // 可选：多组织账号时填组织 UUID 固定同步对象，留空则用当前活跃组织。
  const ORG_ID = "";

  const WORKER_URL =
    "https://www.io.hk.cn/api/token-stats/claude/update";

  const SYNC_TOKEN =
    "REPLACE_WITH_YOUR_SYNC_TOKEN";

  const SYNC_INTERVAL = 30 * 60 * 1000;
  const LAST_SYNC_KEY = "zerexa-claude-last-sync";

  const WINDOWS = [
    ["five_hour", "5 小时窗口"],
    ["seven_day", "7 天窗口"],
    ["seven_day_opus", "7 天窗口 · Opus"],
    ["seven_day_sonnet", "7 天窗口 · Sonnet"],
    ["seven_day_oauth_apps", "7 天窗口 · OAuth 应用"]
  ];

  function numberOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  }

  async function fetchJson(path) {
    const response = await fetch(path, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined
    });
    if (!response.ok) throw new Error(path + " -> " + response.status);
    return response.json();
  }

  async function resolveOrgId() {
    if (ORG_ID) return ORG_ID;
    const organizations = await fetchJson("/api/organizations");
    if (!Array.isArray(organizations) || !organizations.length) return null;
    const cookie = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
    const active = cookie && decodeURIComponent(cookie[1]);
    const chosen =
      organizations.find(org => org && org.uuid === active) ||
      organizations.find(org => org && Array.isArray(org.capabilities) && org.capabilities.includes("chat")) ||
      organizations[0];
    return chosen && typeof chosen.uuid === "string" ? chosen.uuid : null;
  }

  function toPayload(usage) {
    const windows = [];
    for (const [key, label] of WINDOWS) {
      const bucket = usage && usage[key];
      const usedPercent = bucket && numberOrNull(bucket.utilization);
      // 可选窗口缺失时 usedPercent 为 undefined，与 null 一并跳过，
      // 否则会生成没有 usedPercent 的窗口、被服务器整包拒绝。
      if (usedPercent == null) continue;
      const window = { id: key.replace(/_/g, "-"), label, usedPercent };
      if (typeof bucket.resets_at === "string" && Number.isFinite(Date.parse(bucket.resets_at))) {
        window.resetAt = new Date(bucket.resets_at).toISOString();
      }
      windows.push(window);
    }
    const extra = usage && usage.extra_usage;
    if (extra && extra.is_enabled) {
      const used = numberOrNull(extra.used_credits);
      const cap = numberOrNull(extra.monthly_limit);
      const usedPercent = numberOrNull(extra.utilization);
      if (used !== null || usedPercent !== null) {
        const window = { id: "extra-usage", label: "额外用量", unit: "credits" };
        if (used !== null) window.used = used;
        if (cap !== null && cap > 0) window.cap = cap;
        if (usedPercent !== null) window.usedPercent = usedPercent;
        windows.push(window);
      }
    }
    return windows.length ? { windows } : null;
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
            console.log("[Claude Stats] Synced successfully");
          } else {
            console.error("[Claude Stats] Upload failed:", res.status, res.responseText);
          }
        } finally { resolve(); }
      },
      onerror(error) {
        console.error("[Claude Stats] Worker request failed:", error);
        resolve();
      },
      ontimeout() { resolve(); },
      onabort() { resolve(); }
    });
    });
  }

  async function sync() {
    try {
      if (!SYNC_TOKEN || SYNC_TOKEN.includes("REPLACE_WITH")) {
        console.warn("[Claude Stats] SYNC_TOKEN is not configured in the userscript");
        return;
      }
      const lastSync = Number(localStorage.getItem(LAST_SYNC_KEY) || 0);
      if (Date.now() - lastSync < SYNC_INTERVAL) return;
      const orgId = await resolveOrgId();
      if (!orgId) {
        console.error("[Claude Stats] No organization found; are you signed in?");
        return;
      }
      const usage = await fetchJson(`/api/organizations/${encodeURIComponent(orgId)}/usage`);
      const payload = toPayload(usage);
      if (!payload) {
        console.error("[Claude Stats] Unexpected usage response:", usage);
        return;
      }
      await upload(payload); // 等上传结束再释放 Web Lock
    } catch (error) {
      console.error("[Claude Stats] Sync error:", error);
    }
  }

  // 多标签页同时打开时用 Web Locks 串行化，避免并发上传互相覆盖。
  function syncLocked() {
    if (navigator.locks && navigator.locks.request) {
      return navigator.locks.request("claude-stats-sync", { ifAvailable: true }, lock => lock ? sync() : undefined)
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

import script from './token-stats-client.js.txt'

export const TOKEN_STATS_CSS = `
.provider-token-stats{margin:2rem 0}
.provider-token-stats>.chatgpt-stats{margin:0 0 1.25rem}
.token-window{margin-top:1rem}
.token-window-head{display:flex;justify-content:space-between;gap:1rem;font-size:.85rem}
.token-window-head>span:first-child{min-width:0;overflow-wrap:anywhere}
.token-window-detail{color:var(--muted);overflow-wrap:anywhere;text-align:right}
.token-window-bar{height:.5rem;margin-top:.4rem;border-radius:999px;background:var(--bg-soft);overflow:hidden}
.token-window-fill{display:block;height:100%;border-radius:999px;background:var(--accent)}
.token-window-fill[data-level="warn"]{background:#d97706}
.token-window-fill[data-level="danger"]{background:var(--danger)}
.token-window-reset{display:block;margin-top:.35rem;color:var(--muted);font-size:.74rem}
`

const PROVIDERS = [
  ['antigravity', 'Antigravity（反重力）使用统计'],
  ['claude', 'Claude 使用统计'],
  ['commandcode', 'Command Code 使用统计'],
] as const

export function providerTokenStatsCards(): string {
  const cards = PROVIDERS.map(([id, title]) => `<section class="chatgpt-stats" id="token-stats-${id}" aria-labelledby="token-stats-${id}-title">
<div class="chatgpt-stats-head"><h2 id="token-stats-${id}-title">${title}</h2></div>
<p class="chatgpt-status" data-provider-status role="status" aria-live="polite">正在加载统计…</p>
<div data-provider-body></div>
</section>`).join('')
  return `<div class="provider-token-stats" id="provider-token-stats" aria-busy="true">
<p class="chatgpt-status" id="provider-token-stats-status" role="status" aria-live="polite">正在加载 Antigravity、Claude 与 Command Code 统计…</p>
<p><button class="chatgpt-retry" type="button" id="provider-token-stats-retry" hidden>重试</button></p>
${cards}
<noscript><p class="stats-empty">启用 JavaScript 后可查看用量统计。</p></noscript></div>
<script>${script}</script>`
}

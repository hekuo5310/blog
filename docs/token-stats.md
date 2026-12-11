# Token 统计配置指南（Antigravity / Claude / Command Code）

Token 统计页（顶栏「Token 统计」，地址 `/chatgpt-stats`，别名 `/token-stats`）在原有
ChatGPT 卡片之外，新增 Antigravity（反重力）、Claude、Command Code 三张卡片。
三者都和 ChatGPT 一样由浏览器油猴（Tampermonkey）脚本同步：脚本在各平台自己的
网页里读取用量，归一化后用博客同步密钥 POST 给 Worker；博客后端不访问这些平台，
不保存任何平台 Cookie、OAuth token、API key 或账号 ID。

前置条件与 ChatGPT 相同：博客已部署、`CHATGPT_STATS` KV 已绑定、Worker Secret
`SYNC_TOKEN` 已设置（见 [ChatGPT 使用统计配置指南](chatgpt-stats.md) 第 1–2 步）。
三个脚本共用同一个 `SYNC_TOKEN`，无需新增 Secret 或 KV。

## 安装脚本

先在浏览器安装并启用 Tampermonkey，再打开 Raw 链接按提示安装；安装后编辑脚本，
把 `REPLACE_WITH_YOUR_SYNC_TOKEN` 换成与 Worker Secret 相同的值。脚本默认同步到
本站 `https://www.io.hk.cn`；自部署用户需同时改 `WORKER_URL` 与 `@connect` 域名。

| 平台 | 脚本 | 运行页面 | 需要额外填写 |
| --- | --- | --- | --- |
| Antigravity（反重力） | [antigravity-usage-stats-sync.user.js](../scripts/antigravity-usage-stats-sync.user.js)（[Raw 安装](https://github.com/hekuo5310/blog/raw/refs/heads/main/scripts/antigravity-usage-stats-sync.user.js)） | `antigravity.google.com` / `antigravity.google` | 无 |
| Claude | [claude-usage-stats-sync.user.js](../scripts/claude-usage-stats-sync.user.js)（[Raw 安装](https://github.com/hekuo5310/blog/raw/refs/heads/main/scripts/claude-usage-stats-sync.user.js)） | `claude.ai` | 无（多组织账号可选填 `ORG_ID`） |
| Command Code | [commandcode-usage-stats-sync.user.js](../scripts/commandcode-usage-stats-sync.user.js)（[Raw 安装](https://github.com/hekuo5310/blog/raw/refs/heads/main/scripts/commandcode-usage-stats-sync.user.js)） | `commandcode.ai` | `COMMANDCODE_API_KEY` |

每个脚本每 30 分钟最多同步一次（用各站点 localStorage 记录上次成功时间）。
需要立即重试时，在对应站点 Console 执行
`localStorage.removeItem("zerexa-<平台>-last-sync")` 后刷新页面，
其中 `<平台>` 为 `antigravity` / `claude` / `commandcode`。

## 各平台的数据口径

### Antigravity（反重力）

Antigravity 没有公开的网页用量接口，额度只以剩余比例（`remainingFraction`）和
重置时间的形式出现在网页版自己的请求响应里。脚本在 Antigravity 网页版中旁路
观察页面自己发出的 fetch / XHR 响应，提取 Gemini 与 Claude/GPT 两组额度的
5 小时 / 每周窗口，换算为已用百分比后同步；它不读取 Google Cookie 或 OAuth
token，也不自己向 Google 发起额度查询。因此首次同步需要打开
<https://antigravity.google.com> 并查看用量（或等待页面刷新额度）；
只用桌面 App / IDE / CLI、不打开网页版时不会同步。展示的是额度已用百分比，
不是累计 Token 数。

### Claude

脚本在已登录的 `claude.ai` 页面内用浏览器登录态读取
`/api/organizations/{组织ID}/usage`，同步 5 小时、7 天（及 Opus / Sonnet /
OAuth 应用、额外用量，如适用）窗口的已用百分比与重置时间，与
Settings → Usage 显示的是同一组数据。Claude 网页版不公开累计 Token 数，
所以卡片展示的是窗口百分比而非 Token 总量。多组织账号默认同步当前活跃组织，
可在脚本顶部 `ORG_ID` 固定组织 UUID。Claude 的 Cookie 不会发给博客。

### Command Code

脚本在 `commandcode.ai` 页面运行时，用脚本内填写的 `COMMANDCODE_API_KEY`
（Studio → API Keys 创建，或 CLI 登录后 `~/.commandcode/auth.json` 中的
`apiKey`）调用 `api.commandcode.ai` 的用量接口，同步账期累计 Tokens
（总 / 输入 / 输出）、请求数、已用与剩余 Credits、费用，以及 5 小时 / 每周
窗口的已用与上限。API key 只保存在脚本里、只发给 `api.commandcode.ai`，
不会发给博客。这组 `/alpha/*` 接口是 Command Code 客户端使用的未公开接口，
字段可能变动；脚本对字段做了防御性解析；任一接口失败时不发布部分数据，博客保留上次完整快照（首次同步尚无快照时才发布已取得的部分指标）；组织账号会先读取 `orgId` 并带到用量/账单请求，个人账号不带该参数。

## 接口协议

- `POST /api/token-stats/{antigravity|claude|commandcode}/update`：
  `Authorization: Bearer <SYNC_TOKEN>`，`Content-Type: application/json`。
- `GET /api/token-stats/{provider}`：公开读取单个平台，首次没有记录时返回 `null`。
- `GET /api/token-stats`：公开读取全部平台（含 ChatGPT），
  形如 `{ "chatgpt": …, "antigravity": …, "claude": …, "commandcode": … }`。
- 公开 GET 使用 `Cache-Control: public, max-age=300`；KV 最终一致性与浏览器
  缓存可能让刚同步的数据稍后才显示。

POST 归一化字段（全部可选，但至少要有一个指标或窗口；未知字段拒绝）：

```json
{
  "totalTokens": 1234567,
  "inputTokens": 1000000,
  "outputTokens": 234567,
  "requests": 42,
  "creditsUsed": 3.5,
  "creditsRemaining": 66.5,
  "costUsd": 3.5,
  "windows": [
    { "id": "five-hour", "label": "5 小时窗口", "usedPercent": 25,
      "used": 1.25, "cap": 5, "unit": "credits",
      "resetAt": "2026-12-10T10:00:00.000Z" }
  ]
}
```

数值必须为非负有限 number；`windows` 最多 12 个，`id` 唯一，
每个窗口至少带 `usedPercent` 或 `used`。错误/缺失 Bearer 为 401，
未知平台为 404，字段无效为 400，超过 64 KiB 请求体为 413，
未配置同步密钥或存储故障为 503。数据保存在原有 `CHATGPT_STATS` KV 的
`provider:<平台>` 键下，`updatedAt` 由服务器生成。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 卡片显示「暂无 … 统计」 | 脚本是否已安装启用、`SYNC_TOKEN` 是否已替换占位符，并打开对应平台页面触发一次同步 |
| Antigravity 一直无数据 | 打开网页版并查看用量，让页面自己请求一次额度；只开桌面 App 不会同步 |
| Claude 同步了错误组织 | 在脚本顶部填写 `ORG_ID` 固定组织 |
| Command Code Console 报 401 | `COMMANDCODE_API_KEY` 是否为有效 key；博客同步密钥与它无关，不要混填 |
| POST 401 | 脚本里的 `SYNC_TOKEN` 与 Worker Secret 是否完全一致 |
| 页面显示旧值 | 等待 KV 同步与 5 分钟公开 API 缓存刷新；超过 24 小时未同步会显示提示 |

离线整站包包含统计页面外壳（`/chatgpt-stats` 与 `/token-stats`），
统计 API 始终通过网络读取，断网时页面显示离线提示。

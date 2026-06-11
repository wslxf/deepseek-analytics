# DeepSeek API 用量分析助手 - 技术重建文档

**当前版本:** 3.3.0  
**最后更新:** 2026.06  
**目标:** 即使 `content.js` / `styles.css` / `popup` 中部分实现丢失，也可以依据本文档快速重建主要功能。

**新会话交接重点:** 当前稳定口径是 `chrome.storage.local` 主存储、`localStorage` 页面同步缓存、趋势图只读原始 `records`、历史日期归档保护、ECharts option 自动同步只补今天。后续修改前请先核对第 11、17、20、24、28 节。

---

## 1. 项目定位

本项目是一个 Chrome / Edge Manifest V3 扩展，运行在 DeepSeek 平台用量页面：

```text
https://platform.deepseek.com/usage*
https://platform.deepseek.com/api-usage*
```

它在页面内注入一个浮动分析面板，读取 DeepSeek API 用量页中的月度总量、逐模型 Token、每日 tooltip、逐模型费用 tooltip，并把有效数据优先保存到扩展本体的 `chrome.storage.local`，同时保留页面 `localStorage` 作为同步缓存。面板提供总览、每日、模型、趋势、数据五个页签。

项目不依赖 React/Vue/构建工具。核心实现是：

```text
Manifest V3
+ content script
+ injected CSS
+ chrome.storage.local
+ localStorage 同步缓存
+ MutationObserver
+ DOM selector parsing
+ ECharts option bridge fallback
+ popup 与 content script 消息通信
```

这种架构的优势是部署简单、加载快、出问题时容易直接在浏览器扩展目录中修改文件。

---

## 2. 文件职责

```text
deepseek-analytics/
├── manifest.json
│   └── MV3 扩展声明、匹配页面、content script、web_accessible_resources、popup 入口
├── content.js
│   └── 核心逻辑：数据读取、tooltip 监听、数据库、指标计算、面板渲染、拖拽吸附
├── styles.css
│   └── 页面浮动面板样式、五个页签布局、响应式、暗色模式
├── echarts-bridge.js
│   └── 注入页面上下文，访问页面 ECharts 实例 option，作为 DOM 读取失败时的兜底
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
│       └── 点击扩展图标后的摘要弹窗，通过 chrome.tabs.sendMessage 读取 content script 数据
├── icons/
│   └── 扩展图标
├── README.md
│   └── 安装、使用、维护和恢复手册
└── TECH.md
    └── 当前技术重建文档
```

---

## 3. Manifest V3 配置

`manifest.json` 必须保留以下关键结构：

```json
{
  "manifest_version": 3,
  "name": "DeepSeek API 用量分析助手",
  "version": "3.3.0",
  "permissions": ["storage", "activeTab"],
  "host_permissions": [
    "https://platform.deepseek.com/usage*",
    "https://platform.deepseek.com/api-usage*"
  ],
  "content_scripts": [
    {
      "matches": [
        "https://platform.deepseek.com/usage*",
        "https://platform.deepseek.com/api-usage*"
      ],
      "js": ["content.js"],
      "css": ["styles.css"],
      "run_at": "document_idle"
    }
  ],
  "web_accessible_resources": [
    {
      "resources": ["echarts-bridge.js"],
      "matches": ["https://platform.deepseek.com/*"]
    }
  ],
  "action": {
    "default_title": "DeepSeek API 用量分析助手",
    "default_popup": "popup/popup.html"
  }
}
```

重建时最容易漏的是 `web_accessible_resources`。`content.js` 不能直接访问页面 JS 上下文中的 ECharts 实例，所以需要把 `echarts-bridge.js` 声明为可访问资源，再用 `<script src=chrome.runtime.getURL(...)>` 注入页面。

---

## 4. 总体数据流

```text
DeepSeek 用量页
  |
  |-- 页面文本 / DOM
  |     |-- extractModelSections()
  |     |-- extractModelsFromVisibleText()
  |     |-- extractCostSummary()
  |     |-- extractBalance()
  |
  |-- ECharts tooltip
  |     |-- startTooltipObserver()
  |     |-- extractTooltipData()
  |     |-- extractTooltipDataFromVisibleText()
  |
  |-- ECharts option fallback
  |     |-- echarts-bridge.js
  |     |-- getAllChartsData()
  |     |-- extractEChartsUsageSummary()
  |
  v
extractFastPageData() / extractPageData()
  |
  |-- renderFastOverview()
  |-- renderTabDaily()
  |-- renderTabModel()
  |-- renderTabTrend()
  |-- renderTabData()
  |
  |-- captureDailyData()
        |
        v
      dbSaveRecord()
        |
        |-- localStorage["ds-records-db"] 页面同步缓存
        |-- chrome.storage.local["ds-records-db"] 扩展主存储
```

运行节奏：

1. `init()` 等待 DOM ready。
2. 注入 ECharts bridge。
3. 创建浮动面板。
4. `detectDateRange()` 读取页面月份，用于过滤未来日期和生成每日列表。
5. `requestAnalysis()` 触发首次分析。
6. `setInterval(requestAnalysis, 2000)` 做轻量刷新。
7. `startTooltipObserver()` 监听 tooltip DOM 内容变化。
8. `setupHoverListener()` 识别用户真实悬停的图表类型和模型。
9. 初始化时先调用 `hydrateDbFromExtensionStorage()`，从 `chrome.storage.local` 回填 `localStorage` 缓存。
10. 有 tooltip 时通过 `dbSaveRecord()` 合并每日 Token 或费用；`dbSave()` 先写 `localStorage`，再异步镜像到 `chrome.storage.local`。
11. 3.3.0 起，历史日期已有 Token 或费用时，后续空值不会覆盖归档字段；ECharts option 自动同步只补今天数据。

---

## 5. 全局状态

`content.js` 中的 `state` 是运行时中枢。重建时至少需要以下字段：

```js
const state = {
  initialized: false,
  activeTab: 'overview',
  lastData: null,
  retryCount: 0,
  isAnalyzing: false,
  analysisId: 0,
  bridgeReady: false,

  totalDays: 0,
  dateRange: { start: null, end: null, month: null, year: null },
  panelDockSide: 'right',

  monthlyTotals: {
    totalTokens: 0,
    totalCost: 0,
    modelTokens: {},
    modelRequests: {},
    balanceCNY: 0,
    balanceUSD: 0
  },

  hoveredModel: null,
  hoveredChartType: null,
  lastUserHoverAt: 0,
  lastUserHoverDate: null,
  lastHoverData: null,
  lastCostHoverData: null,
  lastCapturedTooltipHash: null,
  lastChartSyncHash: null,
  trendChartMode: 'line',
  trendChartAnimatedModes: {},

  dailySelectedDate: null,
  dailyCalendarOpen: false
};
```

重要设计点：

- `lastHoverData` 只保存 Token tooltip，作为总览“当前展示日”的兜底来源；当前默认优先级是今天存档、最近存档日、最后一次有效悬停、页面当前日。
- `lastCostHoverData` 只保存费用 tooltip，用于费用入库，不覆盖总览展示。
- `lastCapturedTooltipHash` 防止同一个 tooltip 在轮询和 MutationObserver 下重复写入。
- `trendChartMode` 保存趋势图当前是折线还是柱状，`trendChartAnimatedModes` 防止自动刷新时重复播放入场动画。
- `panelDockSide` 记录面板吸附方向，resize 时继续贴同一侧。

---

## 6. 配置常量与选择器

### 6.1 CONFIG

```js
const CONFIG = {
  POLL_INTERVAL: 2000,
  MAX_RETRIES: 5,
  RETRY_DELAY: 800,
  HOVER_ANALYSIS_DELAY: 400,
  CACHE_WARN_THRESHOLD: 50,
  CACHE_GOOD_THRESHOLD: 80,
  HISTORY_DAYS: 30,
  EFFICIENCY_HIGH_THRESHOLD: 50000000
};
```

含义：

| 字段 | 用途 |
|------|------|
| `POLL_INTERVAL` | 自动重新分析页面的间隔 |
| `MAX_RETRIES` / `RETRY_DELAY` | 初次未读到数据时重试 |
| `HOVER_ANALYSIS_DELAY` | 用户悬停图表后等待 tooltip 渲染 |
| `CACHE_WARN_THRESHOLD` / `CACHE_GOOD_THRESHOLD` | 缓存命中率颜色和建议判断 |
| `HISTORY_DAYS` | 早期历史兼容字段 |
| `EFFICIENCY_HIGH_THRESHOLD` | 每元 Token 效率参考阈值 |

### 6.2 SELECTORS

```js
const SELECTORS = {
  tooltip: [
    'div[style*="z-index: 9999999"][style*="position: absolute"]',
    'div[style*="position: absolute"][style*="z-index"]'
  ],
  chart: [
    'div[_echarts_instance_]',
    'div[style*="position: relative"][style*="echarts"]'
  ],
  modelHeader: ['span.ds-text--monospace'],
  modelTokenRow: ['div.ds-grid-item div.ds-flex[style*="baseline"]'],
  costSummary: ['div[class*="_4561239"] div.ds-flex[style*="baseline"]'],
  balanceCard: ['div[class*="a0cde8c1"]'],
  mainContainer: ['main[class*="_6660b4d"]']
};
```

这些选择器是和 DeepSeek 页面耦合最强的地方。页面更新后优先检查：

1. 模型名是否仍然在 `span.ds-text--monospace`。
2. ECharts 容器是否仍然有 `_echarts_instance_`。
3. tooltip 是否仍是 `position:absolute` 且 z-index 很高。
4. 月消费区域是否仍含“消费金额”和 `¥`。

---

## 7. 数字、模型和日期规范

### 7.1 数字解析

核心函数是 `parseNumber(text)`，规则：

```js
function parseNumber(text) {
  if (!text) return 0;
  const raw = String(text).trim();
  const normalized = raw.replace(/,/g, '');
  const numberMatch = normalized.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i);
  if (!numberMatch) return 0;
  const num = Number.parseFloat(numberMatch[0]);
  if (Number.isNaN(num)) return 0;
  if (/K\b/i.test(raw)) return num * 1000;
  if (/M\b/i.test(raw)) return num * 1000000;
  if (/B\b/i.test(raw)) return num * 1000000000;
  return num;
}
```

这个函数修复过一个关键问题：`parseFloat('¥3.94')` 会得到 `NaN`，所以必须先提取数字片段。所有 Token、费用、请求次数都应通过它解析。

### 7.2 模型白名单

当前只保留：

```text
deepseek-v4-flash
deepseek-v4-pro
```

对应函数：

```js
function isValidDeepSeekUsageModel(modelName) {
  const name = normalizeText(modelName).toLowerCase();
  if (!/^deepseek-/i.test(name)) return false;
  if (/llm|1750b|placeholder|skeleton|&/.test(name)) return false;
  return /^deepseek-v4-(flash|pro)$/i.test(name);
}
```

为什么这样做：

- 页面 tooltip 或残留文本中曾出现 `DeepSeek-LLM-1750B`、`deepseek-v4`、`chat & deepseek-reasoner` 等无效或聚合模型。
- 如果不过滤，模型页会出现 7 个模型、未来日期和 0 元假记录。
- 当前真实业务只需要 `v4-flash` 和 `v4-pro`。

### 7.3 模型别名

```js
deepseek-v4-flash -> v4-flash
deepseek-v4-pro   -> v4-pro
```

别名只用于 UI 展示，入库必须保存 canonical model name。

---

## 8. 页面月度数据采集

### 8.1 DOM 优先路径

`extractFastPageData()` 是最快路径。它从三个来源合并月度数据：

```text
extractModelSections()
+ extractModelsFromVisibleText()
+ extractCostSummary() / extractCostFromVisibleText()
+ extractBalance()
+ extractTooltipData()
```

输出结构：

```js
{
  monthly: {
    totalTokens: 1483760000,
    totalCost: 39.80,
    modelTokens: {
      "deepseek-v4-flash": 1478000000,
      "deepseek-v4-pro": 5620000
    },
    modelRequests: {
      "deepseek-v4-flash": 5288,
      "deepseek-v4-pro": 23
    },
    balanceCNY: 0,
    balanceUSD: 0,
    chartDaily: null
  },
  totalTokens: 1483760000,
  totalCost: 39.80,
  modelTokens: {},
  modelRequests: {},
  hasDailyData: true | false,
  source: "fast-dom"
}
```

### 8.2 模型分段读取

目标页面模型分段大致形态：

```html
<span class="ds-text--monospace">deepseek-v4-flash</span>
...
<div>API 请求次数</div><span>5288</span>
<div>Tokens</div><span>1,483.76M</span>
```

重建算法：

1. 找到所有 `span.ds-text--monospace`。
2. 过滤模型名，只保留有效模型。
3. 找到该模型所在区块。
4. 在附近文本中匹配 `Tokens` 和 `API 请求次数`。
5. 使用 `parseNumber()` 解析数值。

页面 DOM 改动时的兜底：

- 直接从 `document.body.innerText` 中按模型名切块。
- 对每个模型块用正则匹配 `Tokens`、`requests`、`请求次数`。

---

## 9. Tooltip 数据采集

### 9.1 监听方式

DeepSeek 图表 tooltip 在 DOM 中常驻但内容会变化，因此用 `MutationObserver` 监听 tooltip 节点：

```js
function startTooltipObserver() {
  const tooltipEl = document.querySelector(
    'div[style*="z-index: 9999999"][style*="position: absolute"]'
  );
  if (!tooltipEl) {
    setTimeout(startTooltipObserver, 1000);
    return;
  }
  tooltipObserver = new MutationObserver(() => {
    if (tooltipEl.innerHTML !== lastTooltipContent) {
      lastTooltipContent = tooltipEl.innerHTML;
      setTimeout(requestAnalysis, 100);
    }
  });
  tooltipObserver.observe(tooltipEl, { childList: true, subtree: true, characterData: true });
}
```

### 9.2 Token tooltip

典型 DOM：

```html
<div style="z-index:9999999;position:absolute">
  <div style="display:flex;gap:18px">
    <div>
      <div>2026-06-10</div>
      <div>输入（命中缓存）</div>
      <div>输入（未命中缓存）</div>
      <div>输出</div>
    </div>
    <div>
      <div>140.31M tokens</div>
      <div>139.47M tokens</div>
      <div>524.8K tokens</div>
      <div>316.1K tokens</div>
    </div>
  </div>
</div>
```

解析结果：

```js
{
  date: "2026-06-10",
  totalTokens: 140310000,
  cachedInput: 139470000,
  uncachedInput: 524800,
  outputTokens: 316100,
  totalCost: 0,
  costCurrency: "CNY",
  modelCosts: {}
}
```

### 9.3 费用 tooltip

典型文本：

```text
2026-06-10
deepseek-chat & deepseek-reasoner ¥0.00
deepseek-v4-flash ¥3.94
deepseek-v4-pro ¥0.00
```

当前只写入有效模型：

```js
modelCosts: {
  "deepseek-v4-flash": 3.94,
  "deepseek-v4-pro": 0
}
```

费用的入库单位是 USD 字段 `costUsd`，但页面读到的是 CNY 时按 `costUsd = costCNY / 7.2` 写入。展示时统一再乘以 7.2，显示人民币。

### 9.4 隐藏 tooltip 过滤

必须过滤隐藏 tooltip：

```js
const style = window.getComputedStyle(tip);
if (
  style.display === 'none' ||
  style.visibility === 'hidden' ||
  Number.parseFloat(style.opacity || '1') === 0
) {
  continue;
}
```

原因：ECharts 可能保留旧 tooltip DOM，如果不判断可见性，旧日期或旧模型会污染当前记录。

---

## 10. ECharts Bridge 兜底

`echarts-bridge.js` 注入页面上下文，解决 content script 无法直接访问页面 JS 变量的问题。

### 10.1 注入方式

```js
const script = document.createElement('script');
script.id = 'ds-echarts-bridge';
script.src = chrome.runtime.getURL('echarts-bridge.js');
(document.head || document.documentElement).appendChild(script);
```

### 10.2 通信方式

content script 发：

```js
window.postMessage({
  source: 'DS_EXTENSION_BRIDGE',
  action: 'GET_ALL_CHART_DATA',
  requestId: id
}, '*');
```

bridge 回：

```js
window.postMessage({
  source: 'DS_EXTENSION_BRIDGE',
  action: 'GET_ALL_CHART_DATA_RESULT',
  requestId: id,
  data: response
}, '*');
```

### 10.3 兜底解析目的

当页面 DOM selector 失效但 ECharts option 仍可访问时，可以从 option 中读取：

- x 轴日期。
- series 名称。
- series 数据。
- 图表上下文文本，用来判断 Token 图或费用图。

主要函数：

```text
extractEChartsUsageSummary()
addEChartsOptionToSummary()
buildCurrentDailyFromChartSummary()
syncEChartsRecords()
```

当前版本不再主动 dispatch tooltip 日期切换，但保留读取 option 的能力。

3.3.0 起，`syncEChartsRecords()` 只允许把 option 中的今天数据补写到数据库，不再把历史日期重新写入。这样可以避免刷新插件后用不完整的 ECharts 临时数据覆盖已经归档完整的历史记录。

---

## 11. 本地数据库

### 11.1 存储 key

```text
ds-records-db
```

3.2.7 起，主存储位置是扩展本体：

```text
chrome.storage.local["ds-records-db"]
```

页面内仍保留同名 `localStorage["ds-records-db"]` 作为同步缓存，便于当前 content script 保持同步读取和渲染。写入记录时 `dbSave()` 会先更新 `localStorage`，再异步镜像到 `chrome.storage.local`；扩展启动时 `hydrateDbFromExtensionStorage()` 会先从 `chrome.storage.local` 回填缓存，再开始清洗和分析。

### 11.2 数据结构

```json
{
  "version": 2,
  "records": [
    {
      "date": "2026-06-10",
      "model": "deepseek-v4-flash",
      "cachedInputTokens": 139470000,
      "uncachedInputTokens": 524800,
      "outputTokens": 316100,
      "costUsd": 0.5472222222,
      "requestCount": 0,
      "capturedAt": 1781100000000,
      "tokenCaptured": true,
      "costCaptured": true,
      "source": "cost-tooltip"
    }
  ],
  "settings": {
    "models": {
      "deepseek-v4-flash": { "alias": "V4 Flash", "color": "#4facfe" },
      "deepseek-v4-pro": { "alias": "V4 Pro", "color": "#667eea" }
    },
    "prices": {}
  }
}
```

### 11.3 入库原则

`dbSaveRecord(date, model, data)` 的行为：

1. 规范化模型名。
2. 拒绝无效模型。
3. 拒绝未来日期。
4. 同日同模型存在则字段级合并。
5. 不存在则创建默认空记录。
6. 自动注册模型显示别名。
7. 更新 `capturedAt`。
8. 3.3.0 起，历史日期（小于今天）的记录视为归档数据；已有 Token 或费用不会被后续空值覆盖。
9. ECharts option 自动同步只补今天数据，不再每次启动重抓并覆盖历史归档日。

关键原因：Token tooltip 和费用 tooltip 往往不是同一时间捕获。字段级合并允许先写 Token，后补费用；也允许先有费用，后补 Token。

### 11.4 清洗规则

`sanitizeStoredRecords()` 在初始化和数据页渲染前调用，用于纠正历史脏数据：

- 删除无效模型。
- 删除未来日期。
- 删除 Token、费用、调用全为 0 的空记录。
- 删除旧逻辑制造的月末汇总假费用。
- 如果单条记录折算人民币费用大于页面本月总消费，也将费用清零，避免异常污染。
- 清理 `settings.models` 中的无效模型。

---

## 12. 指标计算

### 12.1 单条记录派生

```js
totalTokens = cachedInputTokens + uncachedInputTokens + outputTokens
inputTokens = cachedInputTokens + uncachedInputTokens
cacheRate = inputTokens > 0 ? cachedInputTokens / inputTokens * 100 : 0
totalCostCNY = costUsd * 7.2
```

### 12.2 日期汇总

`calcDaySummary(records)` 输出：

```js
{
  totalTokens,
  cachedInput,
  uncachedInput,
  outputTokens,
  inputTokens,
  totalCost,
  requestCount,
  cacheRate
}
```

`totalCost` 内部单位仍是 USD，展示人民币时调用：

```js
fmtCostCNY(summary.totalCost * 7.2)
```

### 12.3 周期汇总

`calcPeriodSummary(records)` 用于月度、趋势、全部记录：

- 总 Token。
- 总费用。
- 天数。
- 缓存命中率。
- 总请求数。

### 12.4 模型汇总

`calcModelSummary(records)` 按模型聚合：

- `totalTokens`
- `cachedInput`
- `uncachedInput`
- `outputTokens`
- `totalCost`
- `requestCount`
- `cacheRate`
- `costPerMTokens`
- `ioRatio`

### 12.5 数据质量

`getRecordQuality(record)` 只用于原始数据每行的“质量”列和分析摘要。状态：

| key | 展示 | 说明 |
|-----|------|------|
| `complete` | 完整 | Token 和费用都有 |
| `missing-cost` | 缺费用 | 有 Token，无费用 |
| `missing-token` | 缺Token | 有费用，无 Token |
| `empty` | 空记录 | Token、费用、调用全为空 |
| `invalid-model` | 无效模型 | 模型不在白名单 |
| `future-date` | 未来日期 | 日期大于今天 |

从 3.2.2 起，数据页顶部不再展示“完整度/缺费用/缺 Token”聚合小面板，因为普通用户不容易理解；但每行质量仍保留，便于排错。

---

## 13. 预算与预测

`getBudgetForecast(records, liveMonthlyCostCNY)` 不使用固定预算，而是根据本月当前用量推算：

```js
elapsedDays = min(今天日期, 当前月份最大有效日)
forecastCNY = monthCostCNY / elapsedDays * daysInMonth
remainingCNY = max(0, forecastCNY - monthCostCNY)
budgetPct = forecastCNY > 0 ? monthCostCNY / forecastCNY * 100 : 0
```

展示含义：

| 文案 | 公式 |
|------|------|
| 预计本月额度 | `forecastCNY` |
| 已使用 | `monthCostCNY` |
| 预计剩余 | `remainingCNY` |
| 已用百分比 | `budgetPct` |

这不是用户设定预算，而是“按照当前节奏预计本月需要多少”。

---

## 14. 分析摘要

`buildAnalysisSummary()` 生成自然语言摘要，目前包含：

1. 本月已消费与预计本月需要。
2. 主要成本模型及费用占比。
3. 最高消费日。
4. 最低缓存命中率日期。
5. 数据完整度摘要。

示例：

```text
本月已消费 ¥39.80，按当前节奏预计本月需要 ¥108.55。
主要成本来自 v4-flash，约占 98.0%。
最高消费日是 06-03，费用 ¥18.48。
最低缓存命中率出现在 06-01，为 92.0%。
当前数据完整度 100.0%，缺费用 0 条，缺 Token 0 条。
```

---

## 15. UI 面板结构

### 15.1 Header

当前 header 只保留：

```html
<div class="ds-panel-header">
  <span class="ds-panel-title">📊 API 用量分析</span>
  <button class="ds-panel-toggle" id="ds-panel-toggle">−</button>
</div>
```

3.2.3 已删除顶部日期切换：

```text
已删除:
ds-date-nav
ds-nav-prev
ds-nav-next
ds-date-label
selectDay()
navigateDay()
triggerDayHover()
updateDateLabel()
getCurrentDateLabel()
```

原因：当前数据捕获以真实鼠标悬停和本地记录为准，顶部日期切换没有稳定业务价值，还可能误触发旧 tooltip。

### 15.2 Tabs

面板有五个页签：

```text
overview | daily | model | trend | data
```

切换逻辑：

```js
function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.ds-tab').forEach(...);
  document.querySelectorAll('.ds-tab-content').forEach(...);
  renderActiveTab();
}
```

### 15.3 Footer

```html
<span>上次更新: <span id="last-update-time">--</span></span>
<span id="ds-version-badge">v3.3.0</span>
<button id="ds-refresh-btn">刷新</button>
```

---

## 16. 面板吸附

### 16.1 CSS 默认位置

```css
.ds-analytics-panel {
  position: fixed;
  top: 24px;
  right: 0;
  width: 380px;
  max-width: calc(100vw - 24px);
}
```

移动端：

```css
@media (max-width: 640px) {
  .ds-analytics-panel {
    top: 12px;
    right: 0;
    width: calc(100vw - 24px);
    max-width: calc(100vw - 24px);
  }
}
```

### 16.2 拖拽与吸附算法

```js
function makeDraggable(element) {
  const header = element.querySelector('.ds-panel-header');
  let isDragging = false;
  let startX, startY, origX, origY;

  snapPanelToEdge(element, state.panelDockSide);
  window.addEventListener('resize', function() {
    snapPanelToEdge(element, state.panelDockSide);
  });

  header.addEventListener('mousedown', function(e) {
    if (e.target.tagName === 'BUTTON') return;
    isDragging = true;
    const rect = element.getBoundingClientRect();
    startX = e.clientX;
    startY = e.clientY;
    origX = rect.left;
    origY = rect.top;
  });

  document.addEventListener('mousemove', function(e) {
    if (!isDragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    element.style.left = origX + dx + 'px';
    element.style.top = origY + dy + 'px';
    element.style.right = 'auto';
  });

  document.addEventListener('mouseup', function() {
    if (!isDragging) return;
    isDragging = false;
    const rect = element.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    state.panelDockSide = centerX < window.innerWidth / 2 ? 'left' : 'right';
    snapPanelToEdge(element, state.panelDockSide);
  });
}
```

`snapPanelToEdge()`：

```js
function snapPanelToEdge(element, side) {
  const rect = element.getBoundingClientRect();
  const marginY = window.innerWidth <= 640 ? 12 : 24;
  const maxTop = Math.max(marginY, window.innerHeight - rect.height - marginY);
  const nextTop = Math.min(Math.max(rect.top || marginY, marginY), maxTop);
  element.style.top = nextTop + 'px';
  if (side === 'left') {
    element.style.left = '0px';
    element.style.right = 'auto';
  } else {
    element.style.left = 'auto';
    element.style.right = '0px';
  }
}
```

这个逻辑解决了页面缩放后面板跑出屏幕的问题。

---

## 17. 总览页

### 17.1 顶部四卡

```text
本月 Token
本月消费
每元 Token量
使用模型数
```

数据来源：

```text
monthly.totalTokens
monthly.totalCost
tokensPerYuan = totalTokens / totalCost
Object.keys(modelTokens).length
```

### 17.2 当前展示日

`getOverviewFocusData(rawData)` 取数优先级：

1. 今天的存档记录，且 Token 或费用至少有一项大于 0。
2. 插件数据库中最近一个有 Token 或费用的存档日期。
3. `state.lastHoverData`，即用户最近有效 Token tooltip。
4. 页面当前 daily 数据 fallback。

例如今天是 2026-06-11，如果 06-11 当天 Token 和费用都是 0，则默认展示插件存档中最后一个有数据的日期，例如 2026-06-10。这个日期来自插件数据库，不重新扒取页面。

展示四项：

```text
日期
当日 Token
命中输入
缓存命中率
```

### 17.3 预算与预测

调用 `getBudgetForecast()`。

### 17.4 分析摘要

调用 `renderAnalysisSummary()`。

### 17.5 已删除模块

总览页不再展示“模型月度用量”，因为模型页已经承担模型分析职责，总览页保持高密度概览。

---

## 18. 每日页

### 18.1 日期选择器

每日页仍保留自己的日期选择器，不依赖 header 日期导航。

行为：

1. 默认选择当前有数据的最近日期。
2. 点击日期按钮展开面板内日历。
3. 点击日期后自动收起。
4. 未来日期不会出现在 `getReportDates()` 中。

### 18.2 顶部四卡

```text
消费
Token
模型
缓存命中率
```

Token 使用 `fmtTokensDense()`：

```js
if (n >= 1000000000) return (n / 1000000000).toFixed(...) + 'B';
```

这是为 10 亿级 Token 避免卡片溢出。

### 18.3 较前一日

同时展示费用和 Token 变化：

```text
费用  花费变高/变低/持平，较前一日增加/降低 ¥x.xx (+x.x%)
Token Token 变高/变低/持平，较前一日增加/降低 xxxM (+x.x%)
```

### 18.4 模型明细

每个模型展示：

```text
命中
未命中
输出
费用
缓存命中率
占比
```

这里“缓存命中率”是从早期“缓存”改名来的，避免和“缓存数量”混淆。

---

## 19. 模型页

模型页使用 `calcModelSummary(records)` 聚合所有记录。

每个模型展示：

```text
总费用
总Token
调用
缓存命中率
¥/M tok
效率分
```

`getModelDecision(m, allSum)` 给出模型级建议：

- 缓存命中率低于 80，提示复查 prompt 稳定性和上下文复用。
- 单模型成本占比过高，提示关注调用量和费用趋势。
- 有 Token 但无费用，提示补采费用 tooltip。

---

## 20. 趋势页

趋势页分为“当月走势”和“每日趋势”两部分：

```text
当月走势
  |-- 当月 Token 使用量图
  |-- 当月每日费用图
  |-- 折线图 / 柱状图无损切换

每日趋势
  |-- 最近 10 天日期
  |-- 各模型 Token + 缓存命中率摘要
  |-- 当日总费用
```

### 20.1 当月走势图

当月走势图由 `getMonthChartSeries()` 生成数据源。它不额外写入数据库，只读取当前本地记录并按自然日汇总：

```js
function getMonthChartSeries() {
  var dates = getReportDates().slice().reverse();
  var cumulativeCost = 0;
  return dates.map(function(date, index) {
    var records = dbGetRecords(date);
    var sum = calcDaySummary(records);
    var costCNY = sum.totalCost * 7.2;
    cumulativeCost += costCNY;
    return {
      date: date,
      label: date.slice(5),
      dayIndex: index + 1,
      tokens: sum.totalTokens,
      costCNY: costCNY,
      avgCostCNY: cumulativeCost / (index + 1),
    };
  });
}
```

费用图口径非常重要：

- 趋势页不直接读取官网图表临时状态，不单独解析官网费用图。
- `tokens` 和 `costCNY` 都只来自插件原始数据记录，即数据页“原始数据”使用的同一批 `records`。
- `tokens = 当天所有模型 cachedInputTokens + uncachedInputTokens + outputTokens 之和`。
- `costCNY = 当天所有模型 costUsd 之和 * 7.2`。
- 费用图展示字段是 `costCNY`，每一天的柱子/折线点都应与后台每日费用、趋势列表、原始数据逐日金额一一对应。
- `avgCostCNY` 可保留为派生摘要字段，但不用于“当月每日费用”图。
- 如果某天原始数据费用缺失，它在趋势图里就是 0；这表示插件尚未采集到该日费用，需要补采消费金额 tooltip，而不是另行估算。
- 不允许把官网月总费用按 Token 占比拆到每天或模型上，这会制造看似精确但实际错误的数据。

ECharts option 同步只写 Token：

```js
if (date < getTodayDate()) continue;

dbSaveRecord(date, model, {
  cachedInputTokens: rec.cachedInputTokens || 0,
  uncachedInputTokens: rec.uncachedInputTokens || 0,
  outputTokens: rec.outputTokens || 0,
  requestCount: rec.requestCount || 0,
  tokenCaptured: true,
  source: 'echarts-option',
});
```

两个图表复用同一个 SVG 渲染函数。3.2.5 起该函数增加 `shouldAnimate` 参数，用于区分首次入场动画和后续静态刷新：

```js
renderMiniTrendChart(title, subtitle, series, valueKey, formatter, color, shouldAnimate, emptyText, summaryValue)
```

参数说明：

```text
title      图表标题，例如“当月 Token 使用量”
subtitle   辅助说明
series     getMonthChartSeries() 返回的数组
valueKey   tokens 或 costCNY
formatter  fmtTokensDense / fmtCostCNY
color      CSS 变量 --chart-color 使用的主题色
shouldAnimate  是否播放一次性入场动画
emptyText      无图表点值时显示的空态文字
summaryValue   右上角汇总值；传入后不再显示最后一天点值
```

3.2.9 起，两张图的折线/柱状仍然画每日数据点，但右上角显示月度汇总：

```text
当月 Token 使用量右上角 = deepseek-v4-pro + deepseek-v4-flash 的后台本月总 Token
当月每日费用右上角 = 后台本月总消费金额
```

图表模式保存在运行时状态中：

```js
state.trendChartMode = 'line'; // line | bar
state.trendChartAnimatedModes = {}; // 已经播放过入场动画的模式
```

趋势页渲染时只让当前模式首次播放动画。由于面板会定时刷新，这个状态可以避免每 2 秒重新触发图表动画：

```js
var chartMode = state.trendChartMode === 'bar' ? 'bar' : 'line';
var shouldAnimateCharts = !state.trendChartAnimatedModes[chartMode];
state.trendChartAnimatedModes[chartMode] = true;
```

趋势页顶部按钮切换模式。第一次切到某个模式时播放入场动画，之后同一模式刷新保持静态：

```js
var toggle = document.getElementById('ds-trend-chart-toggle');
toggle.addEventListener('click', function() {
  state.trendChartMode = state.trendChartMode === 'bar' ? 'line' : 'bar';
  renderTabTrend();
});
```

SVG 不依赖第三方库。折线图使用 `<path>`，柱状图使用 `<rect>`，这样扩展仍然可以保持“无构建工具、无运行时依赖”的部署方式。

关键 CSS 分为动画态和静态态：

```css
.ds-chart-animate .ds-chart-line {
  stroke: var(--chart-color);
  stroke-dasharray: 520;
  stroke-dashoffset: 520;
  animation: ds-chart-draw 0.72s ease forwards;
}

.ds-chart-static .ds-chart-line {
  stroke-dasharray: none;
  stroke-dashoffset: 0;
  animation: none;
}

.ds-chart-animate .ds-chart-bar {
  fill: var(--chart-color);
  transform-origin: bottom;
  transform: scaleY(0.08);
  animation: ds-chart-rise 0.45s ease forwards;
  animation-delay: calc(var(--i) * 18ms);
}

.ds-chart-static .ds-chart-bar {
  opacity: 0.85;
  transform: scaleY(1);
  animation: none;
}
```

折线动画通过 `stroke-dashoffset` 从整段隐藏到完整显示；柱状图动画通过 `scaleY()` 从底部升起。动画播放完成后，同一模式在后续定时刷新中使用 `ds-chart-static` 固定展示。

3.2.6 起图表区域保持上下排列，但使用较低图高，避免并排导致可读性下降：

```css
.ds-trend-charts {
  display: grid;
  grid-template-columns: 1fr;
  gap: 7px;
}

.ds-mini-chart {
  height: 76px;
}
```

### 20.2 每日趋势列表

每日趋势列表使用 `getReportDates(10)` 生成最近 10 天。

显示规则：

- 截至当天，不显示未来日期。
- 历史日期没有记录时显示 0，但不写入数据库。
- 每日趋势行展示日期、模型摘要和总费用。

`getTrendAnalysis()` 计算：

```text
近 7 日均费
近 7 日均 Token
最高消费日
最低缓存命中率
较前一日费用变化
```

---

## 21. 数据页

3.2.2 起顺序为：

```text
数据概览
原始数据
数据操作
```

### 21.1 数据概览

横排三项：

```text
记录数
覆盖天数
模型
```

不再展示聚合质量小面板：

```text
完整
缺费用
缺Token
完整度
```

原因：这些信息对普通查看者不直观，且占用纵向空间。

### 21.2 原始数据

表头：

```text
日期 | 模型 | Token | 费用 | 质量
```

最多显示最近 100 条。滚动条位于原始数据表内，并在刷新后保留滚动位置。

### 21.3 数据操作

底部按钮：

```text
导出 JSON
导出 CSV
导入 JSON
清空数据
```

导入 JSON 必须包含 `records` 数组。

---

## 22. Popup

Popup 文件：

```text
popup/popup.html
popup/popup.css
popup/popup.js
```

通信流程：

```text
popup.js
  |
  |-- chrome.tabs.query({ active: true, currentWindow: true })
  |-- 校验 URL 是否为 platform.deepseek.com/(usage|api-usage)
  |-- chrome.tabs.sendMessage(tab.id, { type: 'GET_ANALYSIS_DATA' })
  v
content.js chrome.runtime.onMessage
  |
  |-- calculateMetrics(state.lastData)
  |-- getHistory()
  v
popup 渲染总 Token、总费用、缓存命中率、模型条形表
```

Popup 有 5 秒超时，避免 content script 未加载时一直等待。

---

## 23. 样式系统

### 23.1 面板基础

```css
.ds-analytics-panel {
  position: fixed;
  top: 24px;
  right: 0;
  width: 380px;
  max-width: calc(100vw - 24px);
  z-index: 2147483647;
}
```

### 23.2 主要布局类

| 类名 | 用途 |
|------|------|
| `.ds-panel-header` | 顶部标题和折叠按钮 |
| `.ds-tab-bar` / `.ds-tab` | 五个页签 |
| `.ds-panel-body` | 可滚动内容区 |
| `.ds-metrics-grid` | 两列指标卡 |
| `.ds-daily-metrics` | 每日页四个等宽指标卡 |
| `.ds-overview-focus` | 总览“当前展示日”紧凑模块 |
| `.ds-section` | 通用内容块 |
| `.ds-raw-table` | 数据页原始数据表 |
| `.ds-data-summary-grid` | 数据页横排概览 |
| `.ds-data-buttons` | 数据操作按钮区 |

### 23.3 文本溢出策略

指标数字：

```css
.ds-metric-value {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
```

每日 Token 特例：

```css
.ds-daily-metrics .ds-metric-value {
  text-overflow: clip;
}
```

搭配 `fmtTokensDense()`，尽量不显示省略号。

---

## 24. 版本管理

版本号格式：

```text
主版本.次版本.修订号
```

进位规则：

```text
3.1.8 -> 3.1.9 -> 3.2.0 -> 3.2.1
```

即每一位按 0-9 递增，末位到 9 后向前进 1。不要写 `3.1.10`。

每次代码行为变更需要同步：

```text
manifest.json version
content.js VERSION
popup/popup.js VERSION
README.md 当前版本、重建指南和交接摘要
TECH.md 当前版本和更新日志
```

文档-only 改动可不更新扩展版本，除非用户明确要求版本可见变化。

---

## 25. 重建步骤

如果代码大量丢失，可按以下顺序重建：

1. 建立 `manifest.json`，声明 content script、CSS、popup、`echarts-bridge.js`。
2. 在 `content.js` 写 IIFE 包裹，定义 `VERSION`、`CONFIG`、`state`、`SELECTORS`。
3. 实现基础工具：`parseNumber`、`normalizeText`、模型白名单、HTML escape、格式化函数。
4. 实现 DOM 查询：`queryAll`、`queryOne`。
5. 实现月度读取：模型分段、页面文本 fallback、消费金额、余额。
6. 实现 tooltip 读取：可见性过滤、两列 DOM 解析、文本 fallback。
7. 实现 ECharts bridge 注入和 `GET_ALL_CHART_DATA` 兜底。
8. 实现插件数据库：`chrome.storage.local` 主存储、`localStorage` 同步缓存、load/save/get/saveRecord/sanitize。
9. 实现指标计算：日汇总、周期汇总、模型汇总、趋势、预算。
10. 实现面板 DOM：header、tab bar、body、footer。
11. 实现五个页签渲染。
12. 实现拖拽吸附。
13. 实现 MutationObserver 和 hover listener。
14. 实现 popup 消息通信。
15. 写 CSS：面板、页签、卡片、表格、暗色模式、响应式。
16. 跑语法检查和浏览器手动验证。

---

## 26. 验证清单

### 26.1 本地静态检查

```powershell
node --check .\content.js
node --check .\popup\popup.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8')); console.log('manifest ok')"
node .\tools\check_syntax.js .
```

项目检查脚本当前会误报：

```text
MISSING - has IIFE wrapper
```

但 `content.js` 实际以 `(function () { ... })();` 包裹，且 `node --check` 通过时可以忽略。

### 26.2 版本检查

```powershell
rg -n "3\.3\.0|3\.1\.10|3\.3\.1" content.js manifest.json popup/popup.js TECH.md README.md
```

应看到 `3.3.0`。不应出现错误版本 `3.1.10`。

### 26.3 日期导航删除检查

```powershell
rg -n "ds-date-nav|navigateDay|selectDay|triggerDayHover|updateDateLabel|getCurrentDateLabel|currentDayIndex" content.js styles.css
```

应无结果。

### 26.4 浏览器手动验证

1. 重新加载扩展。
2. 打开 `https://platform.deepseek.com/usage`。
3. 面板默认吸附右侧边缘。
4. 拖到左边松手，应吸附左侧。
5. 缩小浏览器窗口，面板仍可见。
6. Header 只显示标题和折叠按钮，没有日期切换。
7. 总览“当前展示日”优先展示今天存档数据；今天无数据时展示最近存档日。
8. 悬停消费金额图，数据页原始数据费用被补写。
9. 每日页 Token 和缓存命中率不越界。
10. 趋势页显示“当月 Token 使用量”和“当月每日费用”两张图。
11. 点击趋势页图表按钮，可在折线图和柱状图之间切换；每种模式首次进入有动画，后续自动刷新不重复播放。
12. 当月 Token 使用量和当月每日费用都来自数据页原始数据，不直接读取官网图表临时状态。
13. 刷新页面或重新打开面板后，原始数据可从 `chrome.storage.local` 恢复。
14. 当月走势两张图右上角分别显示本月两个模型总 Token 和本月总消费，而不是最后一天点值。
15. 今天没有数据时，总览“当前展示日”显示插件存档中的最近有数据日。
16. 重新刷新扩展后，历史完整记录不应从“完整”变成“缺 Token”或“缺费用”。
17. 数据页顺序为概览、原始数据、数据操作。

---

## 27. 常见故障与修复

### 27.1 面板一直“正在分析页面数据”

优先检查：

1. URL 是否匹配 manifest。
2. 页面是否登录。
3. `extractFastPageData()` 是否读到 `monthly.totalTokens`。
4. `span.ds-text--monospace` 是否仍存在。
5. tooltip selector 是否改变。

临时诊断：

```js
getReadDiagnostics()
```

会返回：

```js
{
  textLength,
  modelNames,
  chartCount,
  rows,
  excerpt
}
```

### 27.2 费用总是 0

检查点：

1. 是否悬停了“消费金额”图，而不是 Token 图。
2. `extractTooltipData()` 是否解析出 `modelCosts`。
3. `parseNumber('¥3.94')` 是否返回 `3.94`。
4. `captureDailyData()` 是否因为模型名无效而跳过。
5. `dbSaveRecord()` 是否同日同模型合并而不是覆盖为 0。

### 27.3 出现未来日期 06-30

检查：

1. `isFutureDate()` 是否正常。
2. `sanitizeStoredRecords()` 是否执行。
3. 是否重新引入了把月度汇总写成月末记录的旧逻辑。
4. `syncMonthlySummaryRecords()` 当前应保持空实现。

### 27.4 模型数异常

检查：

1. `isValidDeepSeekUsageModel()` 是否只允许 `deepseek-v4-flash` 和 `deepseek-v4-pro`。
2. 历史 localStorage 是否有旧脏数据。
3. 数据页导出 JSON 检查 `records[].model`。

### 27.5 面板被拖出屏幕

检查：

1. `.ds-analytics-panel` 是否 `position: fixed`。
2. 默认是否 `right: 0`。
3. `makeDraggable()` 是否调用 `snapPanelToEdge()`。
4. `resize` 事件是否重新吸附。

---

## 28. 更新日志

| 版本 | 日期 | 变更 |
|------|------|------|
| 3.3.0 | 2026.06 | 历史数据归档保护：历史日期记录已有 Token/费用时不再被后续空值覆盖；ECharts option 自动同步只补今天数据，不再重抓覆盖历史日；总览“当前展示日”优先显示今天存档数据，否则显示插件数据库中的最近存档日 |
| 3.2.9 | 2026.06 | 趋势页月汇总值修正：图表右上角新增独立汇总值，Token 图显示 `deepseek-v4-pro + deepseek-v4-flash` 本月总 Token，费用图显示后台本月总消费；折线/柱状仍保持每日数据点，不再因最后一天为 0 而显示空汇总 |
| 3.2.8 | 2026.06 | 趋势页费用图口径命名修正：第二张图由“当月日均费用”改为“当月每日费用”，图表字段从累计日均 `avgCostCNY` 改为每日真实费用 `costCNY`，确保每个柱子/折线点与后台每日费用、趋势列表和原始数据逐日金额一一对应 |
| 3.2.7 | 2026.06 | 趋势页数据源统一：当月 Token 使用量和当月日均费用都只从插件原始数据记录 `records` 汇总；移除趋势页官网费用图临时状态读取；数据库新增 `chrome.storage.local` 主存储和 `localStorage` 同步缓存，刷新页面后优先从插件本体存储恢复 |
| 3.2.6 | 2026.06 | 趋势页费用图数据口径修复：当月日均费用只基于官网消费金额图逐日费用或真实费用 tooltip 计算；缺失费用日不按 0 计入日均，也不按 Token 占比分摊月总费用；ECharts option 自动同步只写 Token，不再制造模型费用；费用图无真实来源时显示等待数据 |
| 3.2.5 | 2026.06 | 趋势页图表动效与密度优化：新增 `trendChartAnimatedModes`，折线/柱状每种模式只在首次进入时播放一次入场动画，定时刷新后固定静态展示；降低 SVG 高度和标题区占用，让趋势诊断更早露出 |
| 3.2.4 | 2026.06 | 趋势页新增两张当月 SVG 图表：当月 Token 使用量、当月日均费用；同一个按钮可在折线图和柱状图之间无损切换；折线使用 stroke-dash 动画，柱状图使用底部升起动画，继续保持无第三方图表依赖 |
| 3.2.3 | 2026.06 | 面板吸附与顶部精简：面板默认贴右侧边缘，拖拽后自动吸附到最近左/右边并在窗口缩放时保持可见；删除顶部日期切换 UI、事件绑定和主动触发指定日期 tooltip 的无用代码 |
| 3.2.2 | 2026.06 | 数据页排版调整：数据概览改为横排三项统计，移除聚合完整度/缺费用/缺 Token 小面板；原始数据移动到中间；数据操作移动到页面底部并补充按钮样式 |
| 3.2.1 | 2026.06 | 总览与每日排版细调：当前展示日模块使用紧凑外框和卡片间距；总览指标卡整体缩小内边距；每日四个指标改为等宽弹性列，Token 不再挤占其它卡片，字号回调并保持边界内显示 |
| 3.2.0 | 2026.06 | 每日指标布局修复：四个指标卡改为固定列宽加固定间距，消费/模型/缓存命中率使用固定宽度，Token 使用剩余空间，避免缓存命中率卡片超出插件边界 |
| 3.1.9 | 2026.06 | 总览密度微调：删除本月 Token 的“页面实时读取”提示和总览页“模型月度用量”模块；降低卡片、section、当前展示日区域高度；每日页 Token 指标改用更紧凑展示，10 亿以上使用 B 单位；较前一日模块同时展示费用变化和 Token 变化 |
| 3.1.8 | 2026.06 | 总览页结构调整：顶部固定为本月 Token、本月消费、每元 Token量、使用模型数；新增“当前展示日”模块，按悬停/今天/最近有数据日显示日期、当日 Token、命中输入和缓存命中率；预算预测改为按本月已用额度/已过天数推算预计本月额度、已使用和预计剩余；分析摘要下移；每日页新增较前一日花费升降提示并修复 Token 数值溢出 |
| 3.1.7 | 2026.06 | 分析摘要增强：总览页生成自然语言诊断，汇总本月消费、月底预测、主要成本模型、最高消费日、最低缓存命中率和数据完整度 |
| 3.1.6 | 2026.06 | 预算和预测：新增默认月预算、单日预警、月底消费预测和预算进度条，为后续预算编辑入口预留 `settings.analysis` |
| 3.1.5 | 2026.06 | 模型决策增强：模型页新增效率评分、费用/Token 占比判断和模型级建议，辅助判断主要成本来源与缓存风险 |
| 3.1.4 | 2026.06 | 趋势分析增强：趋势页新增近 7 日均费、近 7 日均 Token、最高消费日、最低缓存命中率和较前一日费用变化 |
| 3.1.3 | 2026.06 | 数据质量增强：新增记录完整度、缺费用、缺 Token、空记录、无效模型等派生质量判断；捕获记录写入 `tokenCaptured` / `costCaptured` / `source`；数据页展示质量概览和每条记录质量状态 |
| 3.1.2 | 2026.06 | 数据规整与面板排版修复：停用月末汇总假记录，删除未来日期和无效基础模型 `deepseek-v4`；有效模型限定为 `deepseek-v4-flash` / `deepseek-v4-pro`；每日页原生 select 改为面板内日期选择器；趋势页只显示截至当天的最近日期，缺失历史日期显示 0 而不入库；数据页原始表格保留滚动位置，避免自动刷新回顶；每日、模型、趋势、原始数据改为稳定网格排版 |
| 3.1.1 | 2026.06 | 修复费用 tooltip 金额被解析为 0 的根因：`parseNumber()` 现在提取首个数字片段后解析，支持 `¥` / `￥` / `$` / `tokens` 与 K/M/B 缩写；费用图两列 DOM 中的 `¥3.94` 可正确写入逐模型 `costUsd`；0 元费用不再新建空记录，初始化时会清理 token/费用/调用全为 0 的历史空记录 |
| 3.1.0 | 2026.06 | 修复 DeepSeek 用量页数据读取生态：总览“当前悬停日”保持最后一次有效 Token tooltip；Token 入库不再写 `costUsd: 0`；费用 tooltip 按逐模型金额补写同日同模型 `costUsd`；费用捕获不再强依赖 `hoveredChartType === 'cost'`；跳过隐藏旧 tooltip，避免残留数据污染 |
| 3.0.0 | 2025.06 | 原子记录重构（日期+模型）；5 标签页（总览/每日/模型/趋势/数据）；实时计算引擎；导入/导出 JSON/CSV；数据锁定 |
| 2.1.0 | 2025.06 | 双标签页重构（数据看板 + 成本效率）；模型效率明细表替代效率条；模型成本汇总分析；消费金额数据存储 |
| 2.0.0 | 2025.06 | 架构重构：tooltip MutationObserver 替代 SVG 高度解析；新增模型识别、数据存储、历史表格；修复日期同步 |
| 1.1.0 | 2025.06 | 新增 SVG 柱状图高度解析；日期导航；0% 缓存率修复 |
| 1.0.0 | 2025.06 | 初版：基础面板、tooltip 读取、月度摘要 |

# DeepSeek API 用量分析助手

当前版本：`3.3.0`

这是一个 Chrome / Edge Manifest V3 扩展，用于增强 DeepSeek API 用量页面。它会在 `https://platform.deepseek.com/usage` 页面右侧显示一个可拖拽、可吸附的分析面板，自动读取月度总量、每日 Token、逐模型费用、缓存命中率、趋势和原始记录。

本项目不依赖构建工具。主要由 `manifest.json`、`content.js`、`styles.css`、`echarts-bridge.js` 和 `popup/` 组成，适合直接加载为“已解压扩展”进行本地使用和快速修改。

---

## 项目预览

> 给 DeepSeek API 使用者看的轻量账本：打开官方用量页，右侧自动出现分析面板，把 Token、费用、缓存命中率和每日趋势整理得更直观。

![DeepSeek API 用量分析助手封面](docs/images/readme/cover.png)

### 它能帮你解决什么

- 看清本月用了多少 Token、花了多少钱、每块钱换来多少 Token。
- 按日期回看每日费用、Token、缓存命中率和模型明细。
- 对比 `v4-flash` / `v4-pro` 的费用、Token 和效率。
- 用趋势图复盘当月 Token 使用量和每日费用变化。
- 将原始数据保存在插件本地，并支持 JSON / CSV 导出。

![功能介绍](docs/images/readme/features.png)

### 和只看官方页面有什么区别

官方页面适合看基础图表；这个插件更适合复盘成本、追踪历史和做模型对比。

![痛点对比](docs/images/readme/compare.png)

### 数据如何采集

插件会读取页面总量，并在你悬停 Token 图、消费金额图时解析 tooltip，把同一天同模型的数据合并成原始记录。

![数据读取流程](docs/images/readme/data-flow.png)

### 五个页签

总览看整体，每日查细节，模型看成本，趋势看变化，数据页负责备份和追溯。

![五个页签说明](docs/images/readme/tabs.png)

### 安装提示

请在 [Releases](https://github.com/wslxf/deepseek-analytics/releases) 下载 `deepseek-analytics-v3.3.0.zip`，不要下载 GitHub 自动生成的 `Source code`。

![安装说明](docs/images/readme/install.png)

---

## 1. 核心能力

| 能力 | 当前实现 |
|------|----------|
| 页面注入 | Manifest V3 content script，在 DeepSeek 用量页 `document_idle` 注入 |
| 浮动面板 | 右侧默认吸附，拖拽后自动吸附最近的左/右边缘，窗口缩放后保持可见 |
| 月度总览 | 本月 Token、本月消费、每元 Token量、使用模型数 |
| 当前展示日 | 优先展示今天存档数据；今天无数据时展示插件数据库中最近有数据的存档日 |
| 每日分析 | 日期选择、消费、Token、模型数、缓存命中率、较前一日费用和 Token 变化 |
| 模型分析 | 总费用、总 Token、调用、缓存命中率、每百万 Token 成本、效率分 |
| 趋势分析 | 基于原始数据记录的当月 Token 使用量图、当月每日费用图、折线/柱状切换、最近 10 天趋势、近 7 日均值、最高消费日、最低缓存命中率 |
| 数据页 | 横排数据概览、原始数据表、导出 JSON/CSV、导入 JSON、清空数据 |
| 数据存储 | `chrome.storage.local["ds-records-db"]` 为主存储，`localStorage["ds-records-db"]` 为页面同步缓存，按日期 + 模型保存原子记录 |
| 数据清洗 | 删除未来日期、无效模型、空记录、旧版月末假汇总 |
| Popup | 点击扩展图标读取当前页面 content script 摘要 |

---

## 2. 安装方式

### 2.1 开发者模式加载

1. 打开浏览器扩展管理页。
   - Chrome：`chrome://extensions/`
   - Edge：`edge://extensions/`
2. 打开“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择 `deepseek-analytics` 文件夹。
5. 打开 `https://platform.deepseek.com/usage`。
6. 页面右侧应出现“API 用量分析”面板。

### 2.2 修改后刷新

每次改动文件后：

1. 到扩展管理页。
2. 点击本扩展卡片上的“重新加载”按钮。
3. 刷新 DeepSeek 用量页面。
4. 面板底部版本号应显示当前版本，例如 `v3.3.0`。

---

## 3. 使用说明

### 3.1 面板位置

- 默认吸附在页面右侧边缘。
- 拖拽标题栏可移动面板。
- 松开鼠标后，面板会自动吸附到最近的左侧或右侧。
- 缩小浏览器窗口时，面板会按上次吸附方向保持在可视区域。

### 3.2 数据捕获

月度数据通常会自动读取。每日明细需要用户悬停图表触发 tooltip：

1. 悬停 Token 图柱子，捕获日期、总 Token、命中输入、未命中输入、输出。
2. 悬停消费金额图柱子，捕获同一天各模型费用。
3. 插件会把 Token 和费用按“同一天 + 同模型”合并成一条记录。

费用补写逻辑很重要：如果某天先捕获 Token，费用会暂时是 `¥0`；之后再悬停同一天的消费金额柱子，费用会补写进去。

历史日期归档逻辑同样重要：小于今天的日期一旦已经有 Token 或费用，后续刷新不会用空 Token 或空费用覆盖已有字段。今天没有数据时，总览“当前展示日”会从插件存档中找最近有数据的一天展示。

### 3.3 五个页签

| 页签 | 用途 |
|------|------|
| 总览 | 看本月总量、费用、每元 Token、当前展示日、预算预测、分析摘要 |
| 每日 | 看某天的 Token、费用、缓存命中率、较前一日变化、模型明细 |
| 模型 | 看各模型成本、Token、缓存、性价比、效率建议 |
| 趋势 | 看当月 Token 使用量、当月每日费用和最近日期的费用/Token 趋势 |
| 数据 | 看本地记录、导入导出、清空数据 |

### 3.4 数据页

数据页当前顺序：

```text
数据概览
原始数据
数据操作
```

数据概览只保留三项：

```text
记录数
覆盖天数
模型
```

原始数据表仍保留每条记录的“质量”列，用来判断：

```text
完整
缺费用
缺Token
空记录
无效模型
未来日期
```

顶部聚合的“完整 / 缺费用 / 缺 Token / 完整度”面板已移除，因为它对日常查看不够直观。

---

## 4. 指标解释

| 指标 | 含义 |
|------|------|
| 本月 Token | 从页面模型分段读取的本月总 Token |
| 本月消费 | 从页面“消费金额”读取的人民币金额 |
| 每元 Token量 | `本月 Token / 本月消费`，越高表示单位成本越低 |
| 使用模型数 | 当前有效模型数量，只统计 `deepseek-v4-flash` 和 `deepseek-v4-pro` |
| 命中输入 | 输入 Token 中命中缓存的部分 |
| 缓存命中率 | `命中输入 / (命中输入 + 未命中输入)` |
| ¥/M tok | 每百万 Token 成本 |
| I/O | 输入 Token 与输出 Token 的比例 |
| 预计本月额度 | 当前月已用金额按已过天数推算到月底，不是用户设置预算 |

---

## 5. 数据存储和导入导出

### 5.1 存储 key

```text
ds-records-db
```

主存储位置：

```text
chrome.storage.local["ds-records-db"]
```

页面同步缓存：

```text
localStorage["ds-records-db"]
```

扩展启动时会优先从 `chrome.storage.local` 回填页面缓存。记录写入时会先更新页面缓存，再异步镜像到 `chrome.storage.local`，这样趋势页、每日页和数据页展开时都从插件已保存的原始记录读取。

### 5.2 JSON 格式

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

### 5.3 费用单位

页面显示人民币。数据库字段名为 `costUsd`，保留历史命名。当前实现约定：

```text
页面人民币费用 / 7.2 = costUsd
展示人民币费用 = costUsd * 7.2
```

如果未来要彻底改名，建议新增 `costCNY` 字段并保留 `costUsd` 兼容旧数据。

### 5.4 导出和恢复

数据页底部有：

```text
导出 JSON
导出 CSV
导入 JSON
清空数据
```

推荐定期导出 JSON。恢复数据时，导入 JSON 必须包含 `records` 数组。

---

## 6. 模型识别规则

当前有效模型白名单：

```text
deepseek-v4-flash
deepseek-v4-pro
```

插件会过滤以下类型：

```text
DeepSeek-LLM-1750B
deepseek-v4
chat & deepseek-reasoner
placeholder
skeleton
未来日期假记录
```

这样做是为了避免页面残留 tooltip、聚合模型或旧数据把模型数量污染成 7 个、8 个等异常值。

如果未来 DeepSeek 增加新模型，应同步修改：

1. `isValidDeepSeekUsageModel(modelName)`
2. `canonicalModelName(modelName)`
3. `getModelAlias(modelName)`
4. `DEFAULT_MODELS`
5. 文档中的白名单说明

---

## 7. 文件说明

### 7.1 manifest.json

负责声明：

- 扩展名称和版本。
- `content.js` 和 `styles.css` 注入目标页面。
- `popup/popup.html` 弹窗入口。
- `echarts-bridge.js` 作为 `web_accessible_resources`。

版本号必须和 `content.js`、`popup/popup.js`、`README.md`、`TECH.md` 同步。

### 7.2 content.js

核心文件，包含：

```text
CONFIG
SELECTORS
parseNumber / normalizeText
模型白名单
月度数据读取
tooltip 数据读取
ECharts option 兜底
插件存储数据库
指标计算
五个页签渲染
面板拖拽吸附
MutationObserver
popup 消息响应
```

### 7.3 styles.css

主要样式模块：

```text
浮动面板
Header
Tab bar
指标卡
当前展示日
每日日期选择
模型卡片
趋势行
趋势 SVG 图表
数据页原始表格
数据操作按钮
Footer
响应式
暗色模式
```

### 7.4 echarts-bridge.js

注入到页面上下文，用来读取页面 ECharts 实例：

```text
PING
GET_CHARTS
GET_ALL_CHART_DATA
GET_CHART_DATA
SHOW_TOOLTIP
HIDE_TOOLTIP
```

当前 content script 主要使用 `GET_ALL_CHART_DATA` 作为 DOM 解析失效时的兜底。

### 7.5 popup/

弹窗流程：

1. `popup.js` 查询当前活动标签页。
2. 检查 URL 是否是 DeepSeek 用量页。
3. 向 content script 发送 `{ type: "GET_ANALYSIS_DATA" }`。
4. 渲染总 Token、总费用、缓存命中率和模型条形表。
5. 如果 content script 未响应，5 秒后提示刷新页面。

---

## 8. 快速重建指南

如果只剩 README 和 TECH，需要从零重建，按这个顺序做：

1. 创建 `manifest.json`，配置 MV3、host permissions、content script、popup、bridge。
2. 创建 `content.js`，写 IIFE、`VERSION`、`CONFIG`、`state`、`SELECTORS`。
3. 实现 `parseNumber()`，必须支持 `¥3.94`、`1.2M`、`524.8K`。
4. 实现模型白名单，只允许 `deepseek-v4-flash` 和 `deepseek-v4-pro`。
5. 实现 `extractModelSections()`，从 DOM 读取月度模型 Token 和请求次数。
6. 实现 `extractCostSummary()`，读取页面消费金额。
7. 实现 `extractTooltipData()`，解析 tooltip 两列结构。
8. 实现 `startTooltipObserver()`，监听 tooltip 内容变化。
9. 实现 `setupHoverListener()`，识别悬停的是 Token 图还是费用图，并识别模型。
10. 实现插件数据库：`chrome.storage.local["ds-records-db"]` 为主存储，`localStorage["ds-records-db"]` 为页面同步缓存，并实现 `dbSaveRecord()` 字段级合并与历史归档保护。
11. 实现 `sanitizeStoredRecords()` 清理无效模型、未来日期和空记录。
12. 实现计算函数：日汇总、周期汇总、模型汇总、趋势、预算预测。
13. 实现趋势图数据源 `getMonthChartSeries()`：用 `getReportDates().slice().reverse()` 得到当月自然日顺序，逐日调用 `calcDaySummary(dbGetRecords(date))`。Token 和费用都只来自数据页“原始数据”同一批 `records`，不直接读官网临时图表状态。
14. 实现 `renderMiniTrendChart()`：用 SVG `<path>` 渲染折线图，用 `<rect>` 渲染柱状图；模式放在 `state.trendChartMode`，按钮点击后在 `line` / `bar` 间切换并重渲染；右上角汇总值用可选 `summaryValue` 独立传入。
15. 增加 `state.trendChartAnimatedModes`，让每种图表模式只在首次进入时播放一次动画，后续轮询刷新使用静态类名。
16. 创建浮动面板 DOM，包含五个页签和 footer。
17. 实现 `renderFastOverview()`、`renderTabDaily()`、`renderTabModel()`、`renderTabTrend()`、`renderTabData()`。
18. 实现 `makeDraggable()` 和 `snapPanelToEdge()`，保证面板吸附边缘。
19. 创建 `styles.css`，至少覆盖面板、页签、卡片、表格、趋势图、响应式。
20. 为趋势图补充动画和静态态：折线使用 `stroke-dasharray/stroke-dashoffset`，柱状图使用 `transform: scaleY()` 和 `animation-delay`；动画播放过后使用 `.ds-chart-static` 固定展示。
21. 趋势图排版使用 `.ds-trend-charts` 单列上下排列和 76px 高 SVG，兼顾可读性和趋势诊断露出。
22. 创建 popup 三文件，完成消息通信。
23. 创建 `echarts-bridge.js`，实现 `GET_ALL_CHART_DATA`。
24. 跑本地检查。
25. 浏览器加载扩展手动验证。

详细代码结构和伪代码见 [TECH.md](./TECH.md)。

---

## 9. 开发检查命令

在项目目录运行：

```powershell
node --check .\content.js
node --check .\popup\popup.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8')); console.log('manifest ok')"
node .\tools\check_syntax.js .
```

当前 `tools/check_syntax.js` 会误报：

```text
MISSING - has IIFE wrapper
```

只要 `node --check content.js` 通过，且文件顶部仍是：

```js
(function () {
  'use strict';
  ...
})();
```

这个误报可以忽略。

---

## 10. 版本规则

版本号格式：

```text
主版本.次版本.修订号
```

进位规则：

```text
3.1.8 -> 3.1.9 -> 3.2.0 -> 3.2.1
```

末位到 9 后向前进 1，不写 `3.1.10`。

每次功能或可见行为变化要同步：

```text
manifest.json
content.js
popup/popup.js
README.md
TECH.md
```

文档-only 改动可不升级扩展版本，除非需要让用户看到版本变化。

### 10.1 近期版本交接摘要

新开会话时，优先按这段确认当前代码状态，避免回到旧逻辑：

| 版本 | 交接重点 |
|------|----------|
| 3.3.0 | 历史日期进入归档保护：已有 Token 或费用不再被后续空值覆盖；ECharts option 自动同步只补今天；总览“当前展示日”优先读今天存档，否则读最近存档日 |
| 3.2.9 | 趋势图右上角改为独立月度汇总：Token 图显示 V4 Pro + V4 Flash 本月总 Token，费用图显示后台本月总消费 |
| 3.2.8 | 第二张趋势图口径固定为“当月每日费用”，每个点使用 `costCNY`，必须与原始数据逐日费用一致 |
| 3.2.7 | 插件数据库改为 `chrome.storage.local` 主存储 + `localStorage` 同步缓存；趋势图只从原始 `records` 汇总，不再读官网图表临时状态 |
| 3.2.6 | 费用不再按 Token 比例分摊，也不从 ECharts option 制造模型费用；缺费用时应补采消费金额 tooltip |
| 3.2.5 | 趋势图动画只在每种模式首次进入时播放一次，后续轮询刷新保持静态 |
| 3.2.4 | 趋势页新增当月 Token 使用量和当月费用图，使用内置 SVG 折线/柱状图，不依赖第三方图表库 |
| 3.2.3 | 面板默认贴右侧，拖拽后吸附左右边缘；顶部日期切换和主动触发指定日期 tooltip 的旧代码已删除 |

---

## 11. 常见问题

### 11.1 面板一直显示“正在分析页面数据”

检查：

1. 是否在 `https://platform.deepseek.com/usage`。
2. 是否登录 DeepSeek。
3. 页面是否已经加载出模型用量。
4. `span.ds-text--monospace` 是否仍存在。
5. ECharts 图表是否存在 `_echarts_instance_`。
6. tooltip selector 是否失效。

### 11.2 有 Token 但费用是 0

先悬停 Token 图，再悬停同一天的消费金额图。费用来自消费金额 tooltip，而不是 Token tooltip。

如果仍为 0，检查：

1. `parseNumber('¥3.94')` 是否返回 `3.94`。
2. `extractTooltipData()` 是否解析出 `modelCosts`。
3. `modelCosts` 的 key 是否通过模型白名单。
4. `dbSaveRecord()` 是否合并到了同一天同模型。

### 11.3 出现 06-30 未来日期

说明旧逻辑或旧数据污染了本地库。处理：

1. 打开数据页确认是否有未来日期。
2. 点击刷新触发 `sanitizeStoredRecords()`。
3. 如仍存在，导出 JSON 后手动删除未来日期再导入。
4. 确认 `syncMonthlySummaryRecords()` 没有重新写入月末假记录。

### 11.4 模型数量不对

当前有效模型只有 `v4-flash` 和 `v4-pro`。如果数据概览显示超过 2 个，通常是旧数据或页面残留模型被记录。处理：

1. 数据页导出 JSON。
2. 搜索 `records[].model`。
3. 删除不是 `deepseek-v4-flash` / `deepseek-v4-pro` 的记录。
4. 重新导入 JSON。

### 11.5 面板被页面缩小挤出屏幕

3.2.3 起应不会发生。检查：

1. `.ds-analytics-panel` 是否 `right: 0`。
2. 是否存在 `snapPanelToEdge()`。
3. `makeDraggable()` 是否注册了 `resize` 事件。
4. 浏览器是否加载了最新扩展版本。

### 11.6 趋势图没有显示或无法切换

检查：

1. `state.trendChartMode` 是否存在，默认值应为 `line`。
2. `getMonthChartSeries()` 是否返回当月日期数组。
3. `renderMiniTrendChart()` 是否同时支持 `tokens` 和 `costCNY`。
4. `#ds-trend-chart-toggle` 是否绑定点击事件并调用 `renderTabTrend()`。
5. `styles.css` 是否包含 `.ds-chart-line`、`.ds-chart-bar`、`ds-chart-draw`、`ds-chart-rise`。

---

## 12. 手动验收清单

重新加载扩展后逐项检查：

1. 面板底部显示 `v3.3.0`。
2. Header 只有“API 用量分析”和折叠按钮，没有顶部日期切换。
3. 面板默认贴右边。
4. 拖到左半边松手后贴左边。
5. 缩小浏览器窗口后面板仍可见。
6. 总览页四个卡片正常显示。
7. 今天无数据时，“当前展示日”显示插件存档中最近有数据的一天。
8. 悬停消费金额图后数据页费用不再全是 0。
9. 每日页 Token 和缓存命中率不越界。
10. 趋势页出现“当月 Token 使用量”和“当月每日费用”两张图。
11. 趋势页按钮可以在“切换柱状图”和“切换折线图”之间来回切换。
12. 切换后折线或柱状图首次进入有动画，定时刷新后不重复播放。
13. 当月 Token 使用量和当月每日费用都来自数据页原始数据；每日费用图每个点应与趋势列表、原始数据逐日金额一致。
14. 当月 Token 使用量右上角显示 V4 Pro + V4 Flash 本月总 Token；当月每日费用右上角显示后台本月总消费。
15. 重新加载扩展后，历史完整记录不会变成“缺 Token”或“缺费用”。
16. 数据页顺序为数据概览、原始数据、数据操作。
17. 导出 JSON 可以得到 `records` 数组。
18. Popup 能读取当前页面摘要。

---

## 13. 维护建议

- 页面结构变化时，优先改 `SELECTORS` 和 tooltip 解析。
- 新增模型时，先改模型白名单和别名，再改 UI 文档。
- 不要把月度汇总伪装成某一天记录。
- 不要按 Token 比例分摊费用。趋势页图表必须读取插件原始数据记录；没有采集到费用时，先补采消费金额 tooltip，而不是估算。
- 任何会影响用户看到的版本，都同步版本号。
- 保留 JSON 导出作为数据迁移和故障恢复入口。

---

## 14. 许可证

MIT

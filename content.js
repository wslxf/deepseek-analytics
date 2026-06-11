/**
 * DeepSeek API 用量分析助手 — 内容脚本
 * 为 DeepSeek 用量页面增强数据分析面板
 * Version: 3.3.0
 */
(function () {
  'use strict';

  const VERSION = '3.3.0'; // 版本标记：用于验证代码已更新

  // ============================================================
  // 配置
  // ============================================================
  const CONFIG = {
    /** 面板自动刷新间隔 (ms) */
    POLL_INTERVAL: 2000,
    /** 数据抽取重试次数 */
    MAX_RETRIES: 5,
    /** 重试等待间隔 (ms) */
    RETRY_DELAY: 800,
    /** 悬停后分析延迟 (ms) — 等待 tooltip 渲染 */
    HOVER_ANALYSIS_DELAY: 400,
    /** 缓存命中率预警阈值 */
    CACHE_WARN_THRESHOLD: 50,
    /** 缓存命中率优秀阈值 */
    CACHE_GOOD_THRESHOLD: 80,
    /** 历史数据保留天数 */
    HISTORY_DAYS: 30,
    /** 高效每元 Token 阈值 */
    EFFICIENCY_HIGH_THRESHOLD: 50000000,
    /** 面板宽度 (px) */
    PANEL_WIDTH: 380,
  };

  // ============================================================
  // 状态管理
  // ============================================================
  const state = {
    initialized: false,
    activeTab: 'overview',
    lastData: null,
    retryCount: 0,
    isAnalyzing: false,
    /** 每次分析时生成的递增 ID，用于防止竞态 */
    analysisId: 0,
    /** ECharts bridge 就绪标志 */
    bridgeReady: false,
    /** 图表总天数 */
    totalDays: 0,
    /** 图表日期范围 */
    dateRange: { start: null, end: null, month: null, year: null },
    /** 面板吸附方向 */
    panelDockSide: 'right',
    /** 月度汇总数据（从页面模型分段提取） */
    monthlyTotals: {
      totalTokens: 0,
      totalCost: 0,
      modelTokens: {},
      modelRequests: {},
      balanceCNY: 0,
      balanceUSD: 0,
    },
    /** 当前悬停模型名（如 deepseek-v4-pro） */
    hoveredModel: null,
    /** 当前悬停图表类型: 'token' | 'cost' | null */
    hoveredChartType: null,
    /** 最近一次由用户鼠标触发的图表悬停时间 */
    lastUserHoverAt: 0,
    /** 最近一次由用户悬停解析出的日期 */
    lastUserHoverDate: null,
    /** 最近一次有效 token 悬停数据，保留用于总览展示 */
    lastHoverData: null,
    /** 最近一次有效费用悬停数据，仅用于费用入库，不覆盖总览悬停卡片 */
    lastCostHoverData: null,
    /** 最近一次入库的 tooltip 签名，避免轮询重复写入 */
    lastCapturedTooltipHash: null,
    /** 上次从 ECharts 同步入库的数据签名，避免轮询重复写入 */
    lastChartSyncHash: null,
    /** 每日页当前选择日期 */
    dailySelectedDate: null,
    /** 每日页日期面板是否展开 */
    dailyCalendarOpen: false,
    /** 趋势页图表模式 */
    trendChartMode: 'line',
    /** 趋势页图表已播放入场动画的模式集合 */
    trendChartAnimatedModes: {},
  };

  // ============================================================
  // 选择器配置 — 适配 DeepSeek 平台 DOM 结构
  // 如页面结构变化，只改此处的选择器即可
  // ============================================================
  const SELECTORS = {
    /**
     * ECharts tooltip — 通过定位方式和 z-index 识别
     * 鼠标悬停图表时出现，内含"输入（命中缓存）"等文本
     */
    tooltip: [
      'div[style*="z-index: 9999999"][style*="position: absolute"]',
      'div[style*="position: absolute"][style*="z-index"]',
    ],
    /** 图表容器 — ECharts 渲染的 SVG/Canvas + 高 z-index tooltip */
    chart: [
      'div[_echarts_instance_]',
      'div[style*="position: relative"][style*="echarts"]',
    ],
    /** 模型名称 — 页面按模型分段，每段标题为模型名 */
    modelHeader: [
      'span.ds-text--monospace',
    ],
    /** 模型 Token 行 — 包含 "Tokens" 标签的行 */
    modelTokenRow: [
      'div.ds-grid-item div.ds-flex[style*="baseline"]',
    ],
    /** 消费金额区域 — 含 "消费金额" + ¥ 价格 */
    costSummary: [
      'div[class*="_4561239"] div.ds-flex[style*="baseline"]',
    ],
    /** 余额卡片 — 含 "充值余额" / "六月消费" */
    balanceCard: [
      'div[class*="a0cde8c1"]',
    ],
    /** 页面主体 — main 标签内 */
    mainContainer: [
      'main[class*="_6660b4d"]',
    ],
  };

  // ============================================================
  // DOM 查询辅助 — 合并所有备选选择器
  // ============================================================
  function queryAll(selectors, context = document) {
    for (const sel of selectors) {
      const nodes = context.querySelectorAll(sel);
      if (nodes.length > 0) return nodes;
    }
    return [];
  }

  function queryOne(selectors, context = document) {
    for (const sel of selectors) {
      const node = context.querySelector(sel);
      if (node) return node;
    }
    return null;
  }

  // ============================================================
  // 数据抽取
  // ============================================================

  /**
   * 从 tooltip 文本中解析数字
   */
  function parseNumber(text) {
    if (!text) return 0;
    // 提取第一个数字片段；货币符号、tokens 等单位文本不参与 parseFloat。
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

  function normalizeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isValidDeepSeekUsageModel(modelName) {
    const name = normalizeText(modelName).toLowerCase();
    if (!/^deepseek-/i.test(name)) return false;
    if (/llm|1750b|placeholder|skeleton|&/.test(name)) return false;
    return /^deepseek-v4-(flash|pro)$/i.test(name);
  }

  function canonicalModelName(modelName) {
    const name = normalizeText(modelName).toLowerCase();
    if (/^deepseek-v4-flash$/i.test(name)) return 'deepseek-v4-flash';
    if (/^deepseek-v4-pro$/i.test(name)) return 'deepseek-v4-pro';
    return name;
  }

  function getModelAlias(modelName) {
    const model = canonicalModelName(modelName);
    if (model === 'deepseek-v4-flash') return 'v4-flash';
    if (model === 'deepseek-v4-pro') return 'v4-pro';
    return normalizeText(modelName).replace(/^deepseek-/i, '');
  }

  function getRowValueText(row) {
    if (!row) return '';
    const valueNode =
      row.querySelector('span.ds-text--label2') ||
      row.querySelector('span:last-child') ||
      row.lastElementChild;
    return valueNode ? normalizeText(valueNode.textContent) : '';
  }

  function extractModelSectionsFromText(pageText) {
    const models = {};
    const names = Array.from(new Set((pageText.match(/deepseek-[\w-]+/gi) || [])));
    if (names.length === 0) return models;

    for (const modelName of names) {
      if (!isValidDeepSeekUsageModel(modelName)) continue;
      const start = pageText.indexOf(modelName);
      if (start < 0) continue;

      let end = pageText.length;
      for (const otherName of names) {
        if (otherName === modelName) continue;
        const pos = pageText.indexOf(otherName, start + modelName.length);
        if (pos > start && pos < end) end = pos;
      }

      const slice = pageText.slice(start, end);
      const tokenMatch = slice.match(/Tokens?\s+([\d,]+)/i);
      const requestMatch =
        slice.match(/API\s*(?:请求次数|requests?)\s+([\d,]+)/i) ||
        slice.match(/请求次数\s+([\d,]+)/i);

      if (!tokenMatch && !requestMatch) continue;

      models[modelName] = models[modelName] || {};
      if (tokenMatch) models[modelName].tokens = parseNumber(tokenMatch[1]);
      if (requestMatch) models[modelName].requests = parseNumber(requestMatch[1]);
    }

    return models;
  }

  function getPageVisibleText() {
    return normalizeText(
      (document.body && document.body.innerText) ||
      (document.documentElement && document.documentElement.textContent) ||
      ''
    );
  }

  function extractModelsFromVisibleText(pageText) {
    const models = {};
    if (!pageText) return models;

    const modelBlockRegex = /(deepseek-[\w-]+)([\s\S]*?)(?=deepseek-[\w-]+|$)/gi;
    let match;
    while ((match = modelBlockRegex.exec(pageText)) !== null) {
      const modelName = match[1];
      if (!isValidDeepSeekUsageModel(modelName)) continue;
      const block = match[2] || '';
      const requestMatch =
        block.match(/API\s*请求次数\s*([\d,.]+(?:\s*[KMB])?)/i) ||
        block.match(/requests?\s*([\d,.]+(?:\s*[KMB])?)/i);
      const tokenMatch =
        block.match(/Tokens?\s*([\d,.]+(?:\s*[KMB])?)/i) ||
        block.match(/([\d,.]+(?:\s*[KMB])?)\s*tokens?/i);

      if (!requestMatch && !tokenMatch) continue;
      models[modelName] = models[modelName] || {};
      if (requestMatch) models[modelName].requests = parseNumber(requestMatch[1]);
      if (tokenMatch) models[modelName].tokens = parseNumber(tokenMatch[1]);
    }

    return models;
  }

  function extractCostFromVisibleText(pageText) {
    const data = { totalCost: 0, totalCostUSD: 0, balanceCNY: 0, balanceUSD: 0 };
    if (!pageText) return data;

    const monthCostCny =
      pageText.match(/(?:本月消费|月消费|六月消费|消费金额)[^¥￥]{0,80}[¥￥]\s*([\d,.]+)/) ||
      pageText.match(/消费金额\s*[¥￥]\s*([\d,.]+)/);
    if (monthCostCny) data.totalCost = parseNumber(monthCostCny[1]);

    const monthCostUsd =
      pageText.match(/(?:本月消费|月消费|六月消费|消费金额)[^$]{0,80}\$\s*([\d,.]+)/) ||
      pageText.match(/消费金额\s*\$\s*([\d,.]+)/);
    if (monthCostUsd) data.totalCostUSD = parseNumber(monthCostUsd[1]);

    const balanceCny = pageText.match(/充值余额[^¥￥]{0,80}[¥￥]\s*([\d,.]+)/);
    if (balanceCny) data.balanceCNY = parseNumber(balanceCny[1]);

    const balanceUsd = pageText.match(/充值余额[^$]{0,80}\$\s*([\d,.]+)/);
    if (balanceUsd) data.balanceUSD = parseNumber(balanceUsd[1]);

    return data;
  }

  function extractTooltipDataFromVisibleText(pageText) {
    if (!pageText || !/(输入|输出|命中|tokens?)/i.test(pageText)) return null;

    const tokenTip = pageText.match(
      /(\d{4}[-/]\d{2}[-/]\d{2})\s*输入（命中缓存）\s*输入（未命中缓存）\s*输出\s*([\d,.]+)\s*tokens?\s*([\d,.]+)\s*tokens?\s*([\d,.]+)\s*tokens?\s*([\d,.]+)\s*tokens?/i
    );
    if (tokenTip) {
      return {
        date: tokenTip[1].replace(/\//g, '-'),
        totalTokens: parseNumber(tokenTip[2]),
        cachedInput: parseNumber(tokenTip[3]),
        uncachedInput: parseNumber(tokenTip[4]),
        outputTokens: parseNumber(tokenTip[5]),
        totalCost: 0,
        modelCosts: {},
      };
    }

    const costTip = pageText.match(/(\d{4}[-/]\d{2}[-/]\d{2})[^¥￥$]{0,80}([¥￥$])\s*([\d,.]+)/);
    if (costTip) {
      const modelCosts = {};
      const start = pageText.indexOf(costTip[0]);
      const slice = start >= 0 ? pageText.slice(start, start + 500) : pageText;
      const modelCostRegex = /(deepseek-[\w-]+)[\s\S]{0,30}?[¥￥]\s*([\d,.]+)/gi;
      let modelCostMatch;
      while ((modelCostMatch = modelCostRegex.exec(slice)) !== null) {
        if (isValidDeepSeekUsageModel(modelCostMatch[1])) {
          modelCosts[modelCostMatch[1]] = parseNumber(modelCostMatch[2]);
        }
      }
      return {
        date: costTip[1].replace(/\//g, '-'),
        totalTokens: 0,
        cachedInput: 0,
        uncachedInput: 0,
        outputTokens: 0,
        totalCost: parseNumber(costTip[3]),
        modelCosts: modelCosts,
      };
    }

    return null;
  }

  function hasTooltipTokenData(tooltipData) {
    return !!(
      tooltipData &&
      (
        (tooltipData.totalTokens || 0) > 0 ||
        (tooltipData.cachedInput || 0) + (tooltipData.uncachedInput || 0) + (tooltipData.outputTokens || 0) > 0
      )
    );
  }

  function hasTooltipCostData(tooltipData) {
    return !!(
      tooltipData &&
      (
        (tooltipData.totalCost || 0) > 0 ||
        (tooltipData.modelCosts && Object.keys(tooltipData.modelCosts).length > 0)
      )
    );
  }

  function extractFastPageData() {
    const pageText = getPageVisibleText();
    const domModels = extractModelSections();
    const textModels = extractModelsFromVisibleText(pageText);
    const modelMap = {};

    for (const [name, data] of Object.entries(domModels)) {
      modelMap[name] = Object.assign({}, data);
    }
    for (const [name, data] of Object.entries(textModels)) {
      modelMap[name] = Object.assign(modelMap[name] || {}, data);
    }

    const monthly = {
      totalTokens: 0,
      totalCost: 0,
      modelTokens: {},
      modelRequests: {},
      balanceCNY: 0,
      balanceUSD: 0,
      chartDaily: null,
    };

    for (const [name, data] of Object.entries(modelMap)) {
      if (data.tokens > 0) {
        monthly.modelTokens[name] = data.tokens;
        monthly.totalTokens += data.tokens;
      }
      if (data.requests > 0) {
        monthly.modelRequests[name] = data.requests;
      }
    }

    const domCost = extractCostSummary();
    const domBalance = extractBalance();
    const textCost = extractCostFromVisibleText(pageText);
    monthly.totalCost = domCost.totalCost || textCost.totalCost || 0;
    monthly.balanceCNY = domBalance.balanceCNY || textCost.balanceCNY || 0;
    monthly.balanceUSD = domBalance.balanceUSD || textCost.balanceUSD || 0;

    const rawTooltipData = extractTooltipData() || extractTooltipDataFromVisibleText(pageText);
    const recentUserHover = state.lastUserHoverAt && Date.now() - state.lastUserHoverAt < 8000;
    if (recentUserHover && rawTooltipData && rawTooltipData.date) {
      if (hasTooltipTokenData(rawTooltipData)) {
        state.lastHoverData = Object.assign({}, rawTooltipData);
        state.lastUserHoverDate = rawTooltipData.date;
      } else if (hasTooltipCostData(rawTooltipData)) {
        state.lastCostHoverData = Object.assign({}, rawTooltipData);
      }
    }
    const tooltipData = state.lastHoverData;
    const hasTokenData = tooltipData && (tooltipData.totalTokens > 0 || tooltipData.cachedInput + tooltipData.uncachedInput > 0);

    if (monthly.totalTokens <= 0 && !hasTokenData) return null;

    return {
      monthly: monthly,
      date: tooltipData ? tooltipData.date : null,
      totalTokens: monthly.totalTokens,
      dailyTokens: hasTokenData ? tooltipData.totalTokens : 0,
      cachedInput: hasTokenData ? tooltipData.cachedInput : 0,
      uncachedInput: hasTokenData ? tooltipData.uncachedInput : 0,
      outputTokens: hasTokenData ? tooltipData.outputTokens : 0,
      totalCost: monthly.totalCost,
      dailyCost: 0,
      modelTokens: monthly.modelTokens,
      modelRequests: monthly.modelRequests,
      balanceCNY: monthly.balanceCNY,
      balanceUSD: monthly.balanceUSD,
      hasDailyData: !!hasTokenData,
      source: 'fast-dom',
    };
  }

  // ============================================================
  // ECharts Bridge — 与页面 ECharts 通信
  // ============================================================

  /** 生成唯一请求 ID */
  let _reqId = 0;
  function nextReqId() {
    return 'ds_req_' + ++_reqId;
  }

  /** 等待 echarts bridge 就绪 */
  let _bridgeResolve = null;
  const bridgeReady = new Promise((resolve) => {
    _bridgeResolve = resolve;
  });

  /** 向 echarts bridge 发送消息并等待响应 */
  function bridgeSend(msg) {
    return new Promise((resolve) => {
      const requestId = nextReqId();
      const handler = (event) => {
        if (
          event.data &&
          event.data.source === 'DS_EXTENSION_BRIDGE' &&
          event.data.requestId === requestId
        ) {
          window.removeEventListener('message', handler);
          resolve(event.data.data);
        }
      };
      window.addEventListener('message', handler);

      window.postMessage(
        {
          source: 'DS_EXTENSION_BRIDGE',
          action: msg.action,
          requestId: requestId,
          chartIndex: msg.chartIndex,
          dayIndex: msg.dayIndex,
          seriesIndex: msg.seriesIndex,
        },
        '*'
      );

      // 超时保护
      setTimeout(() => {
        window.removeEventListener('message', handler);
        resolve(null);
      }, 3000);
    });
  }

  /** 注入 echarts-bridge.js 到页面上下文 */
  function injectEChartsBridge() {
    if (document.getElementById('ds-echarts-bridge')) return;

    // 监听 bridge 就绪信号
    const readyHandler = (event) => {
      if (
        event.data &&
        event.data.source === 'DS_EXTENSION_BRIDGE' &&
        event.data.action === 'BRIDGE_READY'
      ) {
        window.removeEventListener('message', readyHandler);
        state.bridgeReady = true;
        if (_bridgeResolve) {
          _bridgeResolve();
          _bridgeResolve = null;
        }
        console.log('[DeepSeek Analytics] ECharts bridge 已就绪');
      }
    };
    window.addEventListener('message', readyHandler);

    const script = document.createElement('script');
    script.id = 'ds-echarts-bridge';
    script.src = chrome.runtime.getURL('echarts-bridge.js');
    script.onload = () => {
      console.log('[DeepSeek Analytics] ECharts bridge 已注入');
    };
    (document.head || document.documentElement).appendChild(script);
  }

  /** 检测 ECharts bridge 是否可用 */
  async function checkBridge() {
    const result = await bridgeSend({ action: 'PING' });
    return result && result.pong;
  }

  /** 获取所有图表 option（DOM 结构变化时用于兜底解析） */
  async function getAllChartsData() {
    return await bridgeSend({ action: 'GET_ALL_CHART_DATA' });
  }

  /**
   * 解析日期范围并设置 state
   */
  function detectDateRange() {
    // 从月份选择器读取
    const selectEl = document.querySelector('.ds-native-select__select');
    if (selectEl) {
      const selectedVal = selectEl.value; // e.g. "2026-6"
      const parts = selectedVal.split('-');
      if (parts.length === 2) {
        const year = parseInt(parts[0]);
        const month = parseInt(parts[1]);
        const daysInMonth = new Date(year, month, 0).getDate();
        state.dateRange = {
          start: year + '-' + String(month).padStart(2, '0') + '-01',
          end:
            year +
            '-' +
            String(month).padStart(2, '0') +
            '-' +
            String(daysInMonth).padStart(2, '0'),
          month: month,
          year: year,
        };
        state.totalDays = daysInMonth;
        return true;
      }
    }
    return false;
  }

  // ============================================================
  // 页面结构抽取 — 适配 DeepSeek 实际 DOM
  // ============================================================

  /**
   * 从模型分段区域提取每个模型的 token 和请求数
   * 页面结构:
   *   <div class="ds-flex _6926780">        ← 模型名行
   *     <div class="_4561239 _4c32ec8">
   *       <span class="ds-text--monospace">deepseek-v4-pro</span>
   *     </div>
   *   </div>
   *   <div class="_06da35f _63773f9">        ← 数据区域（下一兄弟节点）
   *     <div class="ds-grid">...</div>
   *       <span class="ds-text--fsp">Tokens</span>
   *       <span class="ds-text--label2">2,810,323</span>
   */
  function extractModelSections() {
    const models = {};

    // 查找所有模型名称元素
    const nameNodes = document.querySelectorAll('span.ds-text--monospace');
    for (const nameNode of nameNodes) {
      const modelName = nameNode.textContent.trim();
      if (!isValidDeepSeekUsageModel(modelName)) continue;

      // 模型名在 .ds-flex._6926780 容器中，数据在下一个兄弟 ._06da35f 中
      const headerRow = nameNode.closest('div.ds-flex');
      if (!headerRow) continue;

      let section = headerRow.nextElementSibling;
      let guard = 0;
      while (section && guard < 3 && !section.querySelector('span.ds-text--fsp')) {
        section = section.nextElementSibling;
        guard++;
      }
      if (!section) continue;

      // 在 section 中查找 Tokens 和 API 请求次数
      const metricRows = section.querySelectorAll('div.ds-flex[style*="baseline"]');
      for (const row of metricRows) {
        const rowText = normalizeText(row.textContent);
        const valueText = getRowValueText(row);
        if (!valueText) continue;

        const val = parseNumber(valueText);
        if (!val) continue;

        models[modelName] = models[modelName] || {};
        if (rowText.includes('Tokens')) {
          models[modelName].tokens = val;
        } else if (
          rowText.includes('API 请求次数') ||
          rowText.includes('API 璇锋眰娆℃暟') ||
          rowText.includes('请求次数')
        ) {
          models[modelName].requests = val;
        }
      }
    }

    const pageText = normalizeText(
      (document.body && document.body.innerText) ||
      (document.documentElement && document.documentElement.textContent) ||
      ''
    );
    const fallbackModels = extractModelSectionsFromText(pageText);
    for (const [modelName, data] of Object.entries(fallbackModels)) {
      models[modelName] = models[modelName] || {};
      if (models[modelName].tokens == null && data.tokens != null) {
        models[modelName].tokens = data.tokens;
      }
      if (models[modelName].requests == null && data.requests != null) {
        models[modelName].requests = data.requests;
      }
    }

    return models;
  }

  /**
   * 从消费金额区域提取总费用
   * 页面结构: "消费金额" + "¥36.07" 在同一 flex row 中
   */
  function extractCostSummary() {
    let totalCost = 0;
    let totalCostUSD = 0;

    // 查找包含 "消费金额" 的 flex 行
    const costRows = document.querySelectorAll('div.ds-flex[style*="baseline"]');
    for (const row of costRows) {
      const text = normalizeText(row.textContent);
      if (/消费金额|本月消费|月消费|六月消费|总消费|费用/.test(text)) {
        // 匹配 ¥ 或 $ 价格
        const cnyMatch = text.match(/¥\s*([\d.]+)/);
        if (cnyMatch) totalCost = parseNumber(cnyMatch[1]);
        const usdMatch = text.match(/\$\s*([\d.]+)/);
        if (usdMatch) totalCostUSD = parseNumber(usdMatch[1]);
      }
    }

    if (totalCost <= 0) {
      const pageText = normalizeText(
        (document.body && document.body.innerText) ||
        (document.documentElement && document.documentElement.textContent) ||
        ''
      );
      const fallbackCostMatch = pageText.match(/(?:消费金额|本月消费|月消费|六月消费|总消费|费用)[^¥￥楼$]{0,40}([¥￥楼$]\s*[\d.,]+)/);
      if (fallbackCostMatch) {
        const raw = fallbackCostMatch[1];
        const valueMatch = raw.match(/[\d.,]+/);
        if (valueMatch) totalCost = parseNumber(valueMatch[0]);
        if (raw.includes('$')) totalCostUSD = totalCost;
      }
    }

    return { totalCost, totalCostUSD };
  }

  /**
   * 从余额卡片提取余额信息
   */
  function extractBalance() {
    let balanceCNY = 0;
    let balanceUSD = 0;
    let monthCostCNY = 0;

    const cards = document.querySelectorAll('div[class*="a0cde8c1"]');
    for (const card of cards) {
      const title = card.querySelector('div[class*="_477051d"]');
      if (!title) continue;
      const titleText = normalizeText(title ? title.textContent : card.textContent);

      const amounts = card.querySelectorAll('div[class*="_7ed1d04"]');
      for (const amt of amounts) {
        const text = normalizeText(amt.textContent);
        const cnyMatch = text.match(/[¥￥楼]\s*([\d.,]+)/);
        const usdMatch = text.match(/\$\s*([\d.]+)/);
        if (cnyMatch) {
          const val = parseNumber(cnyMatch[1]);
          if (/充值余额|余额/.test(titleText)) balanceCNY = val;
          else if (/消费金额|本月消费|月消费|六月消费|消费/.test(titleText)) monthCostCNY = val;
        }
        if (usdMatch) {
          const val = parseNumber(usdMatch[1]);
          if (/充值余额|余额/.test(titleText)) balanceUSD = val;
        }
      }
    }

    if (balanceCNY <= 0 && balanceUSD <= 0) {
      const pageText = normalizeText(
        (document.body && document.body.innerText) ||
        (document.documentElement && document.documentElement.textContent) ||
        ''
      );
      const balanceMatch = pageText.match(/(?:充值余额|余额)[^¥￥$]{0,40}([¥￥$]\s*[\d.,]+)/);
      if (balanceMatch) {
        const raw = balanceMatch[1];
        const valueMatch = raw.match(/[\d.,]+/);
        if (valueMatch) {
          const val = parseNumber(valueMatch[0]);
          if (raw.includes('$')) balanceUSD = val;
          else balanceCNY = val;
        }
      }
    }

    return { balanceCNY, balanceUSD, monthCostCNY };
  }

  /**
   * 从 tooltip 精确提取 token 分段数据（DOM 解析）
   * ECharts tooltip DOM 结构 (两列布局):
   *   ┌─ flex-container ─────────────────┐
   *   │ 左列 (labels)    右列 (values)   │
   *   │ 2026-06-18        0 tokens       │
   *   │ 输入（命中缓存）   0 tokens       │
   *   │ 输入（未命中缓存） 0 tokens       │
   *   │ 输出               0 tokens       │
   *   └──────────────────────────────────┘
   */
  function extractTooltipData() {
    const tooltips = queryAll(SELECTORS.tooltip);
    for (const tip of tooltips) {
      const tipText = normalizeText(tip.textContent || '');
      if (!tipText) continue;
      const style = window.getComputedStyle ? window.getComputedStyle(tip) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') === 0)) {
        continue;
      }
      if (!/(\d{4}[-/]\d{2}[-/]\d{2})/.test(tipText) || !/(tokens?|输入|输出|命中|未命中|[¥￥$]\s*\d)/i.test(tipText)) {
        continue;
      }
      // tooltip 始终在 DOM 中，直接读取内容
      // 查找两列布局
      const flexContainer =
        tip.querySelector('div[style*="display: flex"][style*="gap"]') ||
        tip.querySelector('div[style*="display:flex"][style*="gap"]') ||
        tip.querySelector('div[style*="display: flex"]') ||
        tip.querySelector('div[style*="display:flex"]');
      if (!flexContainer) {
        // fallback: text 解析
        return parseTooltipText(tipText);
      }

      const columns = Array.from(flexContainer.children || []);
      if (columns.length < 2) return parseTooltipText(tipText);

      const labelDivs = Array.from(columns[0].children || []);
      const valueDivs = Array.from(columns[1].children || []);

      const data = {
        date: null,
        totalTokens: 0,
        cachedInput: 0,
        uncachedInput: 0,
        outputTokens: 0,
        totalCost: 0,
        costCurrency: 'CNY',
        modelCosts: {},
      };

      // 第一行: 日期 | 值（可能是 tokens 或 费用金额）
      if (labelDivs.length > 0) {
        const dateText = labelDivs[0].textContent.trim();
        const dateMatch = dateText.match(/(\d{4}[-/]\d{2}[-/]\d{2})/);
        if (dateMatch) data.date = dateMatch[1];
      }
      if (valueDivs.length > 0) {
        const firstValue = valueDivs[0].textContent.trim();
        // 判断是 token 图还是费用图
        if (firstValue.includes('¥') || firstValue.includes('$')) {
          // 费用图: 第一行是 "¥0.00" 或 "$0.00"
          data.totalCost = parseNumber(firstValue);
          data.costCurrency = firstValue.includes('$') ? 'USD' : 'CNY';
        } else {
          // Token 图: 第一行是 "X tokens" 
          data.totalTokens = parseNumber(firstValue);
        }
      }

      // 后续行: 标签 | 值
      for (let i = 1; i < Math.min(labelDivs.length, valueDivs.length); i++) {
        const label = labelDivs[i].textContent.trim();
        const value = parseNumber(valueDivs[i].textContent);

        if (label.includes('命中缓存') && !label.includes('未命中')) {
          data.cachedInput = value;
        } else if (label.includes('未命中缓存') || label.includes('缓存未命中')) {
          data.uncachedInput = value;
        } else if (label.includes('输出')) {
          data.outputTokens = value;
        } else if (isValidDeepSeekUsageModel(label) && /[¥￥$]/.test(valueDivs[i].textContent || '')) {
          data.modelCosts[label] = value;
        }
      }

      return data;
    }
    return null;
  }

  /**
   * 从 tooltip 文本提取结构化数据
   */
  function parseTooltipText(text) {
    const data = {
      date: null,
      totalTokens: 0,
      cachedInput: 0,
      uncachedInput: 0,
      outputTokens: 0,
      totalCost: 0,
      costCurrency: 'CNY',
      modelCosts: {},
    };

    if (!text) return data;

    // 日期: 2024-01-15 或 2024/01/15 或 01-15
    const dateMatch = text.match(/(\d{4}[-/]\d{2}[-/]\d{2})/);
    if (dateMatch) data.date = dateMatch[1].replace(/\//g, '-');

    // Token 总数: "123,456 tokens" 或 "总token: 123456"
    const tokenTotalMatch = text.match(/(?:总|合计|total)?\s*token[s]?[：:\s]*([\d,]+)/i);
    if (tokenTotalMatch) {
      data.totalTokens = parseNumber(tokenTotalMatch[1]);
    }

    // 输入-命中缓存: "命中缓存: 123,456" 或 "命中缓存): 123,456" 或 "cached: 123456"
    const cachedMatch = text.match(/(?:命中缓存|cached|缓存命中)[：):\s]*([\d,]+)/i);
    if (cachedMatch) data.cachedInput = parseNumber(cachedMatch[1]);

    // 输入-未命中缓存: "未命中缓存: 123,456" 或 "uncached: 123456" 或 "未命中):"
    const uncachedMatch = text.match(/(?:未命中缓存|uncached|缓存未命中|未命中)[：):\s]*([\d,]+)/i);
    if (uncachedMatch) data.uncachedInput = parseNumber(uncachedMatch[1]);

    // 输出: "输出: 123,456" 或 "output: 123456"
    const outputMatch = text.match(/(?:输出|output|生成)[：:\s]*([\d,]+)/i);
    if (outputMatch) data.outputTokens = parseNumber(outputMatch[1]);

    // 费用: "¥12.3456" 或 "￥12.3456" 或 "$0.1234"
    const costMatch = text.match(/[¥￥$]\s*([\d.]+)/);
    if (costMatch) {
      data.totalCost = parseNumber(costMatch[1]);
      data.costCurrency = costMatch[0].includes('$') ? 'USD' : 'CNY';
    }

    // 模型费用: "model-name ¥1.23"
    const modelRegex = /(deepseek-[\w-]+)[\s\S]{0,30}?[¥￥]\s*([\d.,]+)/gi;
    let modelMatch;
    while ((modelMatch = modelRegex.exec(text)) !== null) {
      if (isValidDeepSeekUsageModel(modelMatch[1])) {
        data.modelCosts[modelMatch[1]] = parseNumber(modelMatch[2]);
      }
    }

    // 如果没有解析出 totalTokens，尝试从所有数字中找最大的（很可能就是 token 总量）
    if (data.totalTokens === 0) {
      const allNumbers = text.match(/([\d,]+)\s*(?:tokens?|token)/gi);
      if (allNumbers && allNumbers.length > 0) {
        const nums = allNumbers.map((s) => parseNumber(s)).filter((n) => n > 0);
        if (nums.length > 0) {
          data.totalTokens = Math.max(...nums);
        }
      }
    }

    return data;
  }

  /**
   * 从 tooltip DOM 元素中提取数据
   */
  function extractFromTooltip(el) {
    const text = el.textContent || '';
    return parseTooltipText(text);
  }

  /**
   * 查找页面上当前可见的 tooltip 并提取数据
   * ECharts tooltip 使用 visibility + opacity 控制显隐
   */
  function findActiveTooltipData() {
    return extractTooltipData();
  }

  function getOptionList(value) {
    if (!value) return [];
    return Array.isArray(value) ? value : [value];
  }

  function extractPointValue(point) {
    if (point == null) return 0;
    if (typeof point === 'number') return isFinite(point) ? point : 0;
    if (typeof point === 'string') return parseNumber(point);
    if (Array.isArray(point)) {
      for (let i = point.length - 1; i >= 0; i--) {
        const val = extractPointValue(point[i]);
        if (val) return val;
      }
      return 0;
    }
    if (typeof point === 'object') {
      if (point.value != null) return extractPointValue(point.value);
      if (point.y != null) return extractPointValue(point.y);
    }
    return 0;
  }

  function normalizeChartDate(label, index) {
    const raw = String(label == null ? '' : label).trim();
    let match = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (match) {
      return match[1] + '-' + String(parseInt(match[2], 10)).padStart(2, '0') + '-' + String(parseInt(match[3], 10)).padStart(2, '0');
    }

    match = raw.match(/(\d{1,2})[-/](\d{1,2})/);
    if (match && state.dateRange.year) {
      return state.dateRange.year + '-' + String(parseInt(match[1], 10)).padStart(2, '0') + '-' + String(parseInt(match[2], 10)).padStart(2, '0');
    }

    match = raw.match(/^\d{1,2}$/);
    if (match && state.dateRange.year && state.dateRange.month) {
      return state.dateRange.year + '-' + String(state.dateRange.month).padStart(2, '0') + '-' + String(parseInt(raw, 10)).padStart(2, '0');
    }

    if (state.dateRange.year && state.dateRange.month) {
      return state.dateRange.year + '-' + String(state.dateRange.month).padStart(2, '0') + '-' + String(index + 1).padStart(2, '0');
    }

    return raw || null;
  }

  function getChartAxisLabels(option) {
    const xAxis = getOptionList(option && option.xAxis)[0] || {};
    const data = Array.isArray(xAxis.data) ? xAxis.data : [];
    return data.map((label, index) => normalizeChartDate(label, index));
  }

  function getChartContextText(chartEl) {
    if (!chartEl) return '';
    const context =
      chartEl.closest('.ds-grid-item') ||
      chartEl.closest('div[class*="_06da35f"]') ||
      chartEl.closest('section') ||
      chartEl.parentElement;
    return normalizeText(context ? context.textContent : '');
  }

  function findModelNameForChart(chartEl) {
    if (!chartEl) return null;

    let node = chartEl.closest('div[class*="_06da35f"]') || chartEl.parentElement;
    while (node && node !== document.body) {
      let prev = node.previousElementSibling;
      while (prev) {
        const names = Array.from(prev.querySelectorAll ? prev.querySelectorAll('span.ds-text--monospace') : []);
        for (let i = names.length - 1; i >= 0; i--) {
          const text = normalizeText(names[i].textContent);
          if (isValidDeepSeekUsageModel(text)) return text;
        }
        prev = prev.previousElementSibling;
      }
      node = node.parentElement;
    }

    let best = null;
    const nameNodes = document.querySelectorAll('span.ds-text--monospace');
    for (const nameNode of nameNodes) {
      const text = normalizeText(nameNode.textContent);
      if (!isValidDeepSeekUsageModel(text)) continue;
      if (nameNode.compareDocumentPosition(chartEl) & Node.DOCUMENT_POSITION_FOLLOWING) {
        best = text;
      }
    }
    return best;
  }

  function classifyEChartsOption(option, contextText) {
    const series = getOptionList(option && option.series);
    const seriesText = series.map((item) => item && item.name ? item.name : '').join(' ');
    const titleText = getOptionList(option && option.title).map((item) => item && item.text ? item.text : '').join(' ');
    const text = normalizeText(contextText + ' ' + seriesText + ' ' + titleText);

    if (/消费|金额|费用|cost|price|¥|￥|\$/i.test(text)) return 'cost';
    if (/tokens?|输入|输出|缓存|命中|uncached|cached|output/i.test(text)) return 'token';
    if (series.length >= 2) return 'token';
    return null;
  }

  function getTokenBucket(seriesName, seriesIndex, seriesCount) {
    const name = String(seriesName || '');
    if (/未命中|uncached|缓存未命中/i.test(name)) return 'uncachedInputTokens';
    if (/命中缓存|缓存命中|cached/i.test(name) && !/未命中|uncached/i.test(name)) return 'cachedInputTokens';
    if (/输出|output|生成/i.test(name)) return 'outputTokens';
    if (seriesCount >= 3) {
      if (seriesIndex === 0) return 'cachedInputTokens';
      if (seriesIndex === 1) return 'uncachedInputTokens';
      if (seriesIndex === 2) return 'outputTokens';
    }
    return 'uncachedInputTokens';
  }

  function createEmptyChartSummary() {
    return {
      totalTokens: 0,
      totalCost: 0,
      modelTokens: {},
      modelDaily: {},
      dayCosts: {},
      currentDaily: null,
    };
  }

  function ensureChartDailyRecord(summary, date, model) {
    if (!date || !model) return null;
    if (!summary.modelDaily[date]) summary.modelDaily[date] = {};
    if (!summary.modelDaily[date][model]) {
      summary.modelDaily[date][model] = {
        cachedInputTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
      };
    }
    return summary.modelDaily[date][model];
  }

  function addEChartsOptionToSummary(summary, option, chartEl) {
    if (!option) return;
    const series = getOptionList(option.series);
    if (series.length === 0) return;

    const contextText = getChartContextText(chartEl);
    const type = classifyEChartsOption(option, contextText);
    if (!type) return;

    const labels = getChartAxisLabels(option);
    const modelName = findModelNameForChart(chartEl) || 'deepseek-unknown';

    if (type === 'token') {
      series.forEach((item, seriesIndex) => {
        const values = Array.isArray(item.data) ? item.data : [];
        const bucket = getTokenBucket(item.name, seriesIndex, series.length);
        values.forEach((point, pointIndex) => {
          const value = extractPointValue(point);
          if (!value) return;
          const date = labels[pointIndex] || normalizeChartDate('', pointIndex);
          const record = ensureChartDailyRecord(summary, date, modelName);
          if (!record) return;
          record[bucket] += value;
          summary.modelTokens[modelName] = (summary.modelTokens[modelName] || 0) + value;
          summary.totalTokens += value;
        });
      });
      return;
    }

    if (type === 'cost') {
      series.forEach((item) => {
        const values = Array.isArray(item.data) ? item.data : [];
        values.forEach((point, pointIndex) => {
          const value = extractPointValue(point);
          if (!value) return;
          const date = labels[pointIndex] || normalizeChartDate('', pointIndex);
          summary.dayCosts[date] = (summary.dayCosts[date] || 0) + value;
          summary.totalCost += value;
        });
      });
    }
  }

  function buildCurrentDailyFromChartSummary(summary) {
    let date = state.lastUserHoverDate || getTodayDate();
    if (!date || !summary.modelDaily[date]) {
      const dates = Object.keys(summary.modelDaily).sort();
      date = dates.length > 0 ? dates[dates.length - 1] : null;
    }
    if (!date) return null;

    const daily = {
      date: date,
      totalTokens: 0,
      cachedInput: 0,
      uncachedInput: 0,
      outputTokens: 0,
      totalCost: summary.dayCosts[date] || 0,
      modelCosts: {},
    };

    const models = summary.modelDaily[date] || {};
    for (const rec of Object.values(models)) {
      daily.cachedInput += rec.cachedInputTokens || 0;
      daily.uncachedInput += rec.uncachedInputTokens || 0;
      daily.outputTokens += rec.outputTokens || 0;
    }
    daily.totalTokens = daily.cachedInput + daily.uncachedInput + daily.outputTokens;
    return daily.totalTokens > 0 || daily.totalCost > 0 ? daily : null;
  }

  async function extractEChartsUsageSummary() {
    const summary = createEmptyChartSummary();
    const result = await getAllChartsData();
    if (!result || !result.found || !Array.isArray(result.charts)) return summary;

    const chartEls = Array.from(document.querySelectorAll('[_echarts_instance_]'));
    result.charts.forEach((chart) => {
      if (!chart || !chart.option) return;
      addEChartsOptionToSummary(summary, chart.option, chartEls[chart.index]);
    });

    summary.currentDaily = buildCurrentDailyFromChartSummary(summary);
    return summary;
  }

  function syncEChartsRecords(summary) {
    if (!summary || !summary.modelDaily || Object.keys(summary.modelDaily).length === 0) return;

    const hash = JSON.stringify({
      modelDaily: summary.modelDaily,
      dayCosts: summary.dayCosts,
    });
    if (state.lastChartSyncHash === hash) return;
    state.lastChartSyncHash = hash;

    for (const [date, models] of Object.entries(summary.modelDaily)) {
      if (date < getTodayDate()) continue;
      for (const [model, rec] of Object.entries(models)) {
        dbSaveRecord(date, model, {
          cachedInputTokens: rec.cachedInputTokens || 0,
          uncachedInputTokens: rec.uncachedInputTokens || 0,
          outputTokens: rec.outputTokens || 0,
          requestCount: rec.requestCount || 0,
          tokenCaptured: true,
          source: 'echarts-option',
        });
      }
    }
  }

  /**
   * 从页面静态区域提取月度汇总数据（独立于 tooltip）
   */
  async function extractMonthlySummary() {
    const data = {
      totalTokens: 0,
      totalCost: 0,
      modelTokens: {},
      modelRequests: {},
      balanceCNY: 0,
      balanceUSD: 0,
      chartDaily: null,
    };

    // 1. 从模型分段提取各模型 token 数（月份总量）
    const models = extractModelSections();
    let totalTokens = 0;
    for (const name in models) {
      if (models[name].tokens) {
        totalTokens += models[name].tokens;
        data.modelTokens[name] = models[name].tokens;
      }
      if (models[name].requests) {
        data.modelRequests[name] = models[name].requests;
      }
    }
    data.totalTokens = totalTokens;

    // 2. 从消费金额区域提取总费用（月份总量）
    const costInfo = extractCostSummary();
    data.totalCost = costInfo.totalCost;

    // 3. 余额信息
    const balance = extractBalance();
    data.balanceCNY = balance.balanceCNY;
    data.balanceUSD = balance.balanceUSD;

    // 4. DOM 已经能读到月度模型数据时立即返回，避免 bridge/图表实例延迟拖住面板渲染
    if (data.totalTokens > 0) {
      return data;
    }

    // 5. DOM 结构变更时，直接从 ECharts option 兜底读取整月图表数据
    const chartSummary = await extractEChartsUsageSummary();
    if (chartSummary.totalTokens > 0) {
      data.totalTokens = chartSummary.totalTokens;
      data.modelTokens = chartSummary.modelTokens;
      data.chartDaily = chartSummary.currentDaily;
      syncEChartsRecords(chartSummary);
    }
    if (data.totalCost <= 0 && chartSummary.totalCost > 0) {
      data.totalCost = chartSummary.totalCost;
    }

    return data;
  }

  /**
   * 主数据提取函数
   * 返回 { monthly: {...}, daily: {...} | null }
   * monthly 始终有值（模型摘要），daily 仅在 tooltip 可见时有值
   */
  async function extractPageData() {
    // 1. 总是读取月度汇总（从页面模型分段）
    const monthly = await extractMonthlySummary();
    state.monthlyTotals = monthly;

    // 2. 从 tooltip 读取每日数据（鼠标悬停时自动更新）
    const tooltipData = extractTooltipData();
    const hasTokenData = tooltipData && (tooltipData.totalTokens > 0 || tooltipData.cachedInput + tooltipData.uncachedInput > 0);
    const hasCostData = tooltipData && tooltipData.totalCost > 0;
    const chartDaily = monthly.chartDaily || null;
    const hasChartTokenData = chartDaily && (chartDaily.totalTokens > 0 || chartDaily.cachedInput + chartDaily.uncachedInput > 0);
    const hasChartCostData = chartDaily && chartDaily.totalCost > 0;
    const dailyData = hasTokenData || hasCostData ? tooltipData : chartDaily;

    // 3. 合并返回
    const merged = {
      monthly: monthly,
      date: dailyData ? dailyData.date : null,
      totalTokens: hasTokenData ? tooltipData.totalTokens : (hasChartTokenData ? chartDaily.totalTokens : monthly.totalTokens),
      cachedInput: hasTokenData ? tooltipData.cachedInput : (hasChartTokenData ? chartDaily.cachedInput : 0),
      uncachedInput: hasTokenData ? tooltipData.uncachedInput : (hasChartTokenData ? chartDaily.uncachedInput : 0),
      outputTokens: hasTokenData ? tooltipData.outputTokens : (hasChartTokenData ? chartDaily.outputTokens : 0),
      totalCost: hasCostData ? tooltipData.totalCost : (hasChartCostData ? chartDaily.totalCost : monthly.totalCost),
      modelTokens: monthly.modelTokens,
      modelRequests: monthly.modelRequests,
      balanceCNY: monthly.balanceCNY,
      balanceUSD: monthly.balanceUSD,
      hasDailyData: hasTokenData || hasCostData || hasChartTokenData || hasChartCostData,
    };

    return merged;
  }

  // ============================================================
  // 指标计算
  // ============================================================

  function calculateMetrics(rawData) {
    if (!rawData || rawData.totalTokens <= 0) return null;

    const totalInput = rawData.cachedInput + rawData.uncachedInput;
    const cacheHitRate =
      totalInput > 0 ? (rawData.cachedInput / totalInput) * 100 : 0;
    // 效率指标基于月度总量（更稳定有意义）
    const monthlyTokens = rawData.monthly ? rawData.monthly.totalTokens : rawData.totalTokens;
    const monthlyCost = rawData.monthly ? rawData.monthly.totalCost : rawData.totalCost;
    const tokensPerYuan =
      monthlyCost > 0
        ? Math.round(monthlyTokens / monthlyCost)
        : 0;
    const ioRatio =
      rawData.outputTokens > 0
        ? totalInput / rawData.outputTokens
        : rawData.cachedInput + rawData.uncachedInput > 0
          ? Infinity
          : 0;

    // 效率评分 (0-100)
    const efficiencyScore = Math.min(
      (tokensPerYuan / CONFIG.EFFICIENCY_HIGH_THRESHOLD) * 100,
      100
    );

    // 各模型 token 分布（来自月度数据）
    const modelTokens = rawData.modelTokens || {};

    // 从历史数据计算日均（基于每日 tooltip 捕获数据）
    const history = getHistory();
    const dailyAvg =
      history.length > 0
        ? Math.round(
            history.reduce((sum, h) => sum + h.totalTokens, 0) /
              history.length
          )
        : 0;

    return {
      // 原始数据
      date: rawData.date,
      totalTokens: rawData.totalTokens,
      cachedInput: rawData.cachedInput,
      uncachedInput: rawData.uncachedInput,
      outputTokens: rawData.outputTokens,
      totalCost: rawData.totalCost,
      modelTokens,

      // 月度总量（来自页面模型分段）
      monthlyTokens: rawData.monthly ? rawData.monthly.totalTokens : rawData.totalTokens,
      monthlyCost: rawData.monthly ? rawData.monthly.totalCost : rawData.totalCost,
      monthlyModelTokens: rawData.monthly ? rawData.monthly.modelTokens : {},

      // 计算指标
      cacheHitRate,
      tokensPerYuan,
      ioRatio,
      totalInput,
      efficiencyScore,
      dailyAvg,

      // 来源标记
      hasDailyData: rawData.hasDailyData || false,
    };
  }

  // ============================================================
  // 面板渲染
  // ============================================================

  function createAnalysisPanel() {
    // 避免重复创建
    if (document.getElementById('ds-analytics-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'ds-analytics-panel';
    panel.className = 'ds-analytics-panel';

    panel.innerHTML = `
      <div class="ds-panel-header">
        <span class="ds-panel-title">📊 API 用量分析</span>
        <button class="ds-panel-toggle" id="ds-panel-toggle" title="折叠/展开">−</button>
      </div>

      <!-- 标签页切换栏 -->
      <div class="ds-tab-bar">
        <button class="ds-tab ds-tab-active" data-tab="overview">📊 总览</button>
        <button class="ds-tab" data-tab="daily">📅 每日</button>
        <button class="ds-tab" data-tab="model">🤖 模型</button>
        <button class="ds-tab" data-tab="trend">📈 趋势</button>
        <button class="ds-tab" data-tab="data">📋 数据</button>
      </div>

      <div class="ds-panel-body" id="ds-panel-body">
        <!-- 加载中 -->
        <div class="ds-loading" id="ds-loading">
          <div class="ds-loading-spinner"></div>
          <span>正在分析页面数据...</span>
        </div>

        <!-- ====== 总览 ====== -->
        <div class="ds-tab-content ds-tab-content-active" id="tab-overview" style="display:none">
          <div id="tab-overview-content"></div>
        </div>

        <!-- ====== 每日 ====== -->
        <div class="ds-tab-content" id="tab-daily" style="display:none">
          <div id="tab-daily-content"></div>
        </div>

        <!-- ====== 模型 ====== -->
        <div class="ds-tab-content" id="tab-model" style="display:none">
          <div id="tab-model-content"></div>
        </div>

        <!-- ====== 趋势 ====== -->
        <div class="ds-tab-content" id="tab-trend" style="display:none">
          <div id="tab-trend-content"></div>
        </div>

        <!-- ====== 数据 ====== -->
        <div class="ds-tab-content" id="tab-data" style="display:none">
          <div id="tab-data-content"></div>
        </div>

        <!-- 智能建议（全局） -->
        <div class="ds-section ds-insights-section" id="ds-insights-global" style="display:none">
          <h4 class="ds-section-title">💡 智能建议</h4>
          <ul id="insights-list" class="ds-insights-list"></ul>
        </div>
      </div>

      <div class="ds-panel-footer">
        <div class="ds-footer-left">
          <span class="ds-last-update">上次更新: <span id="last-update-time">--</span></span>
          <span class="ds-version-badge" id="ds-version-badge"></span>
        </div>
        <span class="ds-daily-cost" id="ds-daily-cost"></span>
        <button class="ds-refresh-btn" id="ds-refresh-btn">🔄 刷新</button>
      </div>
    `;

    document.body.appendChild(panel);
    makeDraggable(panel);

    // 绑定事件
    document.getElementById('ds-refresh-btn').addEventListener('click', () => {
      requestAnalysis();
    });
    document.getElementById('ds-panel-toggle').addEventListener('click', () => {
      togglePanel();
    });

    // 标签页切换
    const tabs = document.querySelectorAll('.ds-tab');
    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const tabName = tab.dataset.tab;
        switchTab(tabName);
      });
    });
  }

  /**
   * 切换标签页
   */
  function switchTab(tabName) {
    state.activeTab = tabName;
    // 更新按钮状态
    document.querySelectorAll('.ds-tab').forEach(t => {
      t.classList.toggle('ds-tab-active', t.dataset.tab === tabName);
    });
    // 更新内容区域
    document.querySelectorAll('.ds-tab-content').forEach(c => {
      c.style.display = c.id === 'tab-' + tabName ? '' : 'none';
      c.classList.toggle('ds-tab-content-active', c.id === 'tab-' + tabName);
    });
    renderActiveTab();
  }

  function renderActiveTab() {
    if (state.activeTab === 'daily') renderTabDaily();
    else if (state.activeTab === 'model') renderTabModel();
    else if (state.activeTab === 'trend') renderTabTrend();
    else if (state.activeTab === 'data') renderTabData();
  }

  function togglePanel() {
    const body = document.getElementById('ds-panel-body');
    const btn = document.getElementById('ds-panel-toggle');
    const isCollapsed = body.style.display === 'none';
    body.style.display = isCollapsed ? '' : 'none';
    btn.textContent = isCollapsed ? '−' : '+';
  }

  /**
   * 更新面板指标显示
   */
  function renderMetrics(metrics) {
    if (!metrics) return;
    document.getElementById('ds-loading').style.display = 'none';
    document.getElementById('tab-overview').style.display = '';
    document.getElementById('ds-insights-global').style.display = '';
    switchTab('overview');
    document.getElementById('last-update-time').textContent = new Date().toLocaleTimeString('zh-CN');
    renderInsights(metrics);
    // 渲染所有标签页
    renderTabOverview();
    renderTabDaily();
    renderTabModel();
    renderTabTrend();
    renderTabData();
  }

  /**
   * 渲染模型效率明细表（替换旧模型条形图 + 效率条）
   * 展示 PRO / Flash 的调用量、Tokens、缓存率、费用
   */
  function renderModelEfficiencyTable(metrics) {
    const container = document.getElementById('model-efficiency-table');
    if (!container) return;

    const modelTokens = metrics.monthlyModelTokens || metrics.modelTokens || {};
    const modelRequests = state.monthlyTotals.modelRequests || {};
    const monthlyCost = metrics.monthlyCost || 0;
    const totalTokens = Object.values(modelTokens).reduce((s, v) => s + v, 0);

    if (Object.keys(modelTokens).length === 0) {
      container.innerHTML = '<div class="ds-no-data">暂无模型数据</div>';
      return;
    }

    const rows = Object.entries(modelTokens).map(([model, tokens]) => {
      const shortName = model.replace(/^deepseek-/, '');
      const requests = modelRequests[model] || 0;
      const tokensM = (tokens / 1000000).toFixed(2);
      // 按 token 占比分配月度费用
      const costShare = totalTokens > 0 ? monthlyCost * (tokens / totalTokens) : 0;
      const costPerMTokens = tokens > 0 ? (costShare / (tokens / 1000000)) : 0;
      return `
        <div class="ds-eff-row">
          <div class="ds-eff-name">${shortName}</div>
          <div class="ds-eff-stats">
            <span class="ds-eff-stat">调用: ${requests >= 1000 ? (requests / 1000).toFixed(1) + 'K' : requests} 次</span>
            <span class="ds-eff-stat">Token: ${tokensM}M</span>
            <span class="ds-eff-stat">费用: ¥${costShare.toFixed(2)}</span>
            <span class="ds-eff-stat">¥${costPerMTokens.toFixed(4)}/M tok</span>
          </div>
        </div>`;
    }).join('');

    container.innerHTML = rows;
  }

  /**
   * 渲染成本分析汇总（在成本效率标签页）
   */
  function renderCostSummaryTable() {
    const container = document.getElementById('cost-summary-table');
    const db = loadDailyDB();
    const dates = getCapturedDates().slice(0, 31);

    if (!container) return;
    if (dates.length === 0) {
      container.innerHTML = '<div class="ds-no-data">悬停图表自动捕获数据后，在此查看每日成本分析</div>';
      return;
    }

    // 按日期汇总，计算每个模型的总费用和成本效率
    let grandTotalTokens = 0, grandTotalCost = 0;
    const modelTotals = {}; // { modelName: { tokens, cost, calls } }

    const rows = dates.map(date => {
      const day = db[date];
      if (!day) return '';
      let dayTokens = 0, dayCost = 0;
      const details = [];

      for (const [model, m] of Object.entries(day.models || {})) {
        dayTokens += m.totalTokens || 0;
        const shortName = model.replace(/^deepseek-/, '');
        // 当日模型费用 = 按 token 占比拆分当日总费用（如果有）
        const totalDayModelTokens = Object.values(day.models || {}).reduce((s, mm) => s + (mm.totalTokens || 0), 0);
        const modelCostShare = day.cost && day.cost.totalCost > 0 && totalDayModelTokens > 0
          ? day.cost.totalCost * ((m.totalTokens || 0) / totalDayModelTokens) : 0;
        dayCost += modelCostShare;

        if (!modelTotals[model]) modelTotals[model] = { tokens: 0, cost: 0, calls: 0 };
        modelTotals[model].tokens += m.totalTokens || 0;
        modelTotals[model].cost += modelCostShare;

        details.push(`${shortName}:${(m.totalTokens / 1000000).toFixed(2)}M ${m.cacheHitRate}%`);
      }
      if (day.cost && !dayCost) dayCost = day.cost.totalCost;

      grandTotalTokens += dayTokens;
      grandTotalCost += dayCost;

      const costStr = dayCost > 0 ? '¥' + dayCost.toFixed(4) : '';
      return `<div class="ds-hist-row">
        <span class="ds-hist-date">${date.slice(5)}</span>
        <span class="ds-hist-models">${details.join(' ')}</span>
        <span class="ds-hist-cost">${costStr}</span>
      </div>`;
    }).filter(Boolean).join('');

    // 总览行
    const overviewTokens = (grandTotalTokens / 1000000).toFixed(2);
    const overviewCost = grandTotalCost > 0 ? '¥' + grandTotalCost.toFixed(4) : '';
    const overview = `<div class="ds-hist-row ds-hist-overview">
      <span class="ds-hist-date">合计</span>
      <span class="ds-hist-models">${overviewTokens}M tokens</span>
      <span class="ds-hist-cost">${overviewCost}</span>
    </div>`;

    // 模型汇总
    let modelSummary = '';
    for (const [model, t] of Object.entries(modelTotals)) {
      const shortName = model.replace(/^deepseek-/, '');
      modelSummary += `<div class="ds-eff-row">
        <div class="ds-eff-name">${shortName}</div>
        <div class="ds-eff-stats">
          <span class="ds-eff-stat">Token: ${(t.tokens / 1000000).toFixed(2)}M</span>
          <span class="ds-eff-stat">费用: ¥${t.cost.toFixed(4)}</span>
          <span class="ds-eff-stat">¥${t.tokens > 0 ? (t.cost / (t.tokens / 1000000)).toFixed(4) : '0'}/M tok</span>
        </div>
      </div>`;
    }

    container.innerHTML = rows + overview + (modelSummary ? '<div class="ds-hist-section-title">模型汇总</div>' + modelSummary : '');
  }

  /**
   * 渲染智能建议
   */
  function renderInsights(metrics) {
    const list = document.getElementById('insights-list');
    if (!list) return;
    const insights = [];
    const hasCacheData = metrics.cachedInput > 0 || metrics.uncachedInput > 0;
    if (hasCacheData) {
      if (metrics.cacheHitRate < CONFIG.CACHE_WARN_THRESHOLD) {
        insights.push({ type: 'warning', text: '缓存命中率仅 ' + metrics.cacheHitRate.toFixed(1) + '%，建议优化提示词模板' });
      } else if (metrics.cacheHitRate >= CONFIG.CACHE_GOOD_THRESHOLD) {
        insights.push({ type: 'success', text: '缓存命中率 ' + metrics.cacheHitRate.toFixed(1) + '%，缓存利用非常高效 🎉' });
      }
    } else {
      insights.push({ type: 'info', text: '🖱️ 悬停图表查看缓存命中率' });
    }
    const today = getTodayDate();
    const todayRec = dbGetRecords(today);
    const monthRec = dbGetMonthRecords();
    if (todayRec.length > 0) {
      const daySum = calcDaySummary(todayRec);
      insights.push({ type: 'summary', text: '今日消耗 ' + fmtTokens(daySum.totalTokens) + '，费用 ' + fmtCost(daySum.totalCost) });
    } else if (monthRec.length > 0) {
      const monthSum = calcPeriodSummary(monthRec);
      insights.push({ type: 'summary', text: '本月消耗 ' + fmtTokens(monthSum.totalTokens) + '，费用 ' + fmtCost(monthSum.totalCost) });
    } else {
      insights.push({ type: 'summary', text: '悬停图表自动捕获数据' });
    }
    list.innerHTML = insights.map(function(i) { return '<li class="ds-insight ds-insight-' + i.type + '">' + i.text + '</li>'; }).join('');
  }

  // ============================================================
  // 数据存储层 — 原子记录结构 (日期+模型)
  // ============================================================

  const DB_KEY = 'ds-records-db';
  let storageMirrorTimer = null;

  /** 默认模型配置 */
  const DEFAULT_MODELS = {
    'deepseek-v4-pro': { alias: 'V4 Pro', color: '#667eea' },
    'deepseek-v4-flash': { alias: 'V4 Flash', color: '#4facfe' },
  };

  /** 加载完整数据库 */
  function dbLoad() {
    try { return JSON.parse(localStorage.getItem(DB_KEY) || '{"version":2,"records":[],"settings":{"models":{},"prices":{}}}'); }
    catch (e) { return { version: 2, records: [], settings: { models: {}, prices: {} } }; }
  }

  function mirrorDbToExtensionStorage(db) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
    if (storageMirrorTimer) clearTimeout(storageMirrorTimer);
    storageMirrorTimer = setTimeout(function() {
      chrome.storage.local.set({ [DB_KEY]: db }, function() {
        if (chrome.runtime && chrome.runtime.lastError) {
          console.warn('[DeepSeek Analytics] 写入 chrome.storage.local 失败:', chrome.runtime.lastError.message);
        }
      });
    }, 80);
  }

  function dbSave(db) {
    localStorage.setItem(DB_KEY, JSON.stringify(db));
    mirrorDbToExtensionStorage(db);
  }

  function hydrateDbFromExtensionStorage(done) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      if (done) done();
      return;
    }
    chrome.storage.local.get(DB_KEY, function(result) {
      if (chrome.runtime && chrome.runtime.lastError) {
        console.warn('[DeepSeek Analytics] 读取 chrome.storage.local 失败:', chrome.runtime.lastError.message);
        if (done) done();
        return;
      }
      var extensionDb = result && result[DB_KEY];
      var localDb = dbLoad();
      if (extensionDb && Array.isArray(extensionDb.records) && extensionDb.records.length >= (localDb.records || []).length) {
        localStorage.setItem(DB_KEY, JSON.stringify(extensionDb));
      } else {
        mirrorDbToExtensionStorage(localDb);
      }
      if (done) done();
    });
  }

  function sanitizeStoredRecords() {
    var db = dbLoad();
    var changed = false;
    var summaryDate = getMonthSummaryDate();
    var monthCostCNY = extractCostFromVisibleText(getPageVisibleText()).totalCost || 0;
    var filtered = [];
    db.records.forEach(function(r) {
      if (!isValidDeepSeekUsageModel(r.model)) {
        changed = true;
        return;
      }
      r.model = canonicalModelName(r.model);
      if (isFutureDate(r.date)) {
        changed = true;
        return;
      }
      if (
        (r.cachedInputTokens || 0) === 0 &&
        (r.uncachedInputTokens || 0) === 0 &&
        (r.outputTokens || 0) === 0 &&
        (r.costUsd || 0) === 0 &&
        (r.requestCount || 0) === 0
      ) {
        changed = true;
        return;
      }
      if (r.date === summaryDate && (r.costUsd || 0) > 0 && (r.cachedInputTokens || 0) === 0 && (r.outputTokens || 0) === 0) {
        r = Object.assign({}, r, { costUsd: 0 });
        changed = true;
      }
      if (monthCostCNY > 0 && (r.costUsd || 0) * 7.2 > monthCostCNY + 0.01) {
        r = Object.assign({}, r, { costUsd: 0 });
        changed = true;
      }
      filtered.push(r);
    });
    if (filtered.length !== db.records.length) changed = true;
    db.records = filtered;

    if (db.settings && db.settings.models) {
      Object.keys(db.settings.models).forEach(function(model) {
        var canonical = canonicalModelName(model);
        if (!isValidDeepSeekUsageModel(canonical)) {
          delete db.settings.models[model];
          changed = true;
        } else if (canonical !== model) {
          db.settings.models[canonical] = db.settings.models[model];
          delete db.settings.models[model];
          changed = true;
        }
      });
    }

    if (changed) dbSave(db);
  }

  /** 获取所有记录（可按日期/模型筛选） */
  function dbGetRecords(date, model) {
    const db = dbLoad();
    var recs = (db.records || []).filter(function(r) {
      return isValidDeepSeekUsageModel(r.model) && !isFutureDate(r.date);
    });
    if (date) recs = recs.filter(function(r) { return r.date === date; });
    if (model) recs = recs.filter(function(r) { return canonicalModelName(r.model) === canonicalModelName(model); });
    return recs;
  }

  /** 获取本月的记录 */
  function dbGetMonthRecords() {
    var d = new Date();
    var prefix = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    return dbGetRecords().filter(function(r) { return r.date.indexOf(prefix) === 0; });
  }

  /** 保存一条记录（同天同模型自动覆盖） */
  function dbSaveRecord(date, model, data) {
    model = canonicalModelName(model);
    if (!isValidDeepSeekUsageModel(model) || isFutureDate(date)) return null;
    var db = dbLoad();
    var idx = -1;
    for (var i = 0; i < db.records.length; i++) {
      if (db.records[i].date === date && db.records[i].model === model) { idx = i; break; }
    }
    var record = idx >= 0
      ? Object.assign({}, db.records[idx])
      : { date: date, model: model, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, costUsd: 0, requestCount: 0, capturedAt: Date.now() };
    record.date = date;
    record.model = model;
    var archived = date < getTodayDate();
    var tokenKeys = ['cachedInputTokens', 'uncachedInputTokens', 'outputTokens'];
    tokenKeys.forEach(function(k) {
      if (data[k] === undefined || data[k] === null) return;
      var incoming = Number(data[k] || 0);
      var existing = Number(record[k] || 0);
      record[k] = archived && existing > 0 && incoming <= 0 ? existing : incoming;
    });
    if (data.costUsd !== undefined && data.costUsd !== null) {
      var incomingCost = Number(data.costUsd || 0);
      var existingCost = Number(record.costUsd || 0);
      record.costUsd = archived && existingCost > 0 && incomingCost <= 0 ? existingCost : incomingCost;
    }
    ['requestCount', 'tokenCaptured', 'costCaptured', 'source'].forEach(function(k) {
      if (data[k] === undefined || data[k] === null) return;
      if (archived && (k === 'tokenCaptured' || k === 'costCaptured') && record[k] === true && data[k] === false) return;
      record[k] = data[k];
    });
    record.capturedAt = Date.now();
    if (idx >= 0) { db.records[idx] = record; } else { db.records.push(record); }
    // 自动注册模型
    if (!db.settings.models[model]) {
      const defaultModel = DEFAULT_MODELS[model];
      db.settings.models[model] = defaultModel || { alias: getModelAlias(model), color: '#667eea' };
    }
    dbSave(db);
    return record;
  }

  /** 删除一条记录 */
  function dbDeleteRecord(date, model) {
    var db = dbLoad();
    db.records = db.records.filter(function(r) { return !(r.date === date && r.model === model); });
    dbSave(db);
  }

  /** 删除某天全部记录 */
  function dbDeleteDay(date) {
    var db = dbLoad();
    db.records = db.records.filter(function(r) { return r.date !== date; });
    dbSave(db);
  }

  /** 获取所有有数据的日期列表 */
  function dbGetDates() {
    var dates = {};
    dbGetRecords().forEach(function(r) { dates[r.date] = true; });
    return Object.keys(dates).sort().reverse();
  }

  /** 检查某天是否可编辑（今天可编辑，历史锁定） */
  function isDayEditable(date) {
    return date === getTodayDate();
  }

  function getTodayDate() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function isFutureDate(date) {
    return !!(date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date > getTodayDate());
  }

  function isSameMonth(date, prefix) {
    return !!(date && prefix && date.indexOf(prefix) === 0);
  }

  function getUsageMonthInfo() {
    var today = getTodayDate();
    var year = state.dateRange.year || Number(today.slice(0, 4));
    var month = state.dateRange.month || Number(today.slice(5, 7));
    var daysInMonth = new Date(year, month, 0).getDate();
    var todayPrefix = today.slice(0, 7);
    var prefix = year + '-' + String(month).padStart(2, '0');
    var maxDay = prefix === todayPrefix ? Number(today.slice(8, 10)) : daysInMonth;
    return { year: year, month: month, prefix: prefix, daysInMonth: daysInMonth, maxDay: maxDay };
  }

  function getReportDates(limit) {
    var info = getUsageMonthInfo();
    var dates = [];
    for (var day = info.maxDay; day >= 1; day--) {
      dates.push(info.prefix + '-' + String(day).padStart(2, '0'));
      if (limit && dates.length >= limit) break;
    }
    return dates;
  }

  function shiftDate(date, deltaDays) {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    var d = new Date(date + 'T00:00:00');
    d.setDate(d.getDate() + deltaDays);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // ============================================================
  // 计算引擎 — 所有派生数据实时计算
  // ============================================================

  /** 单条记录派生 */
  function calcRecordDerived(r) {
    var inputTokens = r.cachedInputTokens + r.uncachedInputTokens;
    var totalTokens = inputTokens + r.outputTokens;
    var cacheRate = (r.cachedInputTokens + r.uncachedInputTokens) > 0 ? r.cachedInputTokens / (r.cachedInputTokens + r.uncachedInputTokens) * 100 : 0;
    var ioRatio = r.outputTokens > 0 ? inputTokens / r.outputTokens : 0;
    var tokensPerDollar = r.costUsd > 0 ? totalTokens / r.costUsd : 0;
    var costPerMTokens = totalTokens > 0 ? r.costUsd / totalTokens * 1000000 : 0;
    var avgTokensPerCall = r.requestCount > 0 ? totalTokens / r.requestCount : 0;
    var avgCostPerCall = r.requestCount > 0 ? r.costUsd / r.requestCount : 0;
    return { inputTokens: inputTokens, totalTokens: totalTokens, cacheRate: cacheRate, ioRatio: ioRatio, tokensPerDollar: tokensPerDollar, costPerMTokens: costPerMTokens, avgTokensPerCall: avgTokensPerCall, avgCostPerCall: avgCostPerCall };
  }

  /** 每日汇总 */
  function calcDaySummary(records) {
    var sum = { totalTokens: 0, totalCost: 0, cachedInput: 0, uncachedInput: 0, outputTokens: 0, requestCount: 0, modelCount: 0 };
    records.forEach(function(r) {
      sum.cachedInput += r.cachedInputTokens || 0;
      sum.uncachedInput += r.uncachedInputTokens || 0;
      sum.outputTokens += r.outputTokens || 0;
      sum.totalCost += r.costUsd || 0;
      sum.requestCount += r.requestCount || 0;
    });
    sum.totalTokens = sum.cachedInput + sum.uncachedInput + sum.outputTokens;
    sum.modelCount = new Set(records.map(function(r) { return r.model; })).size;
    sum.inputTokens = sum.cachedInput + sum.uncachedInput;
    sum.cacheRate = sum.inputTokens > 0 ? sum.cachedInput / sum.inputTokens * 100 : 0;
    sum.ioRatio = sum.outputTokens > 0 ? sum.inputTokens / sum.outputTokens : 0;
    sum.tokensPerDollar = sum.totalCost > 0 ? sum.totalTokens / sum.totalCost : 0;
    sum.costPerMTokens = sum.totalTokens > 0 ? sum.totalCost / sum.totalTokens * 1000000 : 0;
    return sum;
  }

  /** 周期汇总（任意记录列表） */
  function calcPeriodSummary(records) {
    var sum = calcDaySummary(records);
    var days = new Set(records.map(function(r) { return r.date; })).size;
    sum.dayCount = days;
    sum.dailyAvgCost = days > 0 ? sum.totalCost / days : 0;
    sum.dailyAvgTokens = days > 0 ? sum.totalTokens / days : 0;
    return sum;
  }

  /** 按模型分组汇总 */
  function calcModelSummary(records) {
    var map = {};
    records.forEach(function(r) {
      if (!map[r.model]) map[r.model] = { model: r.model, totalTokens: 0, totalCost: 0, cachedInput: 0, uncachedInput: 0, outputTokens: 0, requestCount: 0, dayCount: 0, days: {} };
      var m = map[r.model];
      m.cachedInput += r.cachedInputTokens || 0;
      m.uncachedInput += r.uncachedInputTokens || 0;
      m.outputTokens += r.outputTokens || 0;
      m.totalCost += r.costUsd || 0;
      m.requestCount += r.requestCount || 0;
      if (!m.days[r.date]) { m.days[r.date] = true; m.dayCount++; }
    });
    var result = [];
    for (var k in map) {
      var m = map[k];
      m.totalTokens = m.cachedInput + m.uncachedInput + m.outputTokens;
      m.inputTokens = m.cachedInput + m.uncachedInput;
      m.cacheRate = m.inputTokens > 0 ? m.cachedInput / m.inputTokens * 100 : 0;
      m.ioRatio = m.outputTokens > 0 ? m.inputTokens / m.outputTokens : 0;
      m.tokensPerDollar = m.totalCost > 0 ? m.totalTokens / m.totalCost : 0;
      m.costPerMTokens = m.totalTokens > 0 ? m.totalCost / m.totalTokens * 1000000 : 0;
      m.avgTokensPerCall = m.requestCount > 0 ? m.totalTokens / m.requestCount : 0;
      m.avgCostPerCall = m.requestCount > 0 ? m.totalCost / m.requestCount : 0;
      result.push(m);
    }
    result.sort(function(a, b) { return b.totalCost - a.totalCost; });
    return result;
  }

  function getRecordTokenTotal(r) {
    return (r.cachedInputTokens || 0) + (r.uncachedInputTokens || 0) + (r.outputTokens || 0);
  }

  function getRecordQuality(r) {
    var hasToken = getRecordTokenTotal(r) > 0;
    var hasCost = (r.costUsd || 0) > 0;
    var validModel = isValidDeepSeekUsageModel(r.model);
    var future = isFutureDate(r.date);
    if (!validModel) return { key: 'invalid-model', label: '无效模型', level: 'bad', tokenCaptured: hasToken, costCaptured: hasCost };
    if (future) return { key: 'future-date', label: '未来日期', level: 'bad', tokenCaptured: hasToken, costCaptured: hasCost };
    if (!hasToken && !hasCost) return { key: 'empty', label: '空记录', level: 'bad', tokenCaptured: false, costCaptured: false };
    if (hasToken && hasCost) return { key: 'complete', label: '完整', level: 'good', tokenCaptured: true, costCaptured: true };
    if (hasToken && !hasCost) return { key: 'missing-cost', label: '缺费用', level: 'warn', tokenCaptured: true, costCaptured: false };
    return { key: 'missing-token', label: '缺Token', level: 'warn', tokenCaptured: false, costCaptured: true };
  }

  function getDataQualitySummary(records) {
    var summary = {
      total: records.length,
      complete: 0,
      missingCost: 0,
      missingToken: 0,
      empty: 0,
      invalid: 0,
      completeness: 0,
    };
    records.forEach(function(r) {
      var q = getRecordQuality(r);
      if (q.key === 'complete') summary.complete++;
      else if (q.key === 'missing-cost') summary.missingCost++;
      else if (q.key === 'missing-token') summary.missingToken++;
      else if (q.key === 'empty') summary.empty++;
      else summary.invalid++;
    });
    summary.completeness = summary.total > 0 ? summary.complete / summary.total * 100 : 0;
    return summary;
  }

  function buildDailySeries(days) {
    return (days || getReportDates(10)).map(function(date) {
      var records = dbGetRecords(date);
      var sum = calcDaySummary(records);
      return { date: date, records: records, sum: sum };
    });
  }

  function getTrendAnalysis(days) {
    var series = buildDailySeries(days);
    var nonEmpty = series.filter(function(item) { return item.sum.totalTokens > 0 || item.sum.totalCost > 0; });
    var recent = series.slice(0, 7);
    var avgCost = recent.length ? recent.reduce(function(total, item) { return total + item.sum.totalCost * 7.2; }, 0) / recent.length : 0;
    var avgTokens = recent.length ? recent.reduce(function(total, item) { return total + item.sum.totalTokens; }, 0) / recent.length : 0;
    var maxCostDay = nonEmpty.slice().sort(function(a, b) { return b.sum.totalCost - a.sum.totalCost; })[0] || null;
    var cacheDays = nonEmpty.filter(function(item) { return item.sum.inputTokens > 0; });
    var minCacheDay = cacheDays.slice().sort(function(a, b) { return a.sum.cacheRate - b.sum.cacheRate; })[0] || null;
    var latest = series[0] ? series[0].sum.totalCost * 7.2 : 0;
    var previous = series[1] ? series[1].sum.totalCost * 7.2 : 0;
    var costDeltaPct = previous > 0 ? (latest - previous) / previous * 100 : 0;
    return {
      series: series,
      avgCost: avgCost,
      avgTokens: avgTokens,
      maxCostDay: maxCostDay,
      minCacheDay: minCacheDay,
      costDeltaPct: costDeltaPct,
    };
  }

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

  function getChartPath(points) {
    return points.map(function(p, index) {
      return (index === 0 ? 'M' : 'L') + p.x.toFixed(1) + ' ' + p.y.toFixed(1);
    }).join(' ');
  }

  function renderMiniTrendChart(title, subtitle, series, valueKey, formatter, color, shouldAnimate, emptyText, summaryValue) {
    var mode = state.trendChartMode === 'bar' ? 'bar' : 'line';
    var width = 320;
    var height = 96;
    var pad = { left: 8, right: 8, top: 10, bottom: 18 };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    var maxVal = Math.max.apply(null, series.map(function(item) { return item[valueKey] || 0; }).concat([1]));
    var hasValues = series.some(function(item) { return (item[valueKey] || 0) > 0; });
    var step = series.length > 1 ? plotW / (series.length - 1) : plotW;
    var points = series.map(function(item, index) {
      var value = item[valueKey] || 0;
      var x = pad.left + (series.length > 1 ? index * step : plotW / 2);
      var y = pad.top + plotH - (value / maxVal * plotH);
      return { x: x, y: y, value: value, item: item };
    });
    var last = points[points.length - 1] || { value: 0 };
    var mid = points[Math.floor(points.length / 2)] || last;
    var barW = Math.max(3, Math.min(10, plotW / Math.max(1, series.length) - 2));
    var bars = points.map(function(p, index) {
      var h = pad.top + plotH - p.y;
      return '<rect class="ds-chart-bar" x="' + (p.x - barW / 2).toFixed(1) + '" y="' + p.y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2" style="--i:' + index + '"></rect>';
    }).join('');
    var dots = points.map(function(p, index) {
      if (index !== 0 && index !== points.length - 1 && index !== Math.floor(points.length / 2)) return '';
      return '<circle class="ds-chart-dot" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="2.5"></circle>';
    }).join('');
    var xLabels = series.length
      ? '<text x="' + pad.left + '" y="91">' + escapeHtml(series[0].label) + '</text>' +
        '<text x="' + mid.x.toFixed(1) + '" y="91" text-anchor="middle">' + escapeHtml(mid.item.label) + '</text>' +
        '<text x="' + (width - pad.right) + '" y="91" text-anchor="end">' + escapeHtml(series[series.length - 1].label) + '</text>'
      : '';
    var chartBody = !hasValues
      ? '<text class="ds-chart-empty-text" x="' + (width / 2) + '" y="' + (pad.top + plotH / 2 + 4) + '" text-anchor="middle">' + escapeHtml(emptyText || '暂无真实数据') + '</text>'
      : mode === 'bar'
      ? '<g class="ds-chart-bars">' + bars + '</g>'
      : '<path class="ds-chart-line" d="' + getChartPath(points) + '"></path>' + dots;
    return '<div class="ds-section ds-chart-section ' + (shouldAnimate ? 'ds-chart-animate' : 'ds-chart-static') + '" style="--chart-color:' + color + '">' +
      '<div class="ds-chart-head">' +
        '<div><h4 class="ds-section-title">' + title + '</h4><span>' + subtitle + '</span></div>' +
        '<b>' + (summaryValue != null ? escapeHtml(formatter(summaryValue || 0)) : (hasValues ? escapeHtml(formatter(last.value || 0)) : '--')) + '</b>' +
      '</div>' +
      '<svg class="ds-mini-chart" viewBox="0 0 ' + width + ' ' + height + '" role="img">' +
        '<line class="ds-chart-grid" x1="' + pad.left + '" y1="' + (pad.top + plotH) + '" x2="' + (width - pad.right) + '" y2="' + (pad.top + plotH) + '"></line>' +
        '<line class="ds-chart-grid" x1="' + pad.left + '" y1="' + (pad.top + plotH / 2) + '" x2="' + (width - pad.right) + '" y2="' + (pad.top + plotH / 2) + '"></line>' +
        chartBody +
        '<g class="ds-chart-labels">' + xLabels + '</g>' +
      '</svg>' +
    '</div>';
  }

  function getModelDecision(m, allSum) {
    var costShare = allSum.totalCost > 0 ? m.totalCost / allSum.totalCost * 100 : 0;
    var tokenShare = allSum.totalTokens > 0 ? m.totalTokens / allSum.totalTokens * 100 : 0;
    var score = 100;
    if (m.cacheRate < 50) score -= 30;
    else if (m.cacheRate < 80) score -= 12;
    if (m.costPerMTokens > 0.02) score -= 20;
    if (costShare > tokenShare + 20) score -= 15;
    score = Math.max(0, Math.min(100, Math.round(score)));
    var level = score >= 80 ? 'good' : (score >= 60 ? 'warn' : 'bad');
    var advice = '当前效率健康。';
    if (m.cacheRate < 80) advice = '缓存命中率偏低，建议复查 prompt 是否稳定、上下文是否可复用。';
    if (costShare > 70) advice = '该模型贡献主要费用，建议重点关注调用量与费用趋势。';
    if (m.totalCost <= 0 && m.totalTokens > 0) advice = '已有 Token 但缺费用，请补采消费金额 tooltip。';
    return { score: score, level: level, advice: advice, costShare: costShare, tokenShare: tokenShare };
  }

  function getAnalysisSettings() {
    var db = dbLoad();
    db.settings = db.settings || {};
    db.settings.analysis = Object.assign({
      monthlyBudgetCNY: 100,
      dailyWarnCNY: 10,
      cacheWarnRate: 80,
    }, db.settings.analysis || {});
    return db.settings.analysis;
  }

  function getBudgetForecast(records, liveMonthlyCostCNY) {
    var info = getUsageMonthInfo();
    var monthRecords = records || dbGetMonthRecords();
    var monthCostCNY = liveMonthlyCostCNY != null ? liveMonthlyCostCNY : calcPeriodSummary(monthRecords).totalCost * 7.2;
    var elapsedDays = Math.max(1, Math.min(info.maxDay, Number(getTodayDate().slice(8, 10))));
    var forecastCNY = monthCostCNY / elapsedDays * info.daysInMonth;
    var remainingCNY = Math.max(0, forecastCNY - monthCostCNY);
    var usedPct = forecastCNY > 0 ? monthCostCNY / forecastCNY * 100 : 0;
    return {
      budgetCNY: forecastCNY,
      monthCostCNY: monthCostCNY,
      forecastCNY: forecastCNY,
      remainingCNY: remainingCNY,
      budgetPct: usedPct,
      elapsedDays: elapsedDays,
      daysInMonth: info.daysInMonth,
    };
  }

  function buildAnalysisSummary(records, liveMonthlyCostCNY) {
    records = records || dbGetMonthRecords();
    var period = calcPeriodSummary(records);
    var models = calcModelSummary(records).filter(function(m) { return m.totalTokens > 0 || m.totalCost > 0; });
    var quality = getDataQualitySummary(records);
    var trend = getTrendAnalysis(getReportDates(10));
    var forecast = getBudgetForecast(records, liveMonthlyCostCNY);
    var topModel = models.slice().sort(function(a, b) { return b.totalCost - a.totalCost; })[0] || models[0] || null;
    var lines = [];
    lines.push('本月已消费 ' + fmtCostCNY(forecast.monthCostCNY) + '，按当前节奏预计本月需要 ' + fmtCostCNY(forecast.forecastCNY) + '。');
    if (topModel) {
      var share = period.totalCost > 0 ? topModel.totalCost / period.totalCost * 100 : 0;
      lines.push('主要成本来自 ' + getModelAlias(topModel.model) + '，约占 ' + fmtPct(share) + '。');
    }
    if (trend.maxCostDay) lines.push('最高消费日是 ' + fmtDate(trend.maxCostDay.date) + '，费用 ' + fmtCostCNY(trend.maxCostDay.sum.totalCost * 7.2) + '。');
    if (trend.minCacheDay) lines.push('最低缓存命中率出现在 ' + fmtDate(trend.minCacheDay.date) + '，为 ' + fmtPct(trend.minCacheDay.sum.cacheRate) + '。');
    if (quality.total > 0) lines.push('当前数据完整度 ' + fmtPct(quality.completeness) + '，缺费用 ' + quality.missingCost + ' 条，缺 Token ' + quality.missingToken + ' 条。');
    return lines;
  }

  function renderAnalysisSummary(records, liveMonthlyCostCNY) {
    var lines = buildAnalysisSummary(records, liveMonthlyCostCNY);
    if (!lines.length) return '';
    return '<div class="ds-section ds-analysis-summary"><h4 class="ds-section-title">🧭 分析摘要</h4>' +
      lines.map(function(line) { return '<p>' + escapeHtml(line) + '</p>'; }).join('') +
    '</div>';
  }

  /** 导出 JSON */
  function exportJSON() { return JSON.stringify(dbLoad(), null, 2); }

  /** 导入 JSON */
  function importJSON(jsonStr) {
    try {
      var data = JSON.parse(jsonStr);
      if (!data.records || !Array.isArray(data.records)) return { ok: false, msg: '格式错误：缺少 records 字段' };
      data.version = 2;
      if (!data.settings) data.settings = { models: {}, prices: {} };
      dbSave(data);
      return { ok: true, count: data.records.length };
    } catch (e) { return { ok: false, msg: e.message }; }
  }

  /** 导出 CSV */
  function exportCSV() {
    var db = dbLoad();
    var header = 'date,model,cachedInputTokens,uncachedInputTokens,outputTokens,costUsd,requestCount,capturedAt';
    var rows = db.records.map(function(r) { return r.date + ',' + r.model + ',' + r.cachedInputTokens + ',' + r.uncachedInputTokens + ',' + r.outputTokens + ',' + (r.costUsd || 0) + ',' + (r.requestCount || 0) + ',' + r.capturedAt; });
    return header + '\n' + rows.join('\n');
  }

  /** 格式化工具 */
  function fmtTokens(n) { if (!n || n <= 0) return '--'; if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M'; if (n >= 1000) return (n / 1000).toFixed(1) + 'K'; return n.toString(); }
  function fmtTokensDense(n) {
    if (!n || n <= 0) return '--';
    if (n >= 1000000000) return (n / 1000000000).toFixed(n >= 10000000000 ? 1 : 2) + 'B';
    return fmtTokens(n);
  }
  function fmtCost(n) { if (n === undefined || n === null) return '--'; if (n === 0) return '$0'; return '$' + n.toFixed(n < 0.001 ? 6 : 4); }
  function fmtCostCNY(n) { if (n === undefined || n === null) return '--'; if (n === 0) return '¥0'; return '¥' + n.toFixed(n < 0.01 ? 4 : 2); }
  function fmtDate(dateStr) { return dateStr ? dateStr.slice(5) : '--'; }
  function fmtPct(n) { if (n === undefined || n === null) return '--'; return n.toFixed(1) + '%'; }
  function fmtRate(n) { if (n === undefined || n === null || n <= 0) return '--'; if (n > 100) return n.toFixed(1) + ':1'; return n.toFixed(1) + ':1'; }
  function cacheColor(rate) { if (rate >= 80) return '#10b981'; if (rate >= 50) return '#f59e0b'; return '#ef4444'; }
  function escapeHtml(text) {
    return String(text || '').replace(/[&<>"']/g, function(ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  // ============================================================
  // 标签页渲染函数
  // ============================================================

  /** 总览页 — 核心指标 + 模型占比 */
  function renderTabOverview() {
    var container = document.getElementById('tab-overview-content');
    if (!container) return;
    var records = dbGetRecords();
    var live = state.lastData || null;
    if (records.length === 0) {
      var liveModels = live ? (live.modelTokens || live.monthly?.modelTokens || {}) : {};
      if (!live || !live.monthlyTokens && !live.monthly?.totalTokens && Object.keys(liveModels).length === 0) {
        container.innerHTML = '<div class="ds-no-data">暂无数据，悬停图表自动捕获</div>';
        return;
      }

      var liveMonthlyTokens = live.monthly?.totalTokens || live.monthlyTokens || live.totalTokens || 0;
      var liveMonthlyCost = live.monthly?.totalCost || live.monthlyCost || live.totalCost || 0;
      var liveTokensPerYuan = liveMonthlyCost > 0 ? Math.round(liveMonthlyTokens / liveMonthlyCost) : 0;
      var liveForecast = getBudgetForecast([], liveMonthlyCost);
      var htmlLive = '<div class="ds-metrics-grid">' +
        metricCard('本月 Token', fmtTokens(liveMonthlyTokens), '') +
        metricCard('本月消费', liveMonthlyCost > 0 ? fmtCostCNY(liveMonthlyCost) : '--', '') +
        metricCard('每元 Token量', liveTokensPerYuan > 0 ? fmtTokens(liveTokensPerYuan) : '--', '') +
        metricCard('使用模型数', Object.keys(liveModels).length + ' 个', '') +
        '</div>';

      htmlLive += renderOverviewFocusBlock(live);
      htmlLive += renderBudgetBlock(liveForecast);
      htmlLive += renderAnalysisSummary(dbGetMonthRecords(), liveMonthlyCost);
      container.innerHTML = htmlLive;
      return;
    }

    var monthRec = dbGetMonthRecords();
    var monthSum = monthRec.length > 0 ? calcPeriodSummary(monthRec) : calcPeriodSummary(records);
    var modelSum = calcModelSummary(monthRec.length > 0 ? monthRec : records).filter(function(m) {
      return m.totalTokens > 0 || m.totalCost > 0 || m.requestCount > 0;
    });
    var totalTokens = monthSum.totalTokens || 0;
    var totalCostCNY = monthSum.totalCost * 7.2;
    var tokensPerYuan = totalCostCNY > 0 ? Math.round(totalTokens / totalCostCNY) : 0;
    var forecast = getBudgetForecast(monthRec, totalCostCNY);

    var html = '<div class="ds-metrics-grid">' +
      metricCard('本月 Token', fmtTokens(totalTokens), '') +
      metricCard('本月消费', totalCostCNY > 0 ? fmtCostCNY(totalCostCNY) : '--', '') +
      metricCard('每元 Token量', tokensPerYuan > 0 ? fmtTokens(tokensPerYuan) : '--', '') +
      metricCard('使用模型数', modelSum.length + ' 个', '') +
      '</div>';

    html += renderOverviewFocusBlock(live);
    html += renderBudgetBlock(forecast);
    html += renderAnalysisSummary(monthRec, totalCostCNY);

    container.innerHTML = html;
  }

  function metricCard(label, value, sub, color) {
    var vStyle = color ? ' style="color:' + color + '"' : '';
    var subHtml = sub ? '<div class="ds-metric-sub">' + sub + '</div>' : '';
    return '<div class="ds-metric-card"><div class="ds-metric-label">' + label + '</div><div class="ds-metric-value"' + vStyle + '>' + value + '</div>' + subHtml + '</div>';
  }

  function renderBudgetBlock(forecast) {
    if (!forecast) return '';
    var pct = Math.max(0, Math.min(100, forecast.budgetPct || 0));
    var color = forecast.budgetPct >= 90 ? '#ef4444' : (forecast.budgetPct >= 70 ? '#f59e0b' : '#10b981');
    return '<div class="ds-section ds-budget-section"><h4 class="ds-section-title">💰 预算与预测</h4>' +
      '<div class="ds-budget-row"><span>预计本月额度</span><b>' + fmtCostCNY(forecast.forecastCNY) + '</b></div>' +
      '<div class="ds-budget-row"><span>已使用</span><b>' + fmtCostCNY(forecast.monthCostCNY) + '</b></div>' +
      '<div class="ds-budget-row"><span>预计剩余</span><b>' + fmtCostCNY(forecast.remainingCNY) + '</b></div>' +
      '<div class="ds-budget-bar"><i style="width:' + pct.toFixed(1) + '%;background:' + color + '"></i></div>' +
      '<div class="ds-budget-foot"><span>已用 ' + fmtPct(forecast.budgetPct) + '</span><span>按 ' + forecast.elapsedDays + '/' + forecast.daysInMonth + ' 天估算</span></div>' +
    '</div>';
  }

  function getOverviewFocusData(rawData) {
    var today = getTodayDate();
    var todayRecords = dbGetRecords(today);
    var todayHasData = todayRecords.some(function(r) {
      return getRecordTokenTotal(r) > 0 || (r.costUsd || 0) > 0;
    });
    if (todayHasData) {
      var todaySum = calcDaySummary(todayRecords);
      return {
        date: today,
        label: '今天存档',
        totalTokens: todaySum.totalTokens,
        cachedInput: todaySum.cachedInput,
        cacheRate: todaySum.cacheRate,
      };
    }

    var latestDate = dbGetDates().find(function(date) {
      return dbGetRecords(date).some(function(r) {
        return getRecordTokenTotal(r) > 0 || (r.costUsd || 0) > 0;
      });
    });
    if (latestDate) {
      var latestSum = calcDaySummary(dbGetRecords(latestDate));
      return {
        date: latestDate,
        label: '最近存档日',
        totalTokens: latestSum.totalTokens,
        cachedInput: latestSum.cachedInput,
        cacheRate: latestSum.cacheRate,
      };
    }

    var hover = state.lastHoverData;
    if (hover && hover.date && hasTooltipTokenData(hover)) {
      var hoverInput = (hover.cachedInput || 0) + (hover.uncachedInput || 0);
      return {
        date: hover.date,
        label: '选择日',
        totalTokens: hover.totalTokens || hoverInput + (hover.outputTokens || 0),
        cachedInput: hover.cachedInput || 0,
        cacheRate: hoverInput > 0 ? (hover.cachedInput || 0) / hoverInput * 100 : 0,
      };
    }

    if (rawData && rawData.hasDailyData) {
      var inputTokens = (rawData.cachedInput || 0) + (rawData.uncachedInput || 0);
      return {
        date: rawData.date || '--',
        label: '页面当前日',
        totalTokens: rawData.dailyTokens || 0,
        cachedInput: rawData.cachedInput || 0,
        cacheRate: inputTokens > 0 ? (rawData.cachedInput || 0) / inputTokens * 100 : 0,
      };
    }
    return null;
  }

  function renderOverviewFocusBlock(rawData) {
    var focus = getOverviewFocusData(rawData);
    if (!focus) return '';
    return '<div class="ds-section ds-overview-focus"><h4 class="ds-section-title">📅 当前展示日 <span class="ds-section-subtitle">' + escapeHtml(focus.label) + '</span></h4>' +
      '<div class="ds-metrics-grid">' +
        metricCard('日期', focus.date || '--', '') +
        metricCard('当日 Token', fmtTokens(focus.totalTokens), '') +
        metricCard('命中输入', fmtTokens(focus.cachedInput), '') +
        metricCard('缓存命中率', fmtPct(focus.cacheRate), '', cacheColor(focus.cacheRate)) +
      '</div></div>';
  }

  function renderFastOverview(rawData) {
    if (!rawData || rawData.totalTokens <= 0) return false;

    const loading = document.getElementById('ds-loading');
    const overviewTab = document.getElementById('tab-overview');
    const insights = document.getElementById('ds-insights-global');
    const container = document.getElementById('tab-overview-content');
    const lastUpdate = document.getElementById('last-update-time');
    if (!container) return false;

    const shouldOpenOverview = loading && loading.style.display !== 'none';
    if (loading) loading.style.display = 'none';
    if (overviewTab && shouldOpenOverview) overviewTab.style.display = '';
    if (insights) insights.style.display = 'none';
    if (shouldOpenOverview || !document.querySelector('.ds-tab-active')) switchTab('overview');
    if (lastUpdate) lastUpdate.textContent = new Date().toLocaleTimeString('zh-CN');

    const monthly = rawData.monthly || {};
    const modelTokens = rawData.modelTokens || monthly.modelTokens || {};
    const modelRequests = rawData.modelRequests || monthly.modelRequests || {};
    const totalTokens = monthly.totalTokens || rawData.totalTokens || 0;
    const totalCost = monthly.totalCost || rawData.totalCost || 0;
    const tokensPerYuan = totalCost > 0 ? Math.round(totalTokens / totalCost) : 0;
    const modelCount = Object.keys(modelTokens).length;
    const forecast = getBudgetForecast(dbGetMonthRecords(), totalCost);

    let html = '<div class="ds-metrics-grid">' +
      metricCard('本月 Token', fmtTokens(totalTokens), '') +
      metricCard('本月消费', totalCost > 0 ? fmtCostCNY(totalCost) : '--', '') +
      metricCard('每元 Token量', tokensPerYuan > 0 ? fmtTokens(tokensPerYuan) : '--', '') +
      metricCard('使用模型数', modelCount + ' 个', '') +
      '</div>';

    html += renderOverviewFocusBlock(rawData);
    html += renderBudgetBlock(forecast);
    html += renderAnalysisSummary(dbGetMonthRecords(), totalCost);

    container.innerHTML = html;
    return true;
  }

  function getMonthSummaryDate() {
    if (state.dateRange.year && state.dateRange.month && state.totalDays) {
      return (
        state.dateRange.year +
        '-' +
        String(state.dateRange.month).padStart(2, '0') +
        '-' +
        String(state.totalDays).padStart(2, '0')
      );
    }
    var d = new Date();
    var last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(last).padStart(2, '0');
  }

  function syncMonthlySummaryRecords(rawData) {
    // 3.1.2 起不再把整月汇总伪装成月末每日记录。
    // 旧逻辑会生成 06-30 这类未来日期，并把 deepseek-v4 基础模型混入统计。
    return;
  }

  function getReadDiagnostics() {
    const text = getPageVisibleText();
    const modelNames = Array.from(document.querySelectorAll('span.ds-text--monospace'))
      .map((el) => normalizeText(el.textContent))
      .filter((name) => /^deepseek-/i.test(name));
    const charts = document.querySelectorAll('div[_echarts_instance_]').length;
    const rows = Array.from(document.querySelectorAll('div.ds-flex[style*="baseline"]'))
      .map((el) => normalizeText(el.textContent))
      .filter(Boolean)
      .slice(0, 8);
    return {
      textLength: text.length,
      modelNames: modelNames,
      chartCount: charts,
      rows: rows,
      excerpt: text.slice(0, 180),
    };
  }

  function updateLoadingDiagnostics(message) {
    const loading = document.getElementById('ds-loading');
    if (!loading || loading.style.display === 'none') return;
    const diag = getReadDiagnostics();
    loading.innerHTML = `
      <div class="ds-loading-spinner"></div>
      <span>${escapeHtml(message || '正在分析页面数据...')}</span>
      <div class="ds-empty-hint" style="max-width:300px;line-height:1.5;text-align:left">
        模型: ${diag.modelNames.length ? escapeHtml(diag.modelNames.join(', ')) : '0'}<br>
        图表: ${diag.chartCount} / 文本: ${diag.textLength} 字<br>
        行: ${escapeHtml(diag.rows.join(' | ') || '--')}
      </div>
    `;
  }

  /** 每日页 — 日期选择 + 模型明细 */
  function renderTabDaily() {
    var container = document.getElementById('tab-daily-content');
    if (!container) return;
    var dates = getReportDates();
    var recorded = {};
    dbGetDates().forEach(function(d) { recorded[d] = true; });
    if (dates.length === 0) { container.innerHTML = '<div class="ds-no-data">暂无数据</div>'; return; }
    var date = state.dailySelectedDate && dates.indexOf(state.dailySelectedDate) >= 0 ? state.dailySelectedDate : (dates.find(function(d) { return recorded[d]; }) || dates[0]);
    state.dailySelectedDate = date;
    var records = dbGetRecords(date);
    var daySum = calcDaySummary(records);
    var modelSum = calcModelSummary(records);

    var html = '<div class="ds-daily-controls">' +
      '<button type="button" id="daily-date-toggle" class="ds-date-picker-btn">' +
        '<span>' + escapeHtml(date) + '</span><span class="ds-date-picker-caret">' + (state.dailyCalendarOpen ? '▲' : '▼') + '</span>' +
      '</button>';
    if (state.dailyCalendarOpen) {
      html += '<div class="ds-date-calendar">';
      dates.slice().reverse().forEach(function(d) {
        var cls = 'ds-date-day' + (d === date ? ' ds-date-day-active' : '') + (!recorded[d] ? ' ds-date-day-empty' : '');
        html += '<button type="button" class="' + cls + '" data-date="' + d + '">' +
          '<span>' + d.slice(8, 10) + '</span>' +
          (recorded[d] ? '<small>有数据</small>' : '<small>0</small>') +
        '</button>';
      });
      html += '</div>';
    }
    html += '</div>';

    // 汇总指标
    html += '<div class="ds-metrics-grid ds-daily-metrics">' +
      metricCard('消费', fmtCostCNY(daySum.totalCost * 7.2), '') +
      metricCard('Token', fmtTokensDense(daySum.totalTokens), '') +
      metricCard('模型', modelSum.length + ' 个', '') +
      metricCard('缓存命中率', fmtPct(daySum.cacheRate), '', cacheColor(daySum.cacheRate)) +
    '</div>';

    var prevDate = shiftDate(date, -1);
    var prevRecords = prevDate ? dbGetRecords(prevDate) : [];
    var prevSum = calcDaySummary(prevRecords);
    var todayCostCNY = daySum.totalCost * 7.2;
    var prevCostCNY = prevSum.totalCost * 7.2;
    var deltaCNY = todayCostCNY - prevCostCNY;
    var deltaPct = prevCostCNY > 0 ? deltaCNY / prevCostCNY * 100 : 0;
    var deltaTokens = daySum.totalTokens - prevSum.totalTokens;
    var deltaTokenPct = prevSum.totalTokens > 0 ? deltaTokens / prevSum.totalTokens * 100 : 0;
    var compareText = prevRecords.length === 0
      ? '前一日暂无费用数据'
      : (deltaCNY > 0 ? '花费变高，较前一日增加 ' : (deltaCNY < 0 ? '花费变低，较前一日降低 ' : '花费持平，较前一日持平 ')) +
        fmtCostCNY(Math.abs(deltaCNY)) +
        (prevCostCNY > 0 ? '（' + (deltaCNY > 0 ? '+' : deltaCNY < 0 ? '-' : '') + Math.abs(deltaPct).toFixed(1) + '%）' : '');
    var tokenCompareText = prevRecords.length === 0
      ? '前一日暂无 Token 数据'
      : (deltaTokens > 0 ? 'Token 变高，较前一日增加 ' : (deltaTokens < 0 ? 'Token 变低，较前一日降低 ' : 'Token 持平，较前一日持平 ')) +
        fmtTokensDense(Math.abs(deltaTokens)) +
        (prevSum.totalTokens > 0 ? '（' + (deltaTokens > 0 ? '+' : deltaTokens < 0 ? '-' : '') + Math.abs(deltaTokenPct).toFixed(1) + '%）' : '');
    html += '<div class="ds-section ds-daily-compare"><h4 class="ds-section-title">📊 较前一日</h4>' +
      '<div class="ds-compare-lines">' +
        '<div><b>费用</b><span>' + escapeHtml(compareText) + '</span></div>' +
        '<div><b>Token</b><span>' + escapeHtml(tokenCompareText) + '</span></div>' +
      '</div></div>';

    // 模型明细表
    html += '<div class="ds-section"><h4 class="ds-section-title">📋 模型明细</h4>';
    if (modelSum.length === 0) {
      html += '<div class="ds-no-data">该日期暂无模型明细</div>';
    } else {
      html += '<div class="ds-daily-model-list">';
      modelSum.forEach(function(m) {
        var alias = getModelAlias(m.model);
        var pct = daySum.totalTokens > 0 ? (m.totalTokens / daySum.totalTokens * 100).toFixed(1) : '0.0';
        html += '<div class="ds-daily-model-card">' +
          '<div class="ds-daily-model-head"><strong>' + escapeHtml(alias) + '</strong><span>' + fmtTokens(m.totalTokens) + '</span></div>' +
          '<div class="ds-daily-model-grid">' +
            '<span><b>命中</b>' + fmtTokens(m.cachedInput) + '</span>' +
            '<span><b>未命中</b>' + fmtTokens(m.uncachedInput) + '</span>' +
            '<span><b>输出</b>' + fmtTokens(m.outputTokens) + '</span>' +
            '<span><b>费用</b>' + fmtCostCNY(m.totalCost * 7.2) + '</span>' +
            '<span><b>缓存命中率</b><em style="color:' + cacheColor(m.cacheRate) + '">' + fmtPct(m.cacheRate) + '</em></span>' +
            '<span><b>占比</b>' + pct + '%</span>' +
          '</div></div>';
      });
      html += '</div>';
    }
    html += '</div>';

    container.innerHTML = html;
    var toggle = document.getElementById('daily-date-toggle');
    if (toggle) {
      toggle.addEventListener('click', function() {
        state.dailyCalendarOpen = !state.dailyCalendarOpen;
        renderTabDaily();
      });
    }
    container.querySelectorAll('.ds-date-day').forEach(function(btn) {
      btn.addEventListener('click', function() {
        state.dailySelectedDate = btn.dataset.date;
        state.dailyCalendarOpen = false;
        renderTabDaily();
      });
    });
  }

  /** 模型页 — 模型对比分析 */
  function renderTabModel() {
    var container = document.getElementById('tab-model-content');
    if (!container) return;
    var records = dbGetRecords();
    if (records.length === 0) { container.innerHTML = '<div class="ds-no-data">暂无数据</div>'; return; }
    var modelSum = calcModelSummary(records).filter(function(m) { return m.totalTokens > 0 || m.totalCost > 0 || m.requestCount > 0; });
    var allSum = calcPeriodSummary(records);
    var db = dbLoad();

    var html = '<div class="ds-model-summary-list">';
    modelSum.forEach(function(m) {
      var alias = db.settings.models[m.model]?.alias || getModelAlias(m.model);
      var color = db.settings.models[m.model]?.color || '#667eea';
      var pct = allSum.totalCost > 0 ? (m.totalCost / allSum.totalCost * 100).toFixed(1) : 0;
      var decision = getModelDecision(m, allSum);
      html += '<div class="ds-model-summary-card">' +
        '<div class="ds-model-summary-head"><strong style="color:' + color + '">' + escapeHtml(alias) + '</strong><span>' + pct + '%</span></div>' +
        '<div class="ds-model-summary-grid">' +
          '<span><b>总费用</b>' + fmtCostCNY(m.totalCost * 7.2) + '</span>' +
          '<span><b>总Token</b>' + fmtTokens(m.totalTokens) + '</span>' +
          '<span><b>调用</b>' + (m.requestCount > 0 ? m.requestCount : '--') + '</span>' +
          '<span><b>缓存命中率</b><em style="color:' + cacheColor(m.cacheRate) + '">' + fmtPct(m.cacheRate) + '</em></span>' +
          '<span><b>¥/M tok</b>' + fmtCost(m.costPerMTokens) + '</span>' +
          '<span><b>效率分</b><em class="ds-quality-' + decision.level + '">' + decision.score + '</em></span>' +
        '</div><div class="ds-model-advice">' + escapeHtml(decision.advice) + '</div></div>';
    });
    html += '</div>';

    // 效率对比
    if (modelSum.length >= 2) {
      html += '<div class="ds-section"><h4 class="ds-section-title">📊 模型效率对比</h4>';
      modelSum.forEach(function(m) {
        var alias = db.settings.models[m.model]?.alias || getModelAlias(m.model);
        var color = db.settings.models[m.model]?.color || '#667eea';
        html += '<div class="ds-eff-row"><div class="ds-eff-name" style="color:' + color + '">' + alias + '</div>' +
          '<div class="ds-eff-stats">' +
            '<span class="ds-eff-stat">Token: ' + fmtTokens(m.totalTokens) + '</span>' +
            '<span class="ds-eff-stat">费用: ' + fmtCostCNY(m.totalCost * 7.2) + '</span>' +
            '<span class="ds-eff-stat">' + fmtCost(m.costPerMTokens) + '/M tok</span>' +
            '<span class="ds-eff-stat">缓存命中率: ' + fmtPct(m.cacheRate) + '</span>' +
            '<span class="ds-eff-stat">I/O: ' + fmtRate(m.ioRatio) + '</span>' +
          '</div></div>';
      });
      html += '</div>';
    }

    container.innerHTML = html;
  }

  /** 趋势页 — 简单文本趋势 */
  function renderTabTrend() {
    var container = document.getElementById('tab-trend-content');
    if (!container) return;
    var records = dbGetRecords();
    var dates = getReportDates(10);
    var db = dbLoad();
    var trend = getTrendAnalysis(dates);
    var chartSeries = getMonthChartSeries();
    var monthly = state.lastData && state.lastData.monthly ? state.lastData.monthly : state.monthlyTotals;
    var monthlyModelTokens = (monthly && monthly.modelTokens) || {};
    var monthlyTokenTotal = (monthlyModelTokens['deepseek-v4-pro'] || 0) + (monthlyModelTokens['deepseek-v4-flash'] || 0);
    if (monthlyTokenTotal <= 0) monthlyTokenTotal = chartSeries.reduce(function(total, item) { return total + (item.tokens || 0); }, 0);
    var monthlyCostTotal = monthly && monthly.totalCost > 0
      ? monthly.totalCost
      : chartSeries.reduce(function(total, item) { return total + (item.costCNY || 0); }, 0);
    var chartMode = state.trendChartMode === 'bar' ? 'bar' : 'line';
    var shouldAnimateCharts = !state.trendChartAnimatedModes[chartMode];
    state.trendChartAnimatedModes[chartMode] = true;

    var html = '<div class="ds-trend-toolbar">' +
      '<span>当月走势</span>' +
      '<button class="ds-chart-toggle" id="ds-trend-chart-toggle">' + (state.trendChartMode === 'bar' ? '切换折线图' : '切换柱状图') + '</button>' +
    '</div>';
    html += '<div class="ds-trend-charts">';
    html += renderMiniTrendChart('当月 Token 使用量', 'V4 Pro + V4 Flash', chartSeries, 'tokens', fmtTokensDense, '#4facfe', shouldAnimateCharts, '暂无 Token 数据', monthlyTokenTotal);
    html += renderMiniTrendChart('当月每日费用', '本月总消费', chartSeries, 'costCNY', fmtCostCNY, '#10b981', shouldAnimateCharts, '原始数据暂无费用', monthlyCostTotal);
    html += '</div>';

    html += '<div class="ds-section"><h4 class="ds-section-title">📈 趋势诊断</h4>' +
      '<div class="ds-quality-grid ds-trend-summary">' +
        '<div><b>' + fmtCostCNY(trend.avgCost) + '</b><span>7日均费</span></div>' +
        '<div><b>' + fmtTokens(trend.avgTokens) + '</b><span>7日均Token</span></div>' +
        '<div><b>' + (trend.maxCostDay ? fmtDate(trend.maxCostDay.date) : '--') + '</b><span>最高消费日</span></div>' +
        '<div><b>' + (trend.minCacheDay ? fmtPct(trend.minCacheDay.sum.cacheRate) : '--') + '</b><span>最低命中率</span></div>' +
      '</div>' +
      '<div class="ds-trend-note">较前一日费用变化：' + (trend.costDeltaPct === 0 ? '持平' : (trend.costDeltaPct > 0 ? '+' : '') + trend.costDeltaPct.toFixed(1) + '%') + '</div>' +
    '</div>';
    html += '<div class="ds-section"><h4 class="ds-section-title">📈 每日趋势（最近 ' + Math.min(dates.length, 10) + ' 天）</h4>';
    html += '<div class="ds-trend-table">';
    trend.series.forEach(function(item) {
      var date = item.date;
      var recs = item.records;
      var sum = item.sum;
      var models = recs
        .filter(function(r) { return (r.cachedInputTokens || 0) + (r.uncachedInputTokens || 0) + (r.outputTokens || 0) > 0 || (r.costUsd || 0) > 0; })
        .map(function(r) {
          var alias = db.settings.models[r.model]?.alias || getModelAlias(r.model);
          return '<span class="ds-trend-model"><b>' + escapeHtml(alias) + '</b><em>' + fmtTokens((r.cachedInputTokens || 0) + (r.uncachedInputTokens || 0) + (r.outputTokens || 0)) + '</em><small>' + fmtPct(calcRecordDerived(r).cacheRate) + '</small></span>';
        }).join('');
      if (!models) models = '<span class="ds-trend-empty">无数据</span>';
      html += '<div class="ds-trend-row"><span class="ds-hist-date">' + fmtDate(date) + '</span><span class="ds-hist-models">' + models + '</span><span class="ds-hist-cost">' + fmtCostCNY(sum.totalCost * 7.2) + '</span></div>';
    });
    html += '</div></div>';
    container.innerHTML = html;
    var toggle = document.getElementById('ds-trend-chart-toggle');
    if (toggle) {
      toggle.addEventListener('click', function() {
        state.trendChartMode = state.trendChartMode === 'bar' ? 'line' : 'bar';
        renderTabTrend();
      });
    }
  }

  /** 数据页 — 管理 + 导入/导出 */
  function renderTabData() {
    var container = document.getElementById('tab-data-content');
    if (!container) return;
    sanitizeStoredRecords();
    var rawTable = document.getElementById('ds-raw-data-table');
    var rawScrollTop = rawTable ? rawTable.scrollTop : 0;
    var panelBody = document.getElementById('ds-panel-body');
    var panelScrollTop = panelBody ? panelBody.scrollTop : 0;
    var db = dbLoad();
    var records = dbGetRecords();
    var modelCount = new Set(records.map(function(r) { return r.model; })).size;
    var html = '<div class="ds-data-actions">';

    // 统计
    html += '<div class="ds-section"><h4 class="ds-section-title">📊 数据概览</h4>' +
      '<div class="ds-data-summary-grid">' +
        '<div><span>记录数</span><b>' + records.length + ' 条</b></div>' +
        '<div><span>覆盖天数</span><b>' + dbGetDates().length + ' 天</b></div>' +
        '<div><span>模型</span><b>' + modelCount + ' 个</b></div>' +
      '</div>' +
    '</div>';

    // 数据表
    html += '<div class="ds-section"><h4 class="ds-section-title">📋 原始数据</h4>';
    html += '<div class="ds-raw-table" id="ds-raw-data-table">';
    html += '<div class="ds-raw-header"><span>日期</span><span>模型</span><span>Token</span><span>费用</span><span>质量</span></div>';

    // 按日期降序，同天按模型
    var sorted = records.slice().sort(function(a, b) { return b.date.localeCompare(a.date) || a.model.localeCompare(b.model); });
    sorted.slice(0, 100).forEach(function(r) {
      var alias = db.settings.models[r.model]?.alias || getModelAlias(r.model);
      var editable = isDayEditable(r.date);
      var totalTokens = (r.cachedInputTokens || 0) + (r.uncachedInputTokens || 0) + (r.outputTokens || 0);
      var q = getRecordQuality(r);
      html += '<div class="ds-raw-row">' +
        '<span>' + fmtDate(r.date) + '</span>' +
        '<span>' + escapeHtml(alias) + '</span>' +
        '<span>' + fmtTokens(totalTokens) + '</span>' +
        '<span>' + fmtCostCNY((r.costUsd || 0) * 7.2) + '</span>' +
        '<span class="ds-quality-' + q.level + '">' + q.label + '</span>' +
      '</div>';
    });
    if (records.length > 100) html += '<div class="ds-no-data">...共 ' + records.length + ' 条，仅显示最近 100 条</div>';
    html += '</div></div>';

    // 操作按钮
    html += '<div class="ds-section"><h4 class="ds-section-title">⚙️ 数据操作</h4>' +
      '<div class="ds-data-buttons">' +
        '<button class="ds-data-btn" onclick="var a=document.createElement(\'a\');a.href=\'data:text/json;charset=utf-8,\'+encodeURIComponent(exportJSON());a.download=\'deepseek-usage-\'+new Date().toISOString().slice(0,10)+\'.json\';a.click()">📥 导出 JSON</button>' +
        '<button class="ds-data-btn" onclick="var a=document.createElement(\'a\');a.href=\'data:text/csv;charset=utf-8,\'+encodeURIComponent(exportCSV());a.download=\'deepseek-usage-\'+new Date().toISOString().slice(0,10)+\'.csv\';a.click()">📥 导出 CSV</button>' +
        '<button class="ds-data-btn" id="ds-import-btn">📤 导入 JSON</button>' +
        '<button class="ds-data-btn ds-data-btn-danger" id="ds-clear-btn">🗑️ 清空数据</button>' +
      '</div>' +
    '</div>';

    container.innerHTML = html;
    rawTable = document.getElementById('ds-raw-data-table');
    if (rawTable) rawTable.scrollTop = rawScrollTop;
    if (panelBody) panelBody.scrollTop = panelScrollTop;

    // 绑定导入
    var importBtn = document.getElementById('ds-import-btn');
    if (importBtn && !importBtn._bound) {
      importBtn._bound = true;
      importBtn.addEventListener('click', function() {
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.onchange = function(e) {
          var reader = new FileReader();
          reader.onload = function(ev) {
            var result = importJSON(ev.target.result);
            if (result.ok) { alert('导入成功：' + result.count + ' 条记录'); renderTabData(); requestAnalysis(); }
            else { alert('导入失败：' + result.msg); }
          };
          reader.readAsText(e.target.files[0]);
        };
        input.click();
      });
    }

    // 绑定清空
    var clearBtn = document.getElementById('ds-clear-btn');
    if (clearBtn && !clearBtn._bound) {
      clearBtn._bound = true;
      clearBtn.addEventListener('click', function() {
        if (confirm('确认清空所有数据？此操作不可撤销。')) {
          dbSave({ version: 2, records: [], settings: dbLoad().settings });
          renderTabData();
          requestAnalysis();
        }
      });
    }
  }

  // ============================================================
  // capture 兼容层 — 从 tooltip 捕获数据写入原子记录
  // ============================================================

  function captureDailyData(tooltipData, modelName, chartType) {
    if (!tooltipData || !tooltipData.date) return;
    var date = tooltipData.date;
    if (!modelName && chartType === 'token') {
      modelName = findHoveredModelFromTooltipDate(date) || state.hoveredModel;
    }
    if (chartType === 'token' && modelName) {
      dbSaveRecord(date, modelName, {
        cachedInputTokens: tooltipData.cachedInput || 0,
        uncachedInputTokens: tooltipData.uncachedInput || 0,
        outputTokens: tooltipData.outputTokens || 0,
        requestCount: 0,
        tokenCaptured: true,
        source: 'token-tooltip',
      });
    }
    const hasModelCosts = tooltipData.modelCosts && Object.keys(tooltipData.modelCosts).length > 0;
    if ((chartType === 'cost' || hasModelCosts) && hasModelCosts) {
      const divisor = tooltipData.costCurrency === 'USD' ? 1 : 7.2;
      for (const [model, costCNY] of Object.entries(tooltipData.modelCosts)) {
        if (!isValidDeepSeekUsageModel(model)) continue;
        const costUsd = (costCNY || 0) / divisor;
        if (costUsd <= 0 && dbGetRecords(date, model).length === 0) continue;
        dbSaveRecord(date, model, { costUsd: costUsd, costCaptured: costUsd > 0, source: 'cost-tooltip' });
      }
      return;
    }
    // 没有逐模型费用时不做比例分摊，避免制造错误消费数据。
  }

  function findHoveredModelFromTooltipDate(date) {
    if (!date) return null;
    const tooltip = extractTooltipData();
    if (!tooltip || tooltip.date !== date) return null;
    const tipEls = queryAll(SELECTORS.tooltip);
    for (const tip of tipEls) {
      const text = normalizeText(tip.textContent || '');
      if (!text.includes(date)) continue;
      const chart = tip.closest('div[_echarts_instance_]');
      if (chart) {
        const model = findModelNameForChart(chart);
        if (model) return model;
      }
      let node = tip.parentElement;
      while (node && node !== document.body) {
        const chartInNode = node.querySelector && node.querySelector('div[_echarts_instance_]');
        if (chartInNode) {
          const model = findModelNameForChart(chartInNode);
          if (model) return model;
        }
        node = node.parentElement;
      }
    }
    return null;
  }

  // ============================================================
  // 分析主流程
  // ============================================================

  let analysisTimer = null;

  function requestAnalysis() {
    if (analysisTimer) clearTimeout(analysisTimer);
    analysisTimer = setTimeout(function() { performAnalysis(); }, 100);
  }

  async function performAnalysis() {
    if (state.isAnalyzing) return;
    state.isAnalyzing = true;
    var id = ++state.analysisId;
    try {
      var quick = extractFastPageData();
      if (quick && quick.totalTokens > 0) {
        state.lastData = quick;
        state.retryCount = 0;
        syncMonthlySummaryRecords(quick);
        renderFastOverview(quick);
        renderActiveTab();
        const freshHover = state.lastUserHoverAt && Date.now() - state.lastUserHoverAt < 8000;
        if (freshHover) {
          const captureTip = extractTooltipData() || extractTooltipDataFromVisibleText(getPageVisibleText());
          const captureHash = captureTip ? JSON.stringify({
            date: captureTip.date,
            model: state.hoveredModel,
            chartType: state.hoveredChartType,
            totalTokens: captureTip.totalTokens,
            totalCost: captureTip.totalCost,
            modelCosts: captureTip.modelCosts,
          }) : null;
          if (captureTip && captureTip.date && (hasTooltipTokenData(captureTip) || hasTooltipCostData(captureTip)) && captureHash !== state.lastCapturedTooltipHash) {
            captureDailyData(captureTip, state.hoveredModel, state.hoveredChartType);
            state.lastCapturedTooltipHash = captureHash;
          }
        }
        return;
      }

      var merged = await extractPageData();
      if (id !== state.analysisId) return;
      if (merged && merged.totalTokens > 0) {
        state.lastData = merged;
        state.retryCount = 0;
        var metrics = calculateMetrics(merged);
        if (metrics) {
          renderMetrics(metrics);
          captureDailyData(extractTooltipData(), state.hoveredModel, state.hoveredChartType);
        }
      } else {
        state.retryCount++;
        updateLoadingDiagnostics('未读到有效 Token，正在重试 ' + state.retryCount + '/' + CONFIG.MAX_RETRIES);
        if (state.retryCount <= CONFIG.MAX_RETRIES) { setTimeout(performAnalysis, CONFIG.RETRY_DELAY); }
        else { showEmptyState(); }
      }
    } catch (err) {
      console.warn('[DeepSeek Analytics] 分析出错:', err);
      state.retryCount++;
      updateLoadingDiagnostics('分析出错，正在重试 ' + state.retryCount + '/' + CONFIG.MAX_RETRIES + ': ' + (err && err.message ? err.message : String(err)));
      if (state.retryCount <= CONFIG.MAX_RETRIES) {
        setTimeout(performAnalysis, CONFIG.RETRY_DELAY);
      } else {
        showEmptyState('分析出错：' + (err && err.message ? err.message : String(err)));
      }
    }
    finally { state.isAnalyzing = false; }
  }

  function showEmptyState(errorMessage) {
    document.getElementById('ds-loading').innerHTML = `
      <div class="ds-empty-state">
        <span class="ds-empty-icon">📭</span>
        <p>未能自动检测到用量数据</p>
        <p class="ds-empty-hint">请确认您已在 DeepSeek 用量页面</p>
        <p class="ds-empty-hint">鼠标悬停在图表上可触发数据捕获</p>
        ${errorMessage ? '<p class="ds-empty-hint">' + escapeHtml(errorMessage) + '</p>' : ''}
        <button class="ds-retry-btn" id="ds-retry-btn">重试分析</button>
      </div>
    `;
    document.getElementById('ds-retry-btn')?.addEventListener('click', () => {
      state.retryCount = 0;
      document.getElementById('ds-loading').innerHTML = `
        <div class="ds-loading-spinner"></div>
        <span>正在分析页面数据...</span>
      `;
      requestAnalysis();
    });
  }

  // ============================================================
  // 面板拖拽
  // ============================================================

  function makeDraggable(element) {
    const header = element.querySelector('.ds-panel-header');
    let isDragging = false;
    let startX, startY, origX, origY;

    snapPanelToEdge(element, state.panelDockSide);
    window.addEventListener('resize', function() {
      snapPanelToEdge(element, state.panelDockSide);
    });

    header.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      isDragging = true;

      const rect = element.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origX = rect.left;
      origY = rect.top;

      element.style.cursor = 'grabbing';
      element.classList.add('ds-dragging');
    });

    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      e.preventDefault();

      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      element.style.left = origX + dx + 'px';
      element.style.top = origY + dy + 'px';
      element.style.right = 'auto';
    });

    document.addEventListener('mouseup', () => {
      if (!isDragging) return;
      isDragging = false;
      element.style.cursor = '';
      element.classList.remove('ds-dragging');
      const rect = element.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      state.panelDockSide = centerX < window.innerWidth / 2 ? 'left' : 'right';
      snapPanelToEdge(element, state.panelDockSide);
    });
  }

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

  // ============================================================
  // 自动检测 — MutationObserver
  // ============================================================

  let observer = null;

  function startMutationObserver() {
    // 旧版已废弃 — 改为 tooltip 内容监听
    startTooltipObserver();
  }

  // ============================================================
  // Tooltip 实时监听
  // ============================================================

  let tooltipObserver = null;
  let lastTooltipContent = '';

  function startTooltipObserver() {
    if (tooltipObserver) tooltipObserver.disconnect();

    const tooltipEl = document.querySelector('div[style*="z-index: 9999999"][style*="position: absolute"]');
    if (!tooltipEl) {
      setTimeout(startTooltipObserver, 1000);
      return;
    }

    lastTooltipContent = tooltipEl.innerHTML;

    tooltipObserver = new MutationObserver(() => {
      if (tooltipEl.innerHTML !== lastTooltipContent) {
        lastTooltipContent = tooltipEl.innerHTML;
        setTimeout(requestAnalysis, 100);
      }
    });

    tooltipObserver.observe(tooltipEl, { childList: true, subtree: true, characterData: true });
    console.log('[DeepSeek Analytics] Tooltip 监听已启动');
  }

  // ============================================================
  // 鼠标悬停监听
  // ============================================================

  function setupHoverListener() {
    document.addEventListener('mouseover', (e) => {
      const charts = document.querySelectorAll('div[_echarts_instance_]');
      for (const chart of charts) {
        if (!chart.contains(e.target)) continue;

        // 判断是 Token 图还是费用图，优先用图表标题，颜色仅作兜底
        const gridItem = chart.closest('.ds-grid-item');
        const labelText = normalizeText(gridItem ? (gridItem.querySelector('span.ds-text--fsp') || gridItem).textContent : '');
        const svg = chart.querySelector('svg');
        if (labelText.includes('Tokens')) {
          state.hoveredChartType = 'token';
        } else if (labelText.includes('消费金额') || labelText.includes('费用')) {
          state.hoveredChartType = 'cost';
        } else if (svg) {
          const hasStacked = svg.querySelector('path[fill="#A0DCFD"]');
          const isCost = svg.querySelector('path[fill="#FFA10A"], path[fill="#FAC858"], path[fill="#FFC300"], path[fill="#FFB800"]');
          state.hoveredChartType = hasStacked ? 'token' : (isCost ? 'cost' : null);
        }
        state.lastUserHoverAt = Date.now();
        state.hoveredModel = null;

        // 识别模型：从 chart 上溯到 ._06da35f → 找前一个兄弟 .ds-flex 中的模型名
        const dataSection = chart.closest('div[class*="_06da35f"]');
        if (dataSection) {
          const prevRow = dataSection.previousElementSibling;
          if (prevRow) {
            const nameSpan = prevRow.querySelector('span.ds-text--monospace');
            if (nameSpan && isValidDeepSeekUsageModel(nameSpan.textContent)) {
              state.hoveredModel = nameSpan.textContent.trim();
            }
          }
        }
        if (!state.hoveredModel && state.hoveredChartType === 'token') {
          state.hoveredModel = findModelNameForChart(chart);
        }
        setTimeout(requestAnalysis, CONFIG.HOVER_ANALYSIS_DELAY);
        break;
      }
    }, { passive: true });
  }

  // ============================================================
  // 消息通信 — 支持 popup
  // ============================================================

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'GET_ANALYSIS_DATA') {
      const metrics = state.lastData ? calculateMetrics(state.lastData) : null;
      sendResponse({
        success: true,
        data: metrics,
        history: getHistory(),
        timestamp: Date.now(),
      });
    }
  });

  // ============================================================
  // 初始化
  // ============================================================

  function init() {
    if (state.initialized) return;

    // 等待页面加载
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => init());
      return;
    }

    state.initialized = true;
    console.log('[DeepSeek Analytics] 扩展已启动 (v' + VERSION + ')');
    console.log('[DeepSeek Analytics] init: DOM ready, starting...');

    // 注入 ECharts bridge（访问页面 ECharts API）
    injectEChartsBridge();

    // 创建面板
    createAnalysisPanel();
    const badge = document.getElementById('ds-version-badge');
    if (badge) badge.textContent = 'v' + VERSION;

    hydrateDbFromExtensionStorage(function() {
      sanitizeStoredRecords();

      // 延迟启动分析（等待页面渲染）
      setTimeout(() => {
        // 检测日期范围
        detectDateRange();

        // 先显示月度总览
        requestAnalysis();

        // 不主动触发图表 hover，避免覆盖用户当前鼠标选择的日期/模型。
        // 每日分段数据仅由用户真实悬停触发捕获。
      }, 1500);

      // 定时刷新
      setInterval(requestAnalysis, CONFIG.POLL_INTERVAL);
    });

    // 监听 DOM 变化
    startMutationObserver();

    // 鼠标悬停监听
    setupHoverListener();
  }

  // ============================================================
  // 启动
  // ============================================================

  // 防止重复加载
  if (window.__dsAnalyticsInjected) return;
  window.__dsAnalyticsInjected = true;

  init();
})();

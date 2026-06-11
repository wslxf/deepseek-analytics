/**
 * DeepSeek Analytics — Popup 脚本
 * 与 content script 通信获取分析数据
 */
(function () {
  'use strict';

  const VERSION = '3.3.0';
  const $ = (id) => document.getElementById(id);

  /** 格式化大数字为可读形式 */
  function formatTokens(n) {
    if (!n || n <= 0) return '--';
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return n.toString();
  }

  /** 格式化费用 */
  function formatCost(n) {
    if (n === undefined || n === null) return '--';
    if (n === 0) return '¥0';
    return '¥' + n.toFixed(4);
  }

  /** 获取标签页 ID 并发送消息 */
  function queryData() {
    $('popup-loading').style.display = '';
    $('popup-error').style.display = 'none';
    $('popup-data').style.display = 'none';
    $('status-indicator').textContent = '获取中...';

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs || tabs.length === 0) {
        showError('无法获取当前标签页');
        return;
      }

      const tab = tabs[0];
          // 检查是否在 usage 页面（匹配 content script 注入条件）
      const USAGE_PATTERN = /^https:\/\/platform\.deepseek\.com\/(usage|api-usage)/;
      if (!tab.url || !USAGE_PATTERN.test(tab.url)) {
        showError('请在 DeepSeek 用量页面使用');
        $('popup-open-page').style.display = '';
        return;
      }

      // 带超时的消息发送（5秒超时）
      let responded = false;
      const timer = setTimeout(() => {
        if (!responded) {
          responded = true;
          showError('内容脚本未响应，请刷新页面后重试');
        }
      }, 5000);

      chrome.tabs.sendMessage(
        tab.id,
        { type: 'GET_ANALYSIS_DATA' },
        (response) => {
          if (responded) return;
          responded = true;
          clearTimeout(timer);

          if (chrome.runtime.lastError) {
            showError('内容脚本未加载，请刷新页面');
            return;
          }

          if (response && response.success && response.data) {
            renderData(response.data, response.history);
          } else {
            showError('未获取到分析数据');
          }
        }
      );
    });
  }

  function showError(msg) {
    $('popup-loading').style.display = 'none';
    $('popup-error').style.display = '';
    $('popup-error').querySelector('p:first-child').textContent = '⚠️ ' + msg;
    $('status-indicator').textContent = '错误';
    $('status-indicator').style.background = 'rgba(239,68,68,0.3)';
  }

  function renderData(metrics, history) {
    $('popup-loading').style.display = 'none';
    $('popup-data').style.display = '';
    $('status-indicator').textContent = '已更新';
    $('status-indicator').style.background = 'rgba(16,185,129,0.3)';

    // 摘要
    $('popup-total-tokens').textContent = formatTokens(metrics.totalTokens);
    $('popup-total-cost').textContent = formatCost(metrics.totalCost);
    $('popup-cache-rate').textContent =
      metrics.cacheHitRate > 0 ? metrics.cacheHitRate.toFixed(1) + '%' : '--';

    // 更新时间
    $('popup-update-time').textContent = new Date().toLocaleTimeString('zh-CN');
    const versionBadge = $('popup-version-badge');
    if (versionBadge) versionBadge.textContent = 'v' + VERSION;

    // 模型表格（使用月度数据）
    const modelTable = $('popup-model-table');
    // 优先使用 monthlyModelTokens，其次 modelTokens
    const modelData = metrics.monthlyModelTokens || metrics.modelTokens || {};
    const entries = Object.entries(modelData);

    if (entries.length === 0) {
      modelTable.innerHTML = '<div style="text-align:center;color:#9ca3af;padding:12px;font-size:12px">暂无模型数据</div>';
      return;
    }

    const total = entries.reduce((s, [, val]) => s + val, 0);
    const colors = ['#667eea', '#764ba2', '#f093fb', '#4facfe', '#43e97b', '#fa709a'];

    modelTable.innerHTML = entries
      .map(([model, val], i) => {
        const pct = total > 0 ? (val / total) * 100 : 0;
        const shortName = model.replace(/^deepseek-/, '');
        const formattedVal = val >= 1000000 ? (val / 1000000).toFixed(2) + 'M' : val.toLocaleString();
        return `
          <div class="popup-table-row">
            <span class="popup-table-model" title="${model}">${shortName}</span>
            <div class="popup-table-bar">
              <div class="popup-table-bar-fill" style="width:${pct}%;background:${colors[i % colors.length]}"></div>
            </div>
            <span class="popup-table-cost">${formattedVal}</span>
          </div>
        `;
      })
      .join('');
  }

  // 事件绑定
  document.addEventListener('DOMContentLoaded', () => {
    queryData();
    $('popup-retry').addEventListener('click', queryData);
    $('popup-open-page')?.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://platform.deepseek.com/usage' });
    });
  });
})();

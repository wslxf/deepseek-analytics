/**
 * DeepSeek Analytics — ECharts Bridge
 * 注入到页面上下文中以访问 ECharts API
 * 通过 window.postMessage 与 content script 通信
 * Version: 1.0.0
 */
(function () {
  'use strict';

  /** 查找 ECharts 实例 */
  function findECharts() {
    // 方法 1: 全局 echarts
    if (typeof echarts !== 'undefined' && echarts.getInstanceByDom) {
      return echarts;
    }
    // 方法 2: 扫描 window 属性（适配打包场景）
    for (var key of Object.keys(window)) {
      try {
        var val = window[key];
        if (
          val &&
          typeof val === 'object' &&
          typeof val.getInstanceByDom === 'function'
        ) {
          // 验证是否能真正获取实例
          var testEl = document.querySelector('[_echarts_instance_]');
          if (testEl && val.getInstanceByDom(testEl)) {
            return val;
          }
        }
      } catch (_) {}
    }
    return null;
  }

  /** 获取所有 ECharts 图表信息 */
  function getChartsInfo() {
    var ec = findECharts();
    if (!ec) return { found: false, charts: [] };

    var chartEls = document.querySelectorAll('[_echarts_instance_]');
    var charts = [];
    chartEls.forEach(function (el, index) {
      try {
        var inst = ec.getInstanceByDom(el);
        if (!inst) return;
        var opt = inst.getOption();
        var seriesCount = (opt.series && opt.series.length) || 0;
        var maxDataLen = 0;
        if (opt.series) {
          for (var s = 0; s < opt.series.length; s++) {
            var data = opt.series[s].data || [];
            if (data.length > maxDataLen) maxDataLen = data.length;
          }
        }
        charts.push({
          index: index,
          id: el.getAttribute('_echarts_instance_'),
          seriesCount: seriesCount,
          dataLength: maxDataLen,
        });
      } catch (e) {
        charts.push({
          index: index,
          id: el.getAttribute('_echarts_instance_'),
          error: e.message,
        });
      }
    });

    return { found: true, charts: charts };
  }

  /** 获取所有 ECharts 图表的 option，用于 DOM 选择器失效时兜底解析 */
  function getAllChartsData() {
    var ec = findECharts();
    if (!ec) return { found: false, charts: [] };

    var chartEls = document.querySelectorAll('[_echarts_instance_]');
    var charts = [];
    chartEls.forEach(function (el, index) {
      try {
        var inst = ec.getInstanceByDom(el);
        if (!inst) return;
        charts.push({
          index: index,
          id: el.getAttribute('_echarts_instance_'),
          option: inst.getOption(),
        });
      } catch (e) {
        charts.push({
          index: index,
          id: el.getAttribute('_echarts_instance_'),
          error: e.message,
        });
      }
    });

    return { found: true, charts: charts };
  }

  /** 触发指定图表的 tooltip */
  function showTooltip(chartIndex, dayIndex, seriesIndex) {
    var ec = findECharts();
    if (!ec) return false;

    var chartEls = document.querySelectorAll('[_echarts_instance_]');
    var el = chartEls[chartIndex];
    if (!el) return false;

    try {
      var inst = ec.getInstanceByDom(el);
      if (!inst) return false;

      inst.dispatchAction({
        type: 'showTip',
        seriesIndex: seriesIndex || 0,
        dataIndex: dayIndex,
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 隐藏 tooltip */
  function hideTooltip(chartIndex) {
    var ec = findECharts();
    if (!ec) return;

    var chartEls = document.querySelectorAll('[_echarts_instance_]');
    var el = chartEls[chartIndex];
    if (!el) return;

    try {
      var inst = ec.getInstanceByDom(el);
      if (inst) inst.dispatchAction({ type: 'hideTip' });
    } catch (_) {}
  }

  // ============================================================
  // 消息监听
  // ============================================================
  window.addEventListener('message', function (event) {
    if (
      !event.data ||
      event.data.source !== 'DS_EXTENSION_BRIDGE'
    )
      return;

    var msg = event.data;
    var response = null;

    switch (msg.action) {
      case 'PING':
        response = { pong: true, hasECharts: findECharts() !== null };
        break;

      case 'GET_CHARTS':
        response = getChartsInfo();
        break;

      case 'GET_ALL_CHART_DATA':
        response = getAllChartsData();
        break;

      case 'SHOW_TOOLTIP':
        response = {
          success: showTooltip(msg.chartIndex, msg.dayIndex, msg.seriesIndex),
        };
        break;

      case 'HIDE_TOOLTIP':
        hideTooltip(msg.chartIndex);
        response = { success: true };
        break;

      case 'GET_CHART_DATA':
        (function () {
          var ec = findECharts();
          if (!ec) {
            response = { found: false };
            return;
          }
          var chartEls = document.querySelectorAll('[_echarts_instance_]');
          var el = chartEls[msg.chartIndex];
          if (!el) {
            response = { found: false, error: 'chart not found' };
            return;
          }
          try {
            var inst = ec.getInstanceByDom(el);
            if (!inst) {
              response = { found: false, error: 'instance not found' };
              return;
            }
            var opt = inst.getOption();
            response = {
              found: true,
              option: opt,
            };
          } catch (e) {
            response = { found: false, error: e.message };
          }
        })();
        break;
    }

    if (response) {
      window.postMessage(
        {
          source: 'DS_EXTENSION_BRIDGE',
          action: msg.action + '_RESULT',
          requestId: msg.requestId,
          data: response,
        },
        '*'
      );
    }
  });

  // 通知 content script bridge 已就绪
  window.postMessage(
    {
      source: 'DS_EXTENSION_BRIDGE',
      action: 'BRIDGE_READY',
    },
    '*'
  );
})();

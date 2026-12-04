// ==UserScript==
// @name         雨课堂刷课助手
// @namespace    http://tampermonkey.net/
// @version      3.1.4
// @description  针对雨课堂视频进行自动播放，配置AI自动答题
// @author       风之子
// @license      GPL3
// @match        *://*.yuketang.cn/*
// @match        *://*.gdufemooc.cn/*
// @run-at       document-start
// @icon         http://yuketang.cn/favicon.ico
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      api.openai.com
// @connect      api.moonshot.cn
// @connect      api.deepseek.com
// @connect      dashscope.aliyuncs.com
// @connect      api.anthropic.com
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @require      https://unpkg.com/tesseract.js@v2.1.0/dist/tesseract.min.js
// @require      https://cdn.jsdelivr.net/npm/opentype.js@1.3.4/dist/opentype.min.js
// ==/UserScript==

(() => {
  'use strict';

  let panel; // UI 面板实例后置初始化

  // ---- 脚本配置，用户可修改 ----
  const Config = {
    version: '3.1.4',     // 版本号
    playbackRate: 2,      // 视频播放倍速
    pptInterval: 3000,    // ppt翻页间隔
    storageKeys: {        // 使用者勿动
      progress: '[雨课堂脚本]刷课进度信息',
      ai: 'ykt_ai_conf',
      proClassCount: 'pro_lms_classCount',
      feature: 'ykt_feature_conf', // 是否开启AI作答/自动评论
      rate: 'ykt_rate_conf', // 视频倍速配置：目标倍速与各解锁限制修改点开关
      flow: 'ykt_flow_conf', // 刷课流程配置：自动切换任务点/界面、停止后还原修改
      pendingAutoStart: 'ykt_pending_auto_start',
      userStopped: 'ykt_user_stopped' // 用户已点击停止刷课（持久化，防止重新加载后自动恢复）
    }
  };

  const Utils = {
    // 短暂睡眠，等待网页加载
    sleep: (ms = 1000) => new Promise(resolve => setTimeout(resolve, ms)),
    // 模拟一次带间隔的鼠标点击：按下/抬起/点击错开几十毫秒，降低连续合成动作触发风控的概率
    async humanClick(element) {
      if (!element) return;
      const view = element.ownerDocument?.defaultView || window;
      const mouse = type => element.dispatchEvent(new view.MouseEvent(type, { bubbles: true, cancelable: true, view }));
      mouse('mousedown');
      await this.sleep(40 + Math.random() * 60);
      mouse('mouseup');
      await this.sleep(40 + Math.random() * 80);
      element.click();
    },
    // 将一个 JSON 字符串解析为 JavaScript 对象
    safeJSONParse(value, fallback) {
      try {
        return JSON.parse(value);
      } catch (_) {
        return fallback;
      }
    },
    // 每隔一段时间检查某个条件是否满足（通过 checker 函数），如果满足就成功返回；如果超时仍未满足，就失败返回
    poll(checker, { interval = 1000, timeout = 20000 } = {}) {
      return new Promise(resolve => {
        const start = Date.now();
        const timer = setInterval(() => {
          // 停止刷课后立即中止所有轮询，让流程尽快收尾
          if (Session.isStopped()) {
            clearInterval(timer);
            resolve(false);
            return;
          }
          if (checker()) {
            clearInterval(timer);
            resolve(true);
            return;
          }
          if (Date.now() - start > timeout) {
            clearInterval(timer);
            resolve(false);
          }
        }, interval);
      });
    },
    // 使用UI课程完成度来判别是否完成课程
    isProgressDone(text) {
      if (!text) return false;
      return text.includes('100%') || text.includes('99%') || text.includes('98%') || text.includes('已完成');
    },
    getCurrentClassroomId() {
      const query = new URLSearchParams(location.search);
      const queryId = query.get('classroom_id');
      if (queryId) return queryId;

      const path = location.pathname;
      return path.match(/^\/ai-workspace\/lms-graph\/([^/]+)/)?.[1]
        || path.match(/^\/v2\/web\/studentLog\/([^/]+)/)?.[1]
        || path.match(/\/(\d+)\/studycontent$/)?.[1]
        || '';
    },
    returnUrl() { // 得到课程开始的url
      if (location.pathname.includes('/v2/web/studentLog/') || location.pathname.includes('pro/lms/')) {
        return location.href
      }
      return ""
    },
    isSupportedLearningPage() {
      const path = location.pathname;
      return path.includes('/ai-workspace/lms-graph/')
        || path.includes('/v2/web/')
        || path.includes('/pro/lms/');
    },
    waitForMountTarget(timeout = 15000) {
      const getTarget = () => document.body || document.documentElement;
      const existing = getTarget();
      if (existing) return Promise.resolve(existing);

      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(getTarget());
        };
        const observer = new MutationObserver(() => {
          if (getTarget()) finish();
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', finish, { once: true });
        window.addEventListener('load', finish, { once: true });
        const timer = setTimeout(finish, timeout);
      });
    },
    async getDDL() {
      const element = document.querySelector('video') || document.querySelector('audio');

      const fallback = 180_000;
      if (!element) return fallback;

      let duration = Number(element.duration);
      if (!Number.isFinite(duration) || duration <= 0) {
        await new Promise(resolve => element.addEventListener('loadedmetadata', resolve, { once: true }));
        duration = Number(element.duration);
      }

      const elementDurationMs = duration * 1000;               // 转为秒
      const timeout = Math.max(elementDurationMs * 3, 10_000); // 至少 10 秒（防极短视频）;
      return timeout;
    },
    // 关闭雨课堂的挂机/离开检测弹窗，避免遮罩拦截刷课流程
    dismissPopups() {
      const wrappers = document.querySelectorAll('.el-dialog__wrapper, .el-message-box__wrapper');
      for (const wrapper of wrappers) {
        const style = getComputedStyle(wrapper);
        const rect = wrapper.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0) continue;
        const text = wrapper.innerText || '';
        const buttons = [...wrapper.querySelectorAll('button')];
        const clickBtn = label => {
          const btn = buttons.find(b => (b.innerText || '').trim().includes(label));
          if (btn) btn.click();
        };
        if (text.includes('好好学习') || text.includes('继续观看')) {
          clickBtn('继续观看');
        } else if (text.includes('报告老师')) {
          clickBtn('取消');
        }
      }
    }
  };

  // ---- 存储工具 ----
  const Store = {
    getProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {}) || { url: { outside: 0, inside: 0 } };
      if (!all[url]) {
        all[url] = { outside: 0, inside: 0 };
        localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
      }
      return { all, current: all[url] };
    },
    setProgress(url, outside, inside = 0) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      all[url] = { outside, inside };
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    removeProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      delete all[url];
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    getAIConf() {
      const raw = localStorage.getItem(Config.storageKeys.ai);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        url: saved.url ?? "https://api.deepseek.com/chat/completions",
        key: saved.key ?? "sk-xxxxxxx",
        model: saved.model ?? "deepseek-chat",
        apiFormat: saved.apiFormat ?? "openai", // openai 或 anthropic
        authMethod: saved.authMethod ?? "bearer", // bearer 或 x-api-key
      };
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
      return conf;
    },
    setAIConf(conf) {
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
    },
    getProClassCount() {
      const value = localStorage.getItem(Config.storageKeys.proClassCount);
      return value ? Number(value) : 1;
    },
    setProClassCount(count) {
      localStorage.setItem(Config.storageKeys.proClassCount, count);
    },
    getFeatureConf() {
      const raw = localStorage.getItem(Config.storageKeys.feature);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        autoAI: saved.autoAI ?? false,
        autoComment: saved.autoComment ?? false,
        useOCR: saved.useOCR ?? true, // 是否启用 OCR 识题（关闭后截图直传多模态模型）
      };
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
      return conf;
    },
    setFeatureConf(conf) {
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
    },
    getRateConf() {
      const raw = localStorage.getItem(Config.storageKeys.rate);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      // 目标倍速钳制到 1-16（与倍速迁移说明一致）；缺失、非法或非正值回退默认值
      const num = Number(saved.targetRate);
      const targetRate = Number.isFinite(num) && num > 0 ? Math.min(16, Math.max(1, num)) : Config.playbackRate;
      return {
        targetRate,
        buttonSetEnabled: saved.buttonSetEnabled ?? true,
        directSetEnabled: saved.directSetEnabled ?? true,
        keepAliveEnabled: saved.keepAliveEnabled ?? true,
        ratechangeBlockEnabled: saved.ratechangeBlockEnabled ?? true,
      };
    },
    setRateConf(conf) {
      localStorage.setItem(Config.storageKeys.rate, JSON.stringify(conf));
    },
    getFlowConf() {
      const saved = Utils.safeJSONParse(localStorage.getItem(Config.storageKeys.flow), {}) || {};
      return {
        autoSwitch: saved.autoSwitch ?? true,
        restoreOnStop: saved.restoreOnStop ?? true,
      };
    },
    setFlowConf(conf) {
      localStorage.setItem(Config.storageKeys.flow, JSON.stringify(conf));
    },
    getPendingAutoStart() {
      const raw = localStorage.getItem(Config.storageKeys.pendingAutoStart);
      const saved = Utils.safeJSONParse(raw, null);
      if (!saved || !saved.classroomId || !saved.ts) return null;
      if (Date.now() - saved.ts > 30 * 60 * 1000) {
        localStorage.removeItem(Config.storageKeys.pendingAutoStart);
        return null;
      }
      return saved;
    },
    setPendingAutoStart(classroomId = '', returnUrl = '') {
      if (!classroomId) return;
      const prev = this.getPendingAutoStart() || {};
      localStorage.setItem(Config.storageKeys.pendingAutoStart, JSON.stringify({
        classroomId,
        returnUrl: returnUrl || prev.returnUrl || '',
        ts: Date.now()
      }));
    },
    clearPendingAutoStart() {
      localStorage.removeItem(Config.storageKeys.pendingAutoStart);
    },
  };

  // ---- 刷课会话状态 ----
  // 用户点击“停止刷课”后持久化停止标记：重新加载页面（含其它标签页）也不会自动恢复刷课，
  // 只有再次点击“开始刷课”才会清除该状态。每次读取持久化值，保证多标签页之间状态一致。
  const Session = {
    isStopped() {
      return localStorage.getItem(Config.storageKeys.userStopped) === '1';
    },
    begin() {
      localStorage.removeItem(Config.storageKeys.userStopped);
    },
    stop() {
      localStorage.setItem(Config.storageKeys.userStopped, '1');
    }
  };

  // ---- UI 面板 ----
  function createPanel() {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.top = '40px';
    iframe.style.left = '40px';
    iframe.style.width = '520px';
    iframe.style.height = '340px';
    iframe.style.zIndex = '999999';
    iframe.style.border = '1px solid #a3a3a3';
    iframe.style.borderRadius = '10px';
    iframe.style.background = '#fff';
    iframe.style.overflow = 'hidden';
    iframe.style.boxShadow = '6px 4px 17px 2px #000000';
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('id', 'ykt-helper-iframe');
    iframe.setAttribute('allowtransparency', 'true');
    const mountTarget = document.body || document.documentElement;
    if (!mountTarget) {
      throw new Error('面板挂载点不存在');
    }
    mountTarget.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`
                  <style>
              /* 全局重置 */
              html, body { overflow: hidden; margin: 0; padding: 0; font-family: "Segoe UI", "PingFang SC", Avenir, Helvetica, Arial, sans-serif; color: #4a4a4a; background: transparent; }

              /* 主容器 */
              .mini-basic {
                position: absolute;
                inset: 0;
                background: #3a7afe;
                color: white;
                height: 100%;
                width: 100%;
                min-height: 42px;
                min-width: 42px;
                border-radius: 10px;
                text-align: center;
                line-height: 1;
                z-index: 1000000;
                cursor: pointer;
                display: none;
                align-items: center;
                justify-content: center;
                font-weight: bold;
                box-shadow: 0 4px 12px rgba(0,0,0,0);
              }
              .mini-basic.show {
                display: flex;
              }

              /* 面板主容器 */
              .panel {
                width: 100%;
                height: 100%;
                background: white;
                border-radius: 10px;
                position: relative;
                overflow: hidden;
              }

              /* 标题栏 */
              .header {
                text-align: center;
                height: 40px;
                background: #f7f7f7;
                color: #000;
                font-size: 18px;
                line-height: 40px;
                border-radius: 10px 10px 0 0;
                border-bottom: 2px solid #eee;
                cursor: move;
                position: relative;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 0 10px;
              }
              .tools ul {
                margin: 0;
                padding: 0;
                list-style: none;
                display: flex;
                gap: 5px;
              }
              .tools li {
                display: inline-block;
                cursor: pointer;
                font-size: 14px;
                padding: 0 5px;
              }

              /* 内容区 */
              .body {
                font-weight: normal;
                font-size: 13px;
                line-height: 22px;
                height: calc(100% - 85px);
                overflow-y: auto;
                padding: 6px 8px;
                box-sizing: border-box;
              }

              .info {
                margin: 0;
                padding: 0;
                list-style: none;
              }
              .info li {
                margin-bottom: 4px;
                color: #333;
              }

              /* 设置面板 */
              #settings {
                display: none;
                position: absolute;
                top: 40px;
                left: 0;
                width: 100%;
                height: calc(100% - 40px);
                background: white;
                z-index: 99;
                padding: 15px;
                box-sizing: border-box;
                overflow-y: auto;
              }

              /* 表单项 */
              .form-item {
                margin-bottom: 15px;
              }
              .form-item label {
                display: block;
                margin-bottom: 5px;
                font-size: 12px;
                color: #333;
              }
              .form-item input[type="text"],
              .form-item input[type="password"],
              .form-item input[type="number"] {
                width: 100%;
                padding: 8px;
                border: 1px solid #ddd;
                border-radius: 4px;
                font-size: 12px;
                box-sizing: border-box;
              }

              /* 复选框标签优化：避免“启用”跑到右边 */
              .form-item .checkbox-label {
                display: flex;
                align-items: center;
                gap: 8px;
                font-size: 12px;
                cursor: pointer;
              }
              .form-item .checkbox-label input[type="checkbox"] {
                margin: 0;
                width: auto;
              }

              /* 表单项提示文案 */
              .form-item .hint {
                margin-top: 4px;
                font-size: 11px;
                color: #999;
                line-height: 1.5;
              }

              /* 底部按钮栏 */
              .footer {
                position: absolute;
                bottom: 0;
                left: 0;
                width: 100%;
                background: #f7f7f7;
                color: #c5c5c5;
                font-size: 13px;
                line-height: 25px;
                border-radius: 0 0 10px 10px;
                border-bottom: 2px solid #eee;
                display: flex;
                justify-content: center;
                align-items: center;
                padding: 6px 0;
                gap: 10px;
              }
              .footer button {
                border: none;
                border-radius: 6px;
                color: white;
                cursor: pointer;
                padding: 6px 12px;
                font-size: 12px;
                transition: all 0.2s ease;
              }
              #btn-start {
                background-color: #1677ff;
              }
              #btn-start:hover {
                background-color: #f6ff00;
                color: black;
              }
              #btn-clear {
                background-color: #ff4d4f;
              }
              #btn-setting {
                background-color: #52c41a;
              }
              #btn-stop {
                background-color: #8c8c8c;
              }
              #btn-reload {
                background-color: #fa8c16;
              }

              /* 设置页底部按钮 */
              .settings-footer {
                text-align: center;
                margin-top: 12px;
                display: flex;
                justify-content: center;
                gap: 10px;
              }
              .settings-footer button {
                padding: 6px 15px;
                font-size: 12px;
                border-radius: 6px;
                border: none;
                cursor: pointer;
              }
              #save_settings {
                background-color: #1677ff;
                color: white;
              }
              #close_settings {
                background-color: #999;
                color: white;
              }
            </style>

            <div class="mini-basic" id="mini-basic">展开</div>
            <div class="panel" id="panel">
              <div class="header" id="header">
                雨课堂刷课助手
                <div class='tools'>
                  <ul>
                    <li class='minimality' id="minimality">_</li>
                    <li class='question' id="question">?</li>
                  </ul>
                </div>
              </div>
              <div class="body">
                <ul class="info" id="info">
                  <li>⭐ 脚本支持：雨课堂所有版本</li>
                  <li>🤖 <strong>支持模型：</strong>DeepSeek、Kimi(Moonshot)、通义千问、OpenAI、Claude(Anthropic)</li>
                  <li>📢 <strong>使用必读：</strong>自动答题需先点击<span style="color:green">[脚本设置]</span>开启并填入API Key</li>
                  <li>🚀 配置完成后，点击<span style="color:blue">[开始刷课]</span>即可启动视频与作业挂机</li>
                  <li>🤝 脚本还有很多不足，欢迎各位一起完善代码</li>
                  <hr>
                </ul>
              </div>
              <div id="settings">
                <div class="form-item">
                  <label>API URL:</label>
                  <input type="text" id="ai_url" placeholder="https://api.deepseek.com/chat/completions">
                </div>
                <div class="form-item">
                  <label>API KEY:</label>
                  <input type="password" id="ai_key" placeholder="sk-xxxxxxxx">
                </div>
                <div class="form-item">
                  <label>Model Name:</label>
                  <input type="text" id="ai_model" placeholder="deepseek-chat">
                  <div class="hint">提示：若模型支持图片输入（多模态/视觉，如 GPT-4o、Claude 3.5+、Qwen-VL），可关闭下方 OCR 开关，截图将直接发给模型识别</div>
                </div>
                <div class="form-item">
                  <label>API Format:</label>
                  <select id="ai_format" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="openai">OpenAI Format (Chat Completions)</option>
                    <option value="anthropic">Anthropic Format (Messages API)</option>
                  </select>
                </div>
                <div class="form-item">
                  <label>Auth Method:</label>
                  <select id="auth_method" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="bearer">Bearer Token (Authorization: Bearer)</option>
                    <option value="x-api-key">X-API-Key Header</option>
                  </select>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_ai">
                    用 AI 自动作答（作业/题目）
                  </label>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_use_ocr">
                    启用 OCR 识别题目
                  </label>
                  <div class="hint">开启：截图经 OCR 识别后把文本发给模型（默认，所有模型可用）；关闭：截图直接发给多模态模型作答（请自行确认模型支持图片输入）</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_comment">
                    用批量区图文/讨论自动回复
                  </label>
                </div>
                <div class="form-item">
                  <label style="font-weight:bold;font-size:13px;">视频倍速</label>
                  <input type="number" id="rate_target" min="1" max="16" step="0.5">
                  <div class="hint">目标倍速，范围 1-16（超出自动钳制），设为 1 即原速播放</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_button_set">
                    速度按钮改写设速（当前实现）
                  </label>
                  <div class="hint">改写播放器速度按钮并点击来设速；关闭后不再走按钮路径</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_direct_set">
                    直设媒体倍速（当前实现）
                  </label>
                  <div class="hint">直接给 video/audio 的 playbackRate 赋值（含按钮不可用时的兜底与倍速保活）；关闭后仅在按钮路径设速</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_keep_alive">
                    倍速保活（当前实现）
                  </label>
                  <div class="hint">播放期间定时检测并恢复被页面重置的倍速</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="rate_unlock">
                    解除倍速限制：拦截倍速回写（新增）
                  </label>
                  <div class="hint">包装媒体元素的 playbackRate，拦截雨课堂播放器把倍速回写为低值（含限速定时器的异步回写）；用户手动调速不受影响</div>
                </div>
                <div class="form-item">
                  <label style="font-weight:bold;font-size:13px;">刷课流程</label>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="flow_auto_switch">
                    自动切换下一个任务点/切换界面
                  </label>
                  <div class="hint">开启：当前任务点完成后自动点击下一个任务点或跳转其它页面继续刷课；关闭：完成后停留当前页面，手动切换后点击[开始刷课]继续（避免切换页面后抓取失败）</div>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="flow_restore_on_stop">
                    停止刷课后还原修改
                  </label>
                  <div class="hint">开启：点击[停止刷课]时还原倍速、静音、倍速/暂停拦截包装等页面修改；关闭：保留这些修改（例如继续保持倍速播放）</div>
                </div>
                <div class="settings-footer">
                  <button id="save_settings">保存并关闭</button>
                  <button id="close_settings">取消</button>
                </div>
              </div>
              <div class="footer">
                <button id="btn-setting">脚本设置</button>
                <button id="btn-clear">清除课程进度缓存</button>
                <button id="btn-start">开始刷课</button>
                <button id="btn-stop">停止刷课</button>
                <button id="btn-reload">重新加载</button>
              </div>
            </div>
    `);
    doc.close();

    const ui = {
      iframe,
      doc,
      panel: doc.getElementById('panel'),
      header: doc.getElementById('header'),
      info: doc.getElementById('info'),
      btnStart: doc.getElementById('btn-start'),
      btnClear: doc.getElementById('btn-clear'),
      btnSetting: doc.getElementById('btn-setting'),
      btnStop: doc.getElementById('btn-stop'),
      btnReload: doc.getElementById('btn-reload'),
      settings: doc.getElementById('settings'),
      saveSettings: doc.getElementById('save_settings'),
      closeSettings: doc.getElementById('close_settings'),
      aiUrlInput: doc.getElementById('ai_url'),
      aiKeyInput: doc.getElementById('ai_key'),
      aiModelInput: doc.getElementById('ai_model'),
      aiFormatSelect: doc.getElementById('ai_format'),
      authMethodSelect: doc.getElementById('auth_method'),
      featureAutoAI: doc.getElementById('feature_auto_ai'),
      featureUseOCR: doc.getElementById('feature_use_ocr'),
      featureAutoComment: doc.getElementById('feature_auto_comment'),
      rateTargetInput: doc.getElementById('rate_target'),
      rateButtonSet: doc.getElementById('rate_button_set'),
      rateDirectSet: doc.getElementById('rate_direct_set'),
      rateKeepAlive: doc.getElementById('rate_keep_alive'),
      rateUnlock: doc.getElementById('rate_unlock'),
      flowAutoSwitch: doc.getElementById('flow_auto_switch'),
      flowRestoreOnStop: doc.getElementById('flow_restore_on_stop'),
      minimality: doc.getElementById('minimality'),
      question: doc.getElementById('question'),
      miniBasic: doc.getElementById('mini-basic')
    };

    let isDragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const hostWindow = window.parent || window;
    const onMove = e => {
      if (!isDragging) return;
      const deltaX = e.screenX - startX;
      const deltaY = e.screenY - startY;
      const maxLeft = Math.max(0, hostWindow.innerWidth - iframe.offsetWidth);
      const maxTop = Math.max(0, hostWindow.innerHeight - iframe.offsetHeight);
      iframe.style.left = Math.min(Math.max(0, startLeft + deltaX), maxLeft) + 'px';
      iframe.style.top = Math.min(Math.max(0, startTop + deltaY), maxTop) + 'px';
    };
    const stopDrag = () => {
      if (!isDragging) return;
      isDragging = false;
      iframe.style.transition = '';
      doc.body.style.userSelect = '';
    };
    ui.header.addEventListener('mousedown', e => {
      isDragging = true;
      startX = e.screenX;
      startY = e.screenY;
      startLeft = parseFloat(iframe.style.left) || 0;
      startTop = parseFloat(iframe.style.top) || 0;
      iframe.style.transition = 'none';
      doc.body.style.userSelect = 'none';
      e.preventDefault();
    });
    doc.addEventListener('mousemove', onMove);
    hostWindow.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('blur', stopDrag);

    const normalSize = { width: parseFloat(iframe.style.width), height: parseFloat(iframe.style.height) };
    const miniSize = 64;
    let isMinimized = false;
    const enterMini = () => {
      if (isMinimized) return;
      isMinimized = true;
      ui.panel.style.display = 'none';
      ui.miniBasic.classList.add('show');
      iframe.style.width = miniSize + 'px';
      iframe.style.height = miniSize + 'px';
    };
    const exitMini = () => {
      if (!isMinimized) return;
      isMinimized = false;
      ui.panel.style.display = '';
      ui.miniBasic.classList.remove('show');
      iframe.style.width = normalSize.width + 'px';
      iframe.style.height = normalSize.height + 'px';
    };
    ui.minimality.addEventListener('click', enterMini);
    ui.miniBasic.addEventListener('click', exitMini);

    ui.question.addEventListener('click', () => {
      window.parent.alert('作者：niuwh.cn（重构版 by Codex）');
    });

    // 日志节点上限：长时间刷课时避免面板 DOM 无限增长拖慢渲染
    const MAX_LOG_ITEMS = 200;
    const appendLog = text => {
      const li = doc.createElement('li');
      li.innerText = text;
      ui.info.appendChild(li);
      while (ui.info.childElementCount > MAX_LOG_ITEMS) {
        ui.info.firstElementChild.remove();
      }
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const log = message => appendLog(message);
    const warn = message => appendLog('⚠️警告：' + message);
    const error = message => appendLog('🚨报错：' + message);

    const defaultAI = { url: 'https://api.deepseek.com/chat/completions', key: 'sk-xxxxxxx', model: 'deepseek-chat', apiFormat: 'openai', authMethod: 'bearer' };
    const loadAIConf = () => {
      const saved = Store.getAIConf();
      ui.aiUrlInput.value = saved.url || defaultAI.url;
      ui.aiKeyInput.value = saved.key || defaultAI.key;
      ui.aiModelInput.value = saved.model || defaultAI.model;
      ui.aiFormatSelect.value = saved.apiFormat || defaultAI.apiFormat;
      ui.authMethodSelect.value = saved.authMethod || defaultAI.authMethod;
    };
    const loadFeatureConf = () => {
      const saved = Store.getFeatureConf();
      ui.featureAutoAI.checked = saved.autoAI;
      ui.featureAutoComment.checked = saved.autoComment;
      ui.featureUseOCR.checked = saved.useOCR;
    };
    const loadRateConf = () => {
      const saved = Store.getRateConf();
      ui.rateTargetInput.value = saved.targetRate;
      ui.rateButtonSet.checked = saved.buttonSetEnabled;
      ui.rateDirectSet.checked = saved.directSetEnabled;
      ui.rateKeepAlive.checked = saved.keepAliveEnabled;
      ui.rateUnlock.checked = saved.ratechangeBlockEnabled;
    };
    const loadFlowConf = () => {
      const saved = Store.getFlowConf();
      ui.flowAutoSwitch.checked = saved.autoSwitch;
      ui.flowRestoreOnStop.checked = saved.restoreOnStop;
    };
    loadAIConf();
    loadFeatureConf();
    loadRateConf();
    loadFlowConf();
    ui.btnSetting.onclick = () => {
      loadAIConf();
      loadFeatureConf();
      loadRateConf();
      loadFlowConf();
      ui.settings.style.display = 'block';
    };
    ui.closeSettings.onclick = () => {
      ui.settings.style.display = 'none';
    };
    ui.saveSettings.onclick = () => {
      const conf = {
        url: ui.aiUrlInput.value.trim(),
        key: ui.aiKeyInput.value.trim(),
        model: ui.aiModelInput.value.trim(),
        apiFormat: ui.aiFormatSelect.value,
        authMethod: ui.authMethodSelect.value
      };
      Store.setAIConf(conf);
      const featureConf = {
        autoAI: ui.featureAutoAI.checked,
        autoComment: ui.featureAutoComment.checked,
        useOCR: ui.featureUseOCR.checked
      };
      Store.setFeatureConf(featureConf);
      const rateConf = {
        targetRate: Number(ui.rateTargetInput.value),
        buttonSetEnabled: ui.rateButtonSet.checked,
        directSetEnabled: ui.rateDirectSet.checked,
        keepAliveEnabled: ui.rateKeepAlive.checked,
        ratechangeBlockEnabled: ui.rateUnlock.checked
      };
      Store.setRateConf(rateConf);
      const flowConf = {
        autoSwitch: ui.flowAutoSwitch.checked,
        restoreOnStop: ui.flowRestoreOnStop.checked
      };
      Store.setFlowConf(flowConf);
      // 先还原旧的倍速拦截包装，下次接管媒体时按新开关重新安装
      RateUnlock.uninstallAll();
      ui.settings.style.display = 'none';
      log('✅ 脚本配置已保存');
      if (!featureConf.useOCR) {
        log('已关闭 OCR：答题时截图将直接发送给多模态模型');
      }
    };

    ui.btnClear.onclick = () => {
      Store.removeProgress(window.parent.location.href);
      localStorage.removeItem(Config.storageKeys.proClassCount);
      Store.clearPendingAutoStart();
      log('已清除当前课程的刷课进度缓存');
    };

    let stopHandler = null;
    // 停止刷课：交给外部处理器结束会话并还原对页面/播放器的修改（进度缓存保留）
    ui.btnStop.onclick = () => {
      if (stopHandler) {
        stopHandler();
        return;
      }
      Session.stop();
      Store.clearPendingAutoStart();
      log('已停止刷课');
    };

    // 重新加载：刷新页面；刷课进行中会自动续跑，已停止刷课时仅重新加载、不会自动恢复
    ui.btnReload.onclick = () => {
      if (!Session.isStopped()) {
        Store.setPendingAutoStart(Utils.getCurrentClassroomId());
      }
      log('正在重新加载脚本...');
      window.parent.location.reload();
    };

    let startHandler = null;
    let running = false;
    const invokeStart = () => {
      if (running) {
        log('已在刷课中，忽略重复启动');
        return;
      }
      running = true;
      log('启动中...');
      ui.btnStart.innerText = '刷课中...';
      startHandler && startHandler();
    };

    // 后面赋值给panel
    return {
      ...ui,
      log,
      warn,
      error,
      setStartHandler(fn) {
        startHandler = fn;
        ui.btnStart.onclick = invokeStart;
      },
      setStopHandler(fn) {
        stopHandler = fn;
      },
      start() {
        invokeStart();
      },
      resetStartButton(text = '开始刷课') {
        ui.btnStart.innerText = text;
        if (text !== '刷课中...') running = false;
      }
    };
  }

  // ---- 倍速解锁：拦截雨课堂 xt 播放器的倍速回写 ----
  // xt 播放器的限速器（timeupdate + setInterval 每秒执行）会把倍速强制写回内部记录值（默认 1）。
  // 这里不删除页面的监听（内部数据结构不可靠），而是包装媒体元素自身的 playbackRate setter：
  // 拦截低于目标倍速的非手动回写（限速定时器/事件回调里的回写），用户手势内的手动调速放行。
  const RateUnlock = {
    // media -> { hadOwn, origDesc }：元素级 playbackRate 包装的还原记录
    // 用 Map 而非 WeakMap：卸载时需要枚举全部已包装元素以还原（记录体积很小，可忽略持有开销）
    installedMedia: new Map(),

    // 幂等安装：同一元素重复调用不叠加包装；必须先于首次设速调用（设速后限速器就开始回写）
    ensure(media) {
      media = media || document.querySelector('video') || document.querySelector('audio');
      if (!media || !Store.getRateConf().ratechangeBlockEnabled) return false;
      if (this.installedMedia.has(media)) return true;
      const ownDesc = Object.getOwnPropertyDescriptor(media, 'playbackRate');
      const desc = ownDesc || Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
      if (!desc || typeof desc.get !== 'function' || typeof desc.set !== 'function') return false;
      let interceptLogged = false;
      try {
        Object.defineProperty(media, 'playbackRate', {
          configurable: true,
          enumerable: desc.enumerable,
          get() {
            return desc.get.call(this);
          },
          set(value) {
            const num = Number(value);
            const conf = Store.getRateConf();
            // 低于目标倍速的非手动回写（如限速定时器写回 1）一律拦截
            if (conf.ratechangeBlockEnabled && conf.targetRate > 1
              && Number.isFinite(num) && num < conf.targetRate
              && !RateUnlock.isUserGesture()) {
              if (!interceptLogged) {
                interceptLogged = true;
                console.log('[倍速] 已拦截页面的倍速回写（解除倍速限制生效）');
              }
              return;
            }
            desc.set.call(this, value);
          }
        });
      } catch (e) {
        console.warn('[倍速] 倍速回写拦截安装失败：', e);
        return false;
      }
      this.installedMedia.set(media, { hadOwn: !!ownDesc, origDesc: ownDesc || null });
      console.log(`[倍速] 倍速回写拦截已启用：低于 ${Store.getRateConf().targetRate}x 的非手动回写将被拦截`);
      return true;
    },

    // 是否处于用户手势中；不支持 userActivation 的浏览器按非手势处理（优先保证拦截生效）
    isUserGesture() {
      try {
        if (navigator.userActivation) return navigator.userActivation.isActive === true;
      } catch (_) { /* 忽略环境差异 */ }
      return false;
    },

    // 明确的清理/还原入口：恢复全部被包装的元素（面板保存后按新开关重新安装）
    uninstallAll() {
      for (const [media, record] of this.installedMedia) {
        try {
          if (record.hadOwn && record.origDesc) Object.defineProperty(media, 'playbackRate', record.origDesc);
          else delete media.playbackRate;
        } catch (_) { /* 单个还原失败不影响其余对象 */ }
      }
      this.installedMedia.clear();
    }
  };

  // ---- 暂停拦截：把 pause 动作替换为空方法 ----
  // 雨课堂 xt 播放器在切屏/失焦等场景会调用媒体的 pause() 做惩罚性暂停。
  // 不采用“检测到暂停再自动播放”（会与页面的暂停逻辑互相打架），而是包装 pause 方法：
  // 刷课进行中直接吞掉暂停动作；停止刷课/视频结束/临近结尾/任务完成时放行真实暂停。
  const PauseGuard = {
    // media -> { hadOwn, origPause, allowPause }：元素级 pause 包装的还原记录与放行判定
    // 用 Map 而非 WeakMap：卸载时需要枚举全部已包装元素以还原（记录体积很小，可忽略持有开销）
    installed: new Map(),

    // 幂等安装：同一元素重复调用不叠加包装，仅更新放行判定（随任务轮换更新 shouldResume）
    install(media, allowPause = () => true) {
      if (!media) return false;
      const record = this.installed.get(media);
      if (record) {
        record.allowPause = allowPause;
        return true;
      }
      const hadOwn = Object.prototype.hasOwnProperty.call(media, 'pause');
      const origPause = media.pause;
      if (typeof origPause !== 'function') return false;
      let interceptLogged = false;
      try {
        media.pause = function () {
          const rec = PauseGuard.installed.get(media);
          if (!rec || rec.allowPause()) return origPause.apply(this, arguments);
          if (!interceptLogged) {
            interceptLogged = true;
            console.log('[暂停] 已拦截页面的暂停动作（暂停拦截生效）');
          }
          // 空方法：吞掉本次暂停动作
        };
      } catch (e) {
        console.warn('[暂停] 暂停拦截安装失败：', e);
        return false;
      }
      this.installed.set(media, { hadOwn, origPause, allowPause });
      return true;
    },

    // 还原单个元素被包装的 pause
    uninstall(media) {
      const record = this.installed.get(media);
      if (!record) return;
      try {
        if (record.hadOwn) media.pause = record.origPause;
        else delete media.pause;
      } catch (_) { /* 单个还原失败不影响其余对象 */ }
      this.installed.delete(media);
    },

    // 明确的清理/还原入口：恢复全部被包装的元素（停止刷课时还原页面修改）
    uninstallAll() {
      for (const media of [...this.installed.keys()]) {
        this.uninstall(media);
      }
    }
  };

  // ---- 页面/播放器修改的还原记录 ----
  // 快照脚本首次改动前的原值（媒体倍速/音量/静音、速度按钮 DOM、防切屏包装），
  // 停止刷课时一次性还原。用 Map 保证还原时可枚举全部对象（记录仅在页面生命周期内有效）。
  const PageRestore = {
    mediaStates: new Map(), // media -> { playbackRate, volume, muted, defaultMuted }
    nodeStates: new Map(), // node -> { attrs: {name: 原值|null}, text }
    screenCheckUndo: null,

    snapshotMedia(media) {
      if (!media || this.mediaStates.has(media)) return;
      this.mediaStates.set(media, {
        playbackRate: media.playbackRate,
        volume: media.volume,
        muted: media.muted,
        defaultMuted: media.defaultMuted
      });
    },
    snapshotNode(node, attrs = []) {
      if (!node || this.nodeStates.has(node)) return;
      const savedAttrs = {};
      for (const name of attrs) savedAttrs[name] = node.getAttribute(name);
      this.nodeStates.set(node, { attrs: savedAttrs, text: node.innerText });
    },
    restoreAll() {
      // 先卸载倍速/暂停拦截包装，避免还原时被拦截
      RateUnlock.uninstallAll();
      PauseGuard.uninstallAll();
      for (const [media, state] of this.mediaStates) {
        try {
          media.playbackRate = state.playbackRate;
          media.volume = state.volume;
          media.muted = state.muted;
          media.defaultMuted = state.defaultMuted;
        } catch (_) { /* 单个对象还原失败不影响其余对象 */ }
      }
      this.mediaStates.clear();
      for (const [node, state] of this.nodeStates) {
        try {
          for (const [name, value] of Object.entries(state.attrs)) {
            if (value === null) node.removeAttribute(name);
            else node.setAttribute(name, value);
          }
          node.innerText = state.text;
        } catch (_) { }
      }
      this.nodeStates.clear();
      if (this.screenCheckUndo) {
        this.screenCheckUndo();
        this.screenCheckUndo = null;
      }
    }
  };

  // ---- 播放器工具 ----
  const Player = {
    isNearEnd(media, threshold = 1) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const currentTime = Number(media.currentTime || 0);
      return Number.isFinite(duration) && duration > 1 && currentTime > 0 && duration - currentTime <= threshold;
    },
    // 接管媒体并设速：autoplay 为 true 时先启动播放并静音（音频/内嵌视频路径）
    applySpeed(media, autoplay = false) {
      if (Session.isStopped()) return;
      const conf = Store.getRateConf();
      const target = media || document.querySelector('video') || document.querySelector('audio');
      if (!target) return;
      // 倍速回写拦截必须先于首次设速安装：设速后限速器就会开始回写
      RateUnlock.ensure(target);
      // 记录原值，停止刷课时还原
      PageRestore.snapshotMedia(target);
      if (autoplay) {
        target.play();
        target.volume = 0;
      }
      const rate = conf.targetRate;
      const rateText = Number(rate).toFixed(2);
      const speedBtn = document.querySelector('xt-speedlist xt-button') || document.getElementsByTagName('xt-speedlist')[0]?.firstElementChild?.firstElementChild;
      const speedWrap = document.getElementsByTagName('xt-speedbutton')[0];
      if (conf.buttonSetEnabled && speedBtn && speedWrap && target.tagName.toLowerCase() === 'video') {
        PageRestore.snapshotNode(speedBtn, ['data-speed', 'keyt']);
        speedBtn.setAttribute('data-speed', rate);
        speedBtn.setAttribute('keyt', rateText);
        speedBtn.innerText = `${rateText}X`;
        const mousemove = document.createEvent('MouseEvent');
        mousemove.initMouseEvent('mousemove', true, true, unsafeWindow, 0, 10, 10, 10, 10, 0, 0, 0, 0, 0, null);
        speedWrap.dispatchEvent(mousemove);
        speedBtn.click();
      } else if (conf.directSetEnabled) {
        target.playbackRate = rate;
      }
    },
    mute() {
      if (Session.isStopped()) return;
      const muteBtn = document.querySelector('#video-box > div > xt-wrap > xt-controls > xt-inner > xt-volumebutton > xt-icon');
      if (muteBtn) muteBtn.click();
      const video = document.querySelector('video');
      if (video) {
        PageRestore.snapshotMedia(video);
        video.volume = 0;
      }
    },
    // 暂停拦截：刷课期间把 pause 替换为空方法，而非“检测到暂停再自动播放”（后者会与页面暂停互相打架）
    // 停止刷课/视频结束/临近结尾/任务完成时放行真实暂停
    blockPause(media, shouldResume = () => true) {
      if (!media) return () => { };
      const allowPause = () => Session.isStopped() || media.ended || this.isNearEnd(media) || !shouldResume();
      PauseGuard.install(media, allowPause);
      // 启动播放（仅需一次；之后页面的暂停动作直接被拦截，无需反复检测恢复）
      let retryTimer = 0;
      const startPlay = () => {
        if (allowPause()) return;
        media.play().catch(e => {
          if (allowPause()) return;
          console.warn('自动播放失败:', e);
          retryTimer = setTimeout(startPlay, 3000);
        });
      };
      startPlay();
      return () => {
        clearTimeout(retryTimer);
        PauseGuard.uninstall(media);
      };
    },
    waitForEnd(media, timeout = 0) {
      return new Promise(resolve => {
        if (!media) return resolve();
        if (media.ended) return resolve();
        let timer;
        let stopTimer;
        const finish = () => {
          clearTimeout(timer);
          clearInterval(stopTimer);
          media.removeEventListener('ended', onEnded);
          resolve();
        };
        const onEnded = () => finish();
        media.addEventListener('ended', onEnded, { once: true });
        // 停止刷课时提前结束等待，让调用流程尽快收尾
        stopTimer = setInterval(() => { if (Session.isStopped()) finish(); }, 500);
        if (timeout > 0) {
          timer = setTimeout(finish, timeout);
        }
      });
    }
  };

  // ---- ai-workspace 路由工具 ----
  const AiWorkspace = {
    normalizeText(text) {
      return String(text || '').replace(/\s+/g, ' ').trim();
    },
    isVisibleElement(element) {
      if (!element || element.nodeType !== 1) return false;
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0;
    },
    getRoute() {
      const match = location.pathname.match(/^\/ai-workspace\/lms-graph\/([^/]+)\/([^/]+)\/([^/?#]+)/);
      if (!match) return null;
      const [, classroomId, type, leafId] = match;
      const query = new URLSearchParams(location.search);
      return {
        classroomId,
        type,
        leafId,
        nodeId: query.get('node_id') || ''
      };
    },
    getMedia() {
      // 选取可见的 video 或任意 audio 作为接管目标
      const candidates = [...document.querySelectorAll('video, audio')].filter(media => {
        if (!(media instanceof HTMLMediaElement)) return false;
        const rect = media.getBoundingClientRect();
        return (rect.width > 0 && rect.height > 0) || media.tagName.toLowerCase() === 'audio';
      });
      if (!candidates.length) return document.querySelector('video') || document.querySelector('audio');
      const score = media => {
        const rect = media.getBoundingClientRect();
        const area = rect.width * rect.height;
        const playingBoost = !media.paused && !media.ended ? 1_000_000 : 0;
        const currentBoost = Number(media.currentTime || 0);
        return playingBoost + area + currentBoost;
      };
      return [...candidates].sort((a, b) => score(b) - score(a))[0];
    },
    isPlayerDone(media, { startTime = 0, minPlayedDelta = 0 } = {}) {
      if (!media) return false;
      const currentTime = Number(media?.currentTime || 0);
      const duration = Number(media?.duration || 0);
      const playedDelta = Math.max(0, currentTime - startTime);
      if (playedDelta < minPlayedDelta) return false;
      if (media?.ended) return true;
      if (duration > 1 && currentTime > 0 && duration - currentTime <= 1) return true;
      const display = document.querySelector('.xt_video_player_current_time_display')?.innerText?.trim() || '';
      const [current, total] = display.split(' / ').map(text => text?.trim());
      return Boolean(playedDelta >= minPlayedDelta && current && total && current === total);
    },
    keepAlive(shouldResume = () => true) {
      let lastMedia = null;
      const tick = () => {
        if (!shouldResume() || Session.isStopped()) return;
        const media = this.getMedia();
        if (!media) return;
        if (lastMedia !== media) {
          lastMedia = media;
          // 暂停拦截随媒体更换迁移：pause 被替换为空方法，无需“检测到暂停再自动播放”
          PauseGuard.install(media, () => Session.isStopped() || media.ended || Player.isNearEnd(media) || !shouldResume());
        }
        // 记录原值，停止刷课时还原
        PageRestore.snapshotMedia(media);
        media.muted = true;
        media.defaultMuted = true;
        media.volume = 0;
        // 解锁包装随媒体更换迁移（幂等，重复调用无副作用）
        RateUnlock.ensure(media);
        // 倍速保活：定时恢复被页面重置的倍速，受“倍速保活”与“直设媒体倍速”双开关控制
        const rateConf = Store.getRateConf();
        if (rateConf.keepAliveEnabled && rateConf.directSetEnabled) {
          media.playbackRate = rateConf.targetRate;
        }
      };
      const timer = setInterval(tick, 500);
      document.addEventListener('visibilitychange', tick);
      window.addEventListener('focus', tick);
      tick();
      return () => {
        clearInterval(timer);
        if (lastMedia) PauseGuard.uninstall(lastMedia);
        document.removeEventListener('visibilitychange', tick);
        window.removeEventListener('focus', tick);
      };
    },
    getActiveLeafTitle() {
      return document.querySelector('.leaf-item.is-active')?.innerText?.replace(/\s+/g, ' ').trim() || '';
    },
    // 定位作业容器：先查本页，找不到再查同源 iframe
    getExerciseContainer() {
      const findIn = doc => doc.querySelector('#app .container-body .container-problem')
        || doc.querySelector('#app .container-problem')
        || doc.querySelector('.container-problem')
        || null;
      const local = findIn(document);
      if (local) return local;
      for (const frame of document.querySelectorAll('iframe')) {
        try {
          const doc = frame.contentDocument;
          if (!doc?.body) continue;
          if (
            doc.querySelector('.container-problem')
            || doc.querySelector('.subject-item')
            || doc.querySelector('.item-body')
          ) {
            return findIn(doc);
          }
        } catch (_) {
          // 跨域 iframe 无法访问，跳过
        }
      }
      return null;
    },
    getExerciseQuestionTabs(root = this.getExerciseContainer()) {
      if (!root) return [];
      // 题号列表在作业容器外的侧栏（.problems-aside）里，需要向上找到 .container-body 再查
      const scope = root.closest?.('.container-body') || root.closest?.('.problem-box') || root;
      const collect = selector => {
        const all = [...scope.querySelectorAll(selector)]
          .filter((el, index, arr) => arr.indexOf(el) === index && this.isVisibleElement(el));
        // 排除包含其它候选的容器节点，避免把整块题目区当成一个“题号”
        const tabs = all.filter(el => !all.some(other => other !== el && el.contains(other)));
        return tabs.filter(el => {
          const text = this.normalizeText(el.innerText);
          // 作答后题号文案可能追加“已完成/回答正确”等状态，限制放宽到 40 字
          return text && text.length <= 40;
        });
      };
      // 精确选择器优先；命中即返回，避免把题目正文的 .subject-item 误当成题号
      const precise = collect('.subject-item.J_order, .problem-index-item, .question-index-item');
      if (precise.length) return precise;
      return collect('[class*="subject-item"], [class*="problem-index"], [class*="question-index"]');
    },
    getExerciseQuestionBody(root = this.getExerciseContainer()) {
      if (!root) return null;
      const itemType = root.querySelector('.item-type');
      if (itemType?.parentElement && this.isVisibleElement(itemType.parentElement)) return itemType.parentElement;
      const selectors = [
        '.item-body',
        '.problem-content',
        '.question-content',
        '.problem-main',
        '.problem-body',
        '.question-body',
        '[class*="problem-content"]',
        '[class*="question-content"]',
        '[class*="problem-body"]',
        '[class*="question-body"]'
      ];
      for (const selector of selectors) {
        const match = [...root.querySelectorAll(selector)].find(el => this.isVisibleElement(el));
        if (match) return match;
      }
      return root;
    },
    // 已作答判定：只看明确的“已提交”禁用态与状态文本。
    // 不再用裸 button[disabled] 兜底——未选选项时被禁用的“提交”按钮会把整道题误判成已完成
    isExerciseAnswered(root = this.getExerciseContainer()) {
      if (!root) return false;
      const disabled = root.querySelector('.el-button.el-button--info.is-disabled.is-plain');
      if (disabled && this.isVisibleElement(disabled)) return true;
      // 已提交/已作答的按钮文案也算完成，比裸 button[disabled] 精确，不受“未选选项时提交按钮禁用”影响
      const buttons = [...root.querySelectorAll('button, .el-button')];
      const answeredBtn = buttons.find(el => /已提交|已作答|已完成/.test(this.normalizeText(el.innerText || '')));
      if (answeredBtn) return true;
      // 通用兜底：提交按钮被禁用且已有选项被勾选，说明本题已提交（未选选项时提交按钮即使禁用也不误判）
      const checked = root.querySelector('input[type="radio"]:checked, input[type="checkbox"]:checked, .el-radio.is-checked, .el-checkbox.is-checked, [role="radio"][aria-checked="true"], [role="checkbox"][aria-checked="true"]');
      const disabledSubmit = buttons.find(el => /提交|保存/.test(this.normalizeText(el.innerText || ''))
        && (el.disabled || /is-disabled/.test(el.className || '')));
      if (checked && disabledSubmit) return true;
      const statusSelectors = [
        '.result',
        '.status',
        '.answer-status',
        '[class*="result"]',
        '[class*="status"]'
      ];
      for (const selector of statusSelectors) {
        const statusNode = [...root.querySelectorAll(selector)]
          .find(el => this.isVisibleElement(el) && /已完成|已作答|已提交|回答正确|回答错误/.test(this.normalizeText(el.innerText)));
        if (statusNode) return true;
      }
      return false;
    },
    // 选项元素：题干内按优先级定位一次，选项计数与点选复用同一批元素，避免重复扫描 DOM
    getExerciseOptions(root = this.getExerciseContainer()) {
      if (!root) return [];
      const listContainer = root.querySelector('.list-inline.list-unstyled-radio')
        || root.querySelector('.list-unstyled.list-unstyled-radio')
        || root.querySelector('.list-unstyled')
        || root.querySelector('ul.list')
        || root.querySelector('[class*="option-list"]')
        || root.querySelector('[class*="answer-list"]')
        || root.querySelector('ul')
        || root.querySelector('[role="radiogroup"]');
      if (!listContainer) return [];
      return [...listContainer.querySelectorAll('li, .option-item, .answer-item, [class*="option-item"], [class*="answer-item"]')];
    },
    // 题目指纹：题干全文。用全文而不是前缀，避免共用同一段材料的题目前缀相同导致切题判断失效；
    // 同时剔除“已提交/回答正确/正确答案：A”这类作答状态文案，避免它们被误判成切换了题目
    getExerciseFingerprint(root = this.getExerciseContainer()) {
      const questionRoot = this.getExerciseQuestionBody(root);
      const text = this.normalizeText(questionRoot?.innerText || '');
      return text
        .replace(/已提交|已作答|已完成|回答正确|回答错误/g, '')
        .replace(/(?:正确答案|你的答案)[：:]?\s*[A-Fa-f、,，\s]*/g, '')
        .trim();
    },
    // 提交后的二次确认弹窗：仅在弹窗文本包含“提交”时点确定，避免误点其它弹窗
    confirmSubmitDialog(root = this.getExerciseContainer()) {
      const docs = [document];
      const ownerDoc = root?.ownerDocument;
      if (ownerDoc && ownerDoc !== document) docs.push(ownerDoc);
      for (const doc of docs) {
        const boxes = doc.querySelectorAll('.el-message-box__wrapper, .el-dialog__wrapper');
        for (const box of boxes) {
          if (!this.isVisibleElement(box)) continue;
          if (!this.normalizeText(box.innerText || '').includes('提交')) continue;
          const confirmBtn = [...box.querySelectorAll('button')]
            .find(btn => this.isVisibleElement(btn) && /^(确定|确认|提交|好的)/.test(this.normalizeText(btn.innerText || '')));
          if (confirmBtn) {
            confirmBtn.click();
            return true;
          }
        }
      }
      return false;
    }
  };

  // ---- 防切屏 ----
  function preventScreenCheck() {
    const win = unsafeWindow;
    // 幂等安装：重复调用不再叠加包装，并登记还原入口（停止刷课时恢复页面原行为）
    if (PageRestore.screenCheckUndo) return;
    const blackList = new Set(['visibilitychange', 'blur', 'pagehide']);
    const origWinAdd = win.addEventListener;
    const origDocAdd = document.addEventListener;
    win._addEventListener = origWinAdd;
    win.addEventListener = (...args) => blackList.has(args[0]) ? undefined : win._addEventListener(...args);
    document._addEventListener = origDocAdd;
    document.addEventListener = (...args) => blackList.has(args[0]) ? undefined : document._addEventListener(...args);
    // 属性遮蔽声明为可配置，便于停止刷课时删除还原
    Object.defineProperties(document, {
      hidden: { value: false, configurable: true },
      visibilityState: { value: 'visible', configurable: true },
      hasFocus: { value: () => true, configurable: true },
      onvisibilitychange: { get: () => undefined, set: () => { }, configurable: true },
      onblur: { get: () => undefined, set: () => { }, configurable: true }
    });
    Object.defineProperties(win, {
      onblur: { get: () => undefined, set: () => { }, configurable: true },
      onpagehide: { get: () => undefined, set: () => { }, configurable: true }
    });
    PageRestore.screenCheckUndo = () => {
      try {
        win.addEventListener = origWinAdd;
        delete win._addEventListener;
      } catch (_) { /* 尽力还原 */ }
      try {
        document.addEventListener = origDocAdd;
        delete document._addEventListener;
      } catch (_) { }
      for (const key of ['hidden', 'visibilityState', 'hasFocus', 'onvisibilitychange', 'onblur']) {
        try { delete document[key]; } catch (_) { }
      }
      for (const key of ['onblur', 'onpagehide']) {
        try { delete win[key]; } catch (_) { }
      }
    };
  }

  // ---- 字体反爬：FontFace 捕获与跨 frame 共享 ----
  const FontCapture = {
    // 共享存储挂在顶层窗口：{ fonts: [], pending: [] }
    get shared() {
      try {
        const topWin = unsafeWindow.top || unsafeWindow;
        if (!topWin.__yktFontStore) topWin.__yktFontStore = { fonts: [], pending: [] };
        return topWin.__yktFontStore;
      } catch (_) {
        if (!this._local) this._local = { fonts: [], pending: [] };
        return this._local;
      }
    },
    get fonts() { return this.shared.fonts; },
    get pending() { return this.shared.pending; },
    installed: false,
    install() {
      if (this.installed) return;
      this.installed = true;
      const win = unsafeWindow;
      const NativeFontFace = win.FontFace;
      if (!NativeFontFace) return;
      const self = this;
      function HookedFontFace(family, source, descriptors) {
        const font = new NativeFontFace(family, source, descriptors);
        const name = String(family || '');
        if (/decrypt/i.test(name)) {
          self.add(name, String(source || ''));
        }
        return font;
      }
      HookedFontFace.prototype = NativeFontFace.prototype;
      Object.setPrototypeOf(HookedFontFace, NativeFontFace);
      win.FontFace = HookedFontFace;
    },
    // 去重后登记，并启动 base64 转换
    add(family, source) {
      const list = this.fonts;
      if (list.some(f => f.family === family && f.source === source)) return;
      const record = { family, source, dataUrl: null, promise: null };
      record.promise = this.fetchAsDataUrl(record);
      list.push(record);
      this.pending.push(record.promise);
      console.log('[字体破解] 捕获解密字体:', family, source.slice(0, 80));
    },
    // 把字体 source 转成 base64 data URL：外部 URL 在克隆文档里加载是异步的，
    // html2canvas 不等它，会直接回退到系统字体，截出乱码
    fetchAsDataUrl(record) {
      return new Promise(resolve => {
        try {
          if (/^url\(["']?data:/i.test(record.source)) {
            record.dataUrl = record.source;
            resolve();
            return;
          }
          const m = record.source.match(/url\(["']?([^"')]+)["']?\)/);
          if (!m) { resolve(); return; }
          const url = m[1];
          GM_xmlhttpRequest({
            method: 'GET',
            url,
            responseType: 'arraybuffer',
            onload: res => {
              try {
                if (res.status === 200 && res.response) {
                  const bytes = new Uint8Array(res.response);
                  let binary = '';
                  const chunk = 0x8000;
                  for (let i = 0; i < bytes.length; i += chunk) {
                    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
                  }
                  const b64 = btoa(binary);
                  // 字体 URL 无扩展名且响应头可能是 application/octet-stream，
                  // 直接读文件头 magic number 判断真实格式，否则浏览器不按字体解析
                  let mime = 'font/woff2';
                  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
                  if (magic === 'wOF2') mime = 'font/woff2';
                  else if (magic === 'wOFF') mime = 'font/woff';
                  else if (magic === 'OTTO') mime = 'font/otf';
                  else if (bytes[0] === 0x00 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) mime = 'font/ttf';
                  else if (magic === 'true' || magic === 'ttcf') mime = 'font/ttf';
                  record.dataUrl = `url("data:${mime};base64,${b64}")`;
                  console.log('[字体破解] 字体已转 base64:', record.family, Math.round(b64.length / 1024) + 'KB', 'magic:', magic, 'mime:', mime);
                }
              } catch (e) {
                console.warn('[字体破解] 转换失败:', e);
              }
              resolve();
            },
            onerror: () => resolve(),
            ontimeout: () => resolve()
          });
        } catch (e) {
          console.warn('[字体破解] 下载异常:', e);
          resolve();
        }
      });
    },
    // 等所有字体下载转换完成（含其它 frame 里发起的）
    async ensureReady() {
      const list = this.fonts;
      const jobs = list.filter(r => r.promise).map(r => r.promise);
      if (jobs.length) await Promise.all(jobs);
    },
    // 把字体注入指定文档；优先用 base64，避免克隆文档异步加载
    injectInto(doc) {
      if (!doc?.head) return;
      for (const { family, source, dataUrl } of this.fonts) {
        try {
          const style = doc.createElement('style');
          style.textContent = `@font-face{font-family:'${family}';src:${dataUrl || source};font-display:block;}`;
          doc.head.appendChild(style);
        } catch (e) {
          console.warn('[字体破解] 注入失败:', family, e);
        }
      }
    }
  };
  FontCapture.install();

  // ---- 字体反混淆：字形哈希匹配还原题目文本 ----
  // 方案与哈希表来自 novob/yuketang-deobfuscator
  // https://github.com/novob/yuketang-deobfuscator
  //
  // The MIT License (MIT)
  // Copyright (c) 2026 novob
  //
  // Permission is hereby granted, free of charge, to any person obtaining a copy
  // of this software and associated documentation files (the "Software"), to deal
  // in the Software without restriction, including without limitation the rights
  // to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  // copies of the Software, and to permit persons to whom the Software is
  // furnished to do so, subject to the following conditions:
  //
  // The above copyright notice and this permission notice shall be included in
  // all copies or substantial portions of the Software.
  //
  // THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
  // IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
  // FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  // AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
  // LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
  // OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
  // THE SOFTWARE.
  const FontDeobfuscator = {
    mapData: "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",
    hashMap: null,
    decoding: null,
    cache: new Map(), // fontUrl -> mapping
    async decodeMap() {
      if (this.hashMap) return this.hashMap;
      if (this.decoding) return this.decoding;
      this.decoding = (async () => {
        const raw = atob(this.mapData);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        const ds = new DecompressionStream('gzip');
        const writer = ds.writable.getWriter();
        writer.write(bytes);
        writer.close();
        const ab = await new Response(ds.readable).arrayBuffer();
        const buf = new Uint8Array(ab);
        const map = {};
        for (let i = 0; i + 10 < buf.length; i += 11) {
          let hash = '';
          for (let j = 0; j < 8; j++) hash += buf[i + j].toString(16).padStart(2, '0');
          const delta = (buf[i + 8] << 16) | (buf[i + 9] << 8) | buf[i + 10];
          map[hash] = delta + 0x3400;
        }
        this.hashMap = map;
        console.log('[字体还原] 映射表已加载:', Object.keys(map).length, '条');
        return map;
      })();
      return this.decoding;
    },
    async hashCommands(commands) {
      let str = '';
      for (const cmd of commands) {
        const entries = Object.entries(cmd).sort((a, b) => {
          if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
          return a[1] < b[1] ? -1 : 1;
        });
        for (const [k, v] of entries) str += String(k) + String(v);
      }
      const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
      const bytes = new Uint8Array(buf);
      let hash = '';
      for (let i = 0; i < 8; i++) hash += bytes[i].toString(16).padStart(2, '0');
      return hash;
    },
    getFontUrl(doc) {
      for (const s of doc.querySelectorAll('style')) {
        if (/font-family:\s*["']exam-data-decrypt-font["']/.test(s.innerHTML)) {
          const m = s.innerHTML.match(/url\(["']?(.+?)["']?\)/);
          if (m) return m[1];
        }
      }
      try {
        for (const sheet of doc.styleSheets) {
          try {
            for (const rule of sheet.cssRules) {
              if (rule instanceof CSSFontFaceRule) {
                const src = rule.style.src || '';
                if (src.includes('exam_font') || src.includes('exam-data-decrypt-font')) {
                  const m = src.match(/url\(["']?(.+?)["']?\)/);
                  if (m) return m[1];
                }
              }
            }
          } catch (_) { }
        }
      } catch (_) { }
      return null;
    },
    loadFont(url) {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          responseType: 'arraybuffer',
          onload: res => {
            try {
              if (res.status === 200) resolve(opentype.parse(res.response));
              else reject(new Error('HTTP ' + res.status));
            } catch (e) { reject(e); }
          },
          onerror: reject,
          ontimeout: reject
        });
      });
    },
    async buildMapping(font, hashMap) {
      const mapping = {};
      let matched = 0, unmatched = 0;
      for (let i = 0; i < font.glyphs.length; i++) {
        const g = font.glyphs.get(i);
        if (!g.unicodes || !g.unicodes.length) continue;
        const cp = g.unicodes[0];
        if (cp < 0x4E00 || cp > 0x9FFF) continue;
        const hash = await this.hashCommands(g.path.commands);
        const orig = hashMap[hash];
        if (orig !== undefined) { mapping[cp] = orig; matched++; }
        else unmatched++;
      }
      console.log('[字体还原] 字形匹配:', matched, '未匹配:', unmatched);
      return mapping;
    },
    async getMapping(doc) {
      const url = this.getFontUrl(doc);
      if (!url) return null;
      if (this.cache.has(url)) return this.cache.get(url);
      const hashMap = await this.decodeMap();
      const font = await this.loadFont(url);
      const mapping = await this.buildMapping(font, hashMap);
      this.cache.set(url, mapping);
      return mapping;
    },
    // 还原 element 内的混淆文本；成功后元素显示真实汉字，innerText 可直接使用
    async deobfuscate(element) {
      if (!element) return false;
      const doc = element.ownerDocument || document;
      let mapping = null;
      try { mapping = await this.getMapping(doc); } catch (e) { console.warn('[字体还原] 失败:', e); return false; }
      if (!mapping || !Object.keys(mapping).length) return false;

      let targets = [...element.querySelectorAll('.xuetangx-com-encrypted-font')];
      if (!targets.length) {
        targets = [...element.querySelectorAll('*')].filter(el => {
          try { return getComputedStyle(el).fontFamily.includes('exam-data-decrypt-font'); } catch (_) { return false; }
        });
      }
      if (!targets.length) return false;

      let replaced = 0;
      for (const host of targets) {
        // 关掉混淆字体，否则真实字符会被字体再映射一次
        host.style.setProperty('font-family', '"Microsoft YaHei", "PingFang SC", sans-serif', 'important');
        const walker = doc.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        for (const node of nodes) {
          const text = node.textContent;
          let out = '', changed = false;
          for (const ch of text) {
            const code = ch.codePointAt(0);
            if (mapping[code] !== undefined) { out += String.fromCodePoint(mapping[code]); changed = true; }
            else out += ch;
          }
          if (changed) { node.textContent = out; replaced++; }
        }
      }
      console.log('[字体还原] 替换文本节点:', replaced);
      return replaced > 0;
    }
  };

  // ---- OCR & AI ----
  const Solver = {
    // 解析答题模式：OCR 开启走 OCR 识别（原行为），关闭即认为模型支持图片输入，截图直传
    resolveAnswerMode() {
      return Store.getFeatureConf().useOCR ? 'ocr' : 'vision';
    },
    // 两条路径共用的截图逻辑：按元素尺寸动态选缩放（最长边不超过 maxSide）。
    // 固定 2 倍渲染整块题目 DOM 会在长题目上产生巨大的 canvas，造成明显卡顿
    // 诊断日志：集中收集到 window.__yktDiag，可在控制台执行
    // copy(JSON.stringify(window.__yktDiag, null, 2)) 一次性复制全部记录
    diag(record) {
      unsafeWindow.__yktDiag = unsafeWindow.__yktDiag || [];
      unsafeWindow.__yktDiag.push(record);
      console.log('[答题诊断]', record);
    },
    // 从题目元素中提取可读文本：KaTeX/MathJax 公式转成 LaTeX 源码，避开字体映射导致的乱码
    extractQuestionText(element) {
      if (!element) return '';
      const doc = element.ownerDocument || document;
      const clone = element.cloneNode(true);
      // 移除 katex-html 视觉渲染层（DOM 文本可能是映射前的乱码），保留 MathML 语义层
      clone.querySelectorAll('.katex-html').forEach(el => el.remove());
      // KaTeX: annotation[encoding="application/x-tex"] 里是原始 LaTeX
      clone.querySelectorAll('annotation[encoding="application/x-tex"], annotation[encoding="application/x-mathml"]').forEach(ann => {
        const latex = (ann.textContent || '').trim();
        if (latex) ann.replaceWith(doc.createTextNode(` [公式: ${latex}] `));
      });
      // MathJax v3/v2: 隐藏的 script 节点或辅助元素
      clone.querySelectorAll('script[type="math/tex"], script[type="math/mml"], mjx-assistive-mml').forEach(node => {
        const tex = (node.textContent || '').trim();
        if (tex) node.replaceWith(doc.createTextNode(` [公式: ${tex}] `));
      });
      return (clone.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
    },
    // 只取公式源码部分，中文文本是字体映射乱码，不能给模型
    extractFormulas(element) {
      if (!element) return '';
      const doc = element.ownerDocument || document;
      const parts = [];
      element.querySelectorAll('annotation[encoding="application/x-tex"]').forEach(ann => {
        const latex = (ann.textContent || '').trim();
        if (latex) parts.push(latex);
      });
      element.querySelectorAll('script[type="math/tex"], mjx-assistive-mml').forEach(node => {
        const tex = (node.textContent || '').trim();
        if (tex) parts.push(tex);
      });
      return [...new Set(parts)].join(' ; ');
    },
    async capture(element, maxSide = 1600) {
      panel.log('正在截图...');
      // 等解密字体下载并转成 base64，否则克隆文档里字体是异步加载的，截图会回退成乱码
      await FontCapture.ensureReady();
      // 字体规则必须注入到元素所属文档：题目可能在 iframe 里，只注入主文档拿不到
      const ownerDoc = element?.ownerDocument || document;
      if (FontCapture.fonts.length) {
        FontCapture.injectInto(ownerDoc);
        try { await ownerDoc.fonts?.ready; } catch (_) { }
      }
      // 验证字体在目标文档里是否真的可用，不可用时截图必然是乱码
      const fontCheck = FontCapture.fonts.map(f => {
        try {
          return { family: f.family, loaded: ownerDoc.fonts?.check(`16px '${f.family}'`) ?? null };
        } catch (_) {
          return { family: f.family, loaded: null };
        }
      });
      const rect = element.getBoundingClientRect();
      const longest = Math.max(rect.width, rect.height, 1);
      const scale = Math.min(2, Math.max(1, maxSide / longest));
      const cs = element ? getComputedStyle(element) : null;
      const fontFaces = [];
      try {
        for (const sheet of document.styleSheets) {
          let rules;
          try { rules = sheet.cssRules; } catch (_) { continue; }
          for (const rule of rules || []) {
            if (rule.type === CSSRule.FONT_FACE_RULE) {
              fontFaces.push({ family: rule.style.fontFamily, src: rule.style.src?.slice(0, 200) });
            }
          }
        }
      } catch (_) { }
      this.diag({
        阶段: '截图目标',
        元素类名: element?.className || '',
        文本: (element?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        宽高: `${Math.round(rect.width)}x${Math.round(rect.height)}`,
        缩放: scale,
        捕获字体数: FontCapture.fonts.length,
        字体加载状态: fontCheck,
        字体族: cs?.fontFamily || '',
        页面字体规则: fontFaces.slice(0, 10)
      });
      const canvas = await html2canvas(element, {
        useCORS: true,
        logging: false,
        scale,
        backgroundColor: '#ffffff',
        // 默认模式：克隆文档后通过 onclone 注入解密字体
        onclone: clonedDoc => {
          if (FontCapture.fonts.length) FontCapture.injectInto(clonedDoc);
        }
      });
      // 诊断：保存实际截图，可在控制台执行 window.open(__yktLastShot) 查看模型看到的图
      try { unsafeWindow.__yktLastShot = canvas.toDataURL('image/png'); } catch (_) { }
      return canvas;
    },
    // OCR worker 复用：Tesseract.recognize 每次调用都会新建 worker 并重新初始化语言包，
    // 连续作答时反复初始化 wasm 非常耗 CPU；这里惰性创建一次并复用
    ocrWorker: null,
    ocrWorkerPromise: null,
    ensureOcrWorker() {
      if (this.ocrWorker) return Promise.resolve(this.ocrWorker);
      if (this.ocrWorkerPromise) return this.ocrWorkerPromise;
      if (typeof Tesseract === 'undefined' || typeof Tesseract.createWorker !== 'function') {
        return Promise.resolve(null);
      }
      const logger = m => {
        if (m.status === 'downloading tesseract lang') {
          console.log(`正在下载语言包 ${(m.progress * 100).toFixed(0)}%`);
        }
      };
      this.ocrWorkerPromise = (async () => {
        const worker = Tesseract.createWorker({ logger });
        await worker.load();
        await worker.loadLanguage('chi_sim');
        await worker.initialize('chi_sim');
        this.ocrWorker = worker;
        return worker;
      })().catch(err => {
        console.error('OCR worker 初始化失败，回退到单次识别:', err);
        this.ocrWorkerPromise = null;
        return null;
      });
      return this.ocrWorkerPromise;
    },
    resetOcrWorker() {
      const worker = this.ocrWorker;
      this.ocrWorker = null;
      this.ocrWorkerPromise = null;
      if (!worker) return;
      try {
        worker.terminate();
      } catch (_) { }
    },
    async recognize(element) {
      if (!element) return '无元素';
      try {
        const canvas = await this.capture(element);
        const worker = await this.ensureOcrWorker();
        panel.log(worker ? '正在 OCR 识别...' : '正在 OCR 识别 (首轮较慢)...');
        const result = worker
          ? await worker.recognize(canvas)
          : await Tesseract.recognize(canvas, 'chi_sim', {
            logger: m => {
              if (m.status === 'downloading tesseract lang') {
                console.log(`正在下载语言包 ${(m.progress * 100).toFixed(0)}%`);
              }
            }
          });
        return String(result?.data?.text || '').replace(/\s+/g, ' ').trim();
      } catch (err) {
        console.error('OCR error:', err);
        // worker 可能已崩溃：丢弃它，下次重新创建
        this.resetOcrWorker();
        panel.log(`OCR 失败: ${err.message || '网络错误'}`);
        return 'OCR识别出错';
      }
    },
    // 截图直传路径：把截图压缩成模型可接受的 JPEG 图片负载
    toImagePayload(canvas) {
      const MAX_SIDE = 1568; // 限制最长边，避免 base64 请求体过大
      let target = canvas;
      const maxSide = Math.max(canvas.width, canvas.height);
      if (maxSide > MAX_SIDE) {
        const ratio = MAX_SIDE / maxSide;
        const scaled = document.createElement('canvas');
        scaled.width = Math.round(canvas.width * ratio);
        scaled.height = Math.round(canvas.height * ratio);
        scaled.getContext('2d').drawImage(canvas, 0, 0, scaled.width, scaled.height);
        target = scaled;
      }
      const dataUrl = target.toDataURL('image/jpeg', 0.85);
      return { base64: dataUrl.split(',')[1], mediaType: 'image/jpeg', dataUrl };
    },
    // 用解密字体把题目文本直接画到 canvas，绕开 html2canvas 克隆文档丢字体的问题。
    // 页面能正常显示，说明「乱码字符 + 解密字体 = 正常字形」，用同一字体在 canvas 上重绘即可。
    async renderTextCanvas(element) {
      const ownerDoc = element?.ownerDocument || document;
      // 字体可能在 iframe 里稍晚加载，等它出现（最多 8 秒）
      if (!FontCapture.fonts.length) {
        await Utils.poll(() => FontCapture.fonts.length > 0, { interval: 300, timeout: 8000 });
      }
      if (!FontCapture.fonts.length) {
        this.diag({ 阶段: '文本重绘跳过', 原因: '未捕获到解密字体' });
        return null;
      }
      await FontCapture.ensureReady();
      FontCapture.injectInto(ownerDoc);
      try { await ownerDoc.fonts?.ready; } catch (_) { }
      const family = FontCapture.fonts[0].family;
      // 显式触发字体加载，fonts.ready 在无待加载项时会立即返回
      try { await ownerDoc.fonts.load(`28px "${family}"`); } catch (_) { }
      const text = (element?.innerText || '').replace(/\u00a0/g, ' ').trim();
      if (!text) return null;

      const fontSize = 28, lineHeight = 44, padding = 24, maxWidth = 900;
      const canvas = ownerDoc.createElement('canvas');
      const ctx = canvas.getContext('2d');
      ctx.font = `${fontSize}px "${family}"`;

      // 先按换行拆行，再按宽度折行
      const wrapped = [];
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        let cur = '';
        for (const ch of line) {
          if (cur && ctx.measureText(cur + ch).width > maxWidth) {
            wrapped.push(cur);
            cur = ch;
          } else {
            cur += ch;
          }
        }
        if (cur) wrapped.push(cur);
      }
      if (!wrapped.length) return null;

      const width = maxWidth + padding * 2;
      const height = wrapped.length * lineHeight + padding * 2;
      canvas.width = width;
      canvas.height = height;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#000000';
      ctx.font = `${fontSize}px "${family}"`;
      ctx.textBaseline = 'top';
      wrapped.forEach((line, i) => ctx.fillText(line, padding, padding + i * lineHeight));
      this.diag({ 阶段: '文本重绘', 字体: family, 行数: wrapped.length, 宽高: `${width}x${height}` });
      return canvas;
    },
    // 按模式准备题目输入：vision 返回图片负载，ocr 返回 OCR 文本；失败或过短返回 null
    // 两种路径都附带 extractedText（页面提取的题目文本/LaTeX），供 prompt 使用
    async prepareQuestion(element, mode = 'ocr') {
      if (!element) return null;
      // 只提取公式源码；中文文本是字体映射乱码，不传给模型
      const extractedText = this.extractFormulas(element);
      this.diag({ 阶段: '页面提取公式', 内容: extractedText.slice(0, 500) });

      // 优先还原字体混淆：成功则直接拿真实文本，比截图/OCR 都可靠
      let deobfOk = false;
      try { deobfOk = await FontDeobfuscator.deobfuscate(element); } catch (e) { console.warn('字体还原异常:', e); }
      if (deobfOk) {
        const realText = (element.innerText || '').replace(/\s+/g, ' ').trim();
        if (realText.length > 5) {
          this.diag({ 阶段: '字体还原成功', 文本: realText.slice(0, 300) });
          return { kind: 'text', text: realText, extractedText };
        }
      }
      this.diag({ 阶段: '字体还原未生效', 回退模式: mode });

      if (mode === 'vision') {
        try {
          const canvas = await this.capture(element, 1568);
          const payload = this.toImagePayload(canvas);
          payload.kind = 'image';
          payload.extractedText = extractedText;
          return payload;
        } catch (err) {
          console.error('Screenshot error:', err);
          panel.log(`截图失败: ${err.message || '网络错误'}`);
          return null;
        }
      }
      const text = await this.recognize(element);
      const valid = (text && text !== 'OCR识别出错' && text.length > 5) ? text : null;
      return valid
        ? { kind: 'text', text: valid, extractedText }
        : (extractedText.length > 5 ? { kind: 'text', text: extractedText, extractedText } : null);
    },
    // OCR 文本路径提示词（公式源码作为补充）
    buildTextPrompt(ocrText, optionCount, extractedText = '') {
      const maxChar = String.fromCharCode(65 + optionCount - 1);
      const rangeStr = optionCount ? `A-${maxChar}` : 'A-D';
      const formulaPart = extractedText
        ? `\n题目中的数学公式（LaTeX 源码）：${extractedText}\n`
        : '';
      return `
你是专业做题助手，请判断题型后给出答案。
强约束：
1) 本题只有 ${optionCount || '若干'} 个选项，范围 ${rangeStr}
2) 忽略 OCR 错误的选项字母，按出现顺序映射 A/B/C/D...
3) 输出格式必须包含“正确答案：”前缀，例如 正确答案：A 或 正确答案：ABD 或 正确答案：对/错
题目内容：
${ocrText}
${formulaPart}`;
    },
    // 截图直传路径提示词（公式源码作为补充）
    buildVisionPrompt(optionCount, extractedText = '') {
      const maxChar = String.fromCharCode(65 + optionCount - 1);
      const rangeStr = optionCount ? `A-${maxChar}` : 'A-D';
      const formulaPart = extractedText
        ? `\n题目中的数学公式（LaTeX 源码）：${extractedText}\n请结合截图与公式源码作答。\n`
        : '';
      return `
你是专业做题助手，请直接分析题目截图，判断题型后给出答案。
强约束：
1) 本题只有 ${optionCount || '若干'} 个选项，范围 ${rangeStr}
2) 以截图中选项出现顺序为准，映射 A/B/C/D...
3) 输出格式必须包含“正确答案：”前缀，例如 正确答案：A 或 正确答案：ABD 或 正确答案：对/错
${formulaPart}`;
    },
    async askAI(question, optionCount = 0) {
      const saved = Store.getAIConf();
      const API_URL = saved.url;
      const API_KEY = saved.key;
      const MODEL_NAME = saved.model;
      const API_FORMAT = saved.apiFormat || 'openai';
      const AUTH_METHOD = saved.authMethod || 'bearer';
      // question 统一为 { kind: 'image'|'text', ... }，兼容旧的字符串与纯图片对象
      const kind = question && question.kind
        ? question.kind
        : (question && typeof question === 'object' && !question.text ? 'image' : 'text');
      const isImage = kind === 'image';
      const extractedText = question?.extractedText || '';
      const questionText = typeof question === 'string' ? question : (question?.text || '');
      return new Promise((resolve, reject) => {
        if (!API_KEY || API_KEY.includes('sk-xxxx')) {
          const msg = '⚠️ 请在 [AI配置] 中填写有效的 API Key';
          panel.log(msg);
          reject(msg);
          return;
        }
        const prompt = isImage
          ? this.buildVisionPrompt(optionCount, extractedText)
          : this.buildTextPrompt(questionText, optionCount, extractedText);
        const systemPrompt = isImage
          ? "你是一个只输出答案的助手。请根据题目截图作答，判断题输出'对'或'错'，选择题输出字母。"
          : "你是一个只输出答案的助手。判断题输出'对'或'错'，选择题输出字母。";
        // 图片路径用多模态 content 数组承载截图，文本路径保持纯文本
        const userContent = isImage
          ? [
            { type: 'text', text: prompt },
            API_FORMAT === 'anthropic'
              ? { type: 'image', source: { type: 'base64', media_type: question.mediaType, data: question.base64 } }
              : { type: 'image_url', image_url: { url: question.dataUrl } }
          ]
          : prompt;

        // 构建认证 header
        const authHeader = AUTH_METHOD === 'x-api-key'
          ? { 'x-api-key': API_KEY }
          : { 'Authorization': `Bearer ${API_KEY}` };

        if (API_FORMAT === 'anthropic') {
          // Anthropic API 格式
          const headers = {
            'Content-Type': 'application/json',
            ...authHeader
          };
          // 只有原生 Anthropic API 才需要 anthropic-version，代理通常不需要
          if (API_URL.includes('api.anthropic.com')) {
            headers['anthropic-version'] = '2023-06-01';
          }
          const requestBody = {
            model: MODEL_NAME,
            max_tokens: 1024,
            system: systemPrompt,
            messages: [
              { role: 'user', content: userContent }
            ]
          };
          // 调试日志
          console.log('[AI请求] URL:', API_URL);
          console.log('[AI请求] Headers:', headers);
          console.log('[AI请求] Body:', requestBody);
          Solver.diag({
            阶段: 'AI请求',
            格式: 'anthropic',
            URL: API_URL,
            模型: MODEL_NAME,
            选项数: optionCount,
            内容类型: isImage ? '图片' : '文本',
            文本内容: isImage ? undefined : questionText,
            页面提取文本: extractedText.slice(0, 500),
            图片长度: isImage ? question.base64.length : undefined
          });
          panel.log(`请求 ${API_URL}...`);
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers,
            data: JSON.stringify(requestBody),
            timeout: 120000, // 120秒，思考模型需要更长响应时间
            onload: res => {
              console.log('[AI响应] Status:', res.status);
              console.log('[AI响应] Response:', res.responseText);
              Solver.diag({
                阶段: 'AI响应',
                格式: 'anthropic',
                HTTP状态: res.status,
                原文: res.responseText?.slice(0, 2000)
              });
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  // Anthropic 返回格式: content[0].text
                  const answerText = json.content?.[0]?.text || json.choices?.[0]?.message?.content;
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status} - ${res.responseText}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        } else {
          // OpenAI API 格式（默认）
          // 诊断：记录发给模型的题目内容。图片只记长度和前缀，文本完整记录
          Solver.diag({
            阶段: 'AI请求',
            格式: 'openai',
            URL: API_URL,
            模型: MODEL_NAME,
            选项数: optionCount,
            内容类型: isImage ? '图片' : '文本',
            文本内容: isImage ? undefined : questionText,
            页面提取文本: extractedText.slice(0, 500),
            图片长度: isImage ? question.base64.length : undefined
          });
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers: {
              'Content-Type': 'application/json',
              ...authHeader
            },
            data: JSON.stringify({
              model: MODEL_NAME,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent }
              ],
              temperature: 0.1
            }),
            timeout: 120000, // 120秒，思考模型需要更长响应时间
            onload: res => {
              Solver.diag({
                阶段: 'AI响应',
                格式: 'openai',
                HTTP状态: res.status,
                原文: res.responseText?.slice(0, 2000)
              });
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  const answerText = json.choices[0].message.content;
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        }
      });
    },
    // 返回 { selected, submitted, fingerprint }：
    // selected 是否点选了选项，submitted 是否点到可用的提交按钮，
    // fingerprint 为“选完选项、点击提交之前”的题目指纹，供调用方判断页面是否自动切题
    async autoSelectAndSubmit(aiResponse, itemBodyElement, options = null) {
      const responseText = String(aiResponse || '');
      Solver.diag({ 阶段: 'AI返回原文', 内容: responseText.slice(0, 1000) });
      // 兼容“正确答案：A”“正确答案是 A”“答案：A、B”等常见写法
      const match = responseText.match(/(?:正确|参考)?答案(?:[：:]|为|是)?\s*([A-Fa-f]+(?:[\s,，、]*[A-Fa-f]+)*|[对错]|正确|错误)/);
      if (!match) {
        Solver.diag({ 阶段: '答案提取失败', 原文: responseText.slice(0, 1000) });
        panel.log('⚠️ 未提取到有效选项，请人工检查');
        return { selected: false, submitted: false, fingerprint: '' };
      }
      let answerRaw = match[1].replace(/[\s,，、]/g, '').trim();
      const map = { 'A': 0, 'B': 1, 'C': 2, 'D': 3, 'E': 4, 'F': 5 };
      let targetIndices = [];
      if (answerRaw === '对' || answerRaw === '正确') {
        targetIndices = [0];
      } else if (answerRaw === '错' || answerRaw === '错误') {
        targetIndices = [1];
      } else {
        for (const char of answerRaw.toUpperCase()) {
          if (map[char] !== undefined) targetIndices.push(map[char]);
        }
      }
      if (!targetIndices.length) {
        return { selected: false, submitted: false, fingerprint: '' };
      }
      panel.log(`✅ AI 建议选：${answerRaw}`);
      Solver.diag({ 阶段: '答案映射', 原文答案: answerRaw, 目标索引: targetIndices });

      const optionEls = options?.length ? options : AiWorkspace.getExerciseOptions(itemBodyElement);
      Solver.diag({
        阶段: '选项列表',
        数量: optionEls.length,
        选项: optionEls.map((el, i) => ({
          索引: i,
          文本: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80),
          已勾选: (() => {
            const input = el.querySelector('input[type="radio"], input[type="checkbox"]');
            return input ? input.checked : /is-checked/.test(el.className || '');
          })()
        }))
      });
      if (!optionEls.length) {
        panel.log('⚠️ 未找到选项容器');
        return { selected: false, submitted: false, fingerprint: '' };
      }
      // 选项最终状态：先清理多选里残留的草稿选项，再逐个确保目标项被勾选。
      // 站点会恢复草稿勾选态但不写答案，此时点击已勾选项不触发 change，需要补发 change 事件
      const ownerDoc = itemBodyElement.ownerDocument || document;
      const ViewEvent = ownerDoc.defaultView?.Event || Event;
      const clickableOf = option => option.querySelector('label.el-radio') ||
        option.querySelector('label.el-checkbox') ||
        option.querySelector('.el-radio__label') ||
        option.querySelector('.el-checkbox__label') ||
        option.querySelector('[role="radio"]') ||
        option.querySelector('[role="checkbox"]') ||
        option.querySelector('input') ||
        option;
      const inputOf = option => option.querySelector('input[type="radio"], input[type="checkbox"]');
      const isCheckedOption = option => {
        const input = inputOf(option);
        if (input) return input.checked;
        const label = option.querySelector('label.el-radio, label.el-checkbox');
        if (label) return /is-checked/.test(label.className || '');
        return /is-checked/.test(option.className || '');
      };
      const applyOption = async (option, checked) => {
        await Utils.humanClick(clickableOf(option));
        await Utils.sleep(180 + Math.random() * 160);
        const input = inputOf(option);
        if (!input) return;
        if (input.checked !== checked) input.checked = checked;
        input.dispatchEvent(new ViewEvent('change', { bubbles: true }));
        await Utils.sleep(80 + Math.random() * 80);
      };
      // 作答前停顿，避免“截图→点选项→提交”连成一条直线
      await Utils.sleep(250 + Math.random() * 350);
      const isMultiChoice = optionEls.some(option => option.querySelector('input[type="checkbox"], label.el-checkbox'));
      if (isMultiChoice) {
        for (let i = 0; i < optionEls.length; i++) {
          if (!targetIndices.includes(i) && isCheckedOption(optionEls[i])) {
            await applyOption(optionEls[i], false);
          }
        }
      }
      for (const idx of targetIndices) {
        const option = optionEls[idx];
        if (option) await applyOption(option, true);
      }
      const isDisabled = btn => btn.disabled || /is-disabled|is-loading/.test(btn.className || '');
      const submitBtn = (() => {
        const ownerDocument = itemBodyElement.ownerDocument || document;
        const roots = [itemBodyElement.parentElement, itemBodyElement, ownerDocument].filter(Boolean);
        const matchText = text => /提交|保存|确认|确定|提交答案/.test(text);
        for (const root of roots) {
          const local = root.querySelectorAll('button, .el-button, [role="button"]');
          for (const btn of local) {
            if (btn.offsetParent !== null && !isDisabled(btn) && matchText(btn.innerText || '')) return btn;
          }
        }
        const global = ownerDocument.querySelectorAll('.el-button.el-button--primary.el-button--medium');
        for (const btn of global) {
          if (matchText(btn.innerText || '') && btn.offsetParent !== null && !isDisabled(btn)) return btn;
        }
        return null;
      })();
      // 提交前再停顿，和选项点击错开；停顿后再取指纹，把勾选后的异步文案变化一并算入基准
      await Utils.sleep(400 + Math.random() * 400);
      const fingerprint = AiWorkspace.getExerciseFingerprint();
      if (!submitBtn) {
        panel.log('⚠️ 未找到可用的提交按钮，请手动提交');
        return { selected: true, submitted: false, fingerprint };
      }
      panel.log('正在提交...');
      await Utils.humanClick(submitBtn);
      return { selected: true, submitted: true, fingerprint };
    }
  };

  // ---- 流程开关：自动切换下一个任务点/切换界面 ----
  // 关闭后当前任务点完成（或失败）时不再点击下一个任务点、不再跳转其它页面，
  // 提示后停在原地并清除跨页自动续跑标记，避免切换页面后抓取失败的连环报错
  function haltIfNoAutoSwitch(context) {
    if (Store.getFlowConf().autoSwitch) return false;
    panel.log(`${context}：已关闭“自动切换任务点/界面”，停留当前页面；请手动切换后点击[开始刷课]继续`);
    Store.clearPendingAutoStart();
    panel.resetStartButton('开始刷课');
    return true;
  }

  // ---- v2 逻辑 ----
  class V2Runner {
    constructor() {
      this.baseUrl = location.href;
      const { current } = Store.getProgress(this.baseUrl);
      this.outside = current.outside;
      this.inside = current.inside;
      this.shouldStop = false;
    }

    updateProgress(outside, inside = 0) {
      this.outside = outside;
      this.inside = inside;
      Store.setProgress(this.baseUrl, outside, inside);
    }

    async waitForExternalHandoff(timeout = 1200) {
      await Utils.sleep(timeout);
      if (document.visibilityState === 'hidden' || !document.hasFocus()) {
        this.shouldStop = true;
        panel.log('已交给新页面继续，返回目录页后会自动续跑');
        return true;
      }
      return false;
    }

    checkCompletionStatus(statusBox, statusText) {
      // 1. 检查明确的完成状态文本
      if (statusText.includes('已完成') || statusText.includes('已读')) {
        return true;
      }

      // 2. 检查明确的未完成状态文本
      if (statusText.includes('未开始') || statusText.includes('未读') || statusText.includes('进行中')) {
        return false;
      }

      // 3. 检查学习进度数字比例
      const progressMatch = statusText.match(/(\d+)\/(\d+)/);
      if (progressMatch) {
        const [, current, total] = progressMatch;
        const currentNum = parseInt(current, 10);
        const totalNum = parseInt(total, 10);

        // 根据数字进度判断：相等且大于0表示已完成
        return currentNum === totalNum && totalNum > 0;
      }

      // 默认返回false（未完成）
      return false;
    }

    async run() {
      panel.log(`检测到已播放到第 ${this.outside} 集，继续刷课...`);
      // 在课件页恢复时直接续播当前内容，不重新走列表流程
      if (location.pathname.includes('/studentCards/')) {
        const videoBox = document.querySelector('.video-box');
        const boxText = videoBox?.innerText || '';
        if ((videoBox || document.querySelector('video')) && !boxText.includes('已完成')) {
          panel.log('检测到当前课件页，直接续播当前内容');
          await this.waitCoursewareVideo();
          if (haltIfNoAutoSwitch('当前课件内容播放完成')) return;
          history.back();
          await Utils.sleep(1000);
        }
      }
      while (!Session.isStopped()) {
        await this.autoSlide();
        const list = document.querySelector('.logs-list')?.childNodes;
        if (!list || !list.length) {
          // 可能停留在课件页：跳回目录页继续，避免无限重试
          const pending = Store.getPendingAutoStart();
          const returnUrl = pending?.returnUrl
            || (pending?.classroomId ? `/v2/web/studentLog/${pending.classroomId}` : '');
          if (returnUrl && !location.pathname.includes('/studentLog/')) {
            if (haltIfNoAutoSwitch('当前页面无课程列表')) return;
            panel.log('当前页面无课程列表，返回目录页继续');
            location.href = returnUrl;
            return;
          }
          panel.log('未找到课程列表，稍后重试');
          await Utils.sleep(2000);
          continue;
        }
        console.log(`当前集数:${this.outside}/全部集数${list.length}`);
        if (this.outside >= list.length) {
          panel.log('课程刷完啦 🎉');
          panel.resetStartButton('刷完啦~');
          Store.removeProgress(this.baseUrl);
          Store.clearPendingAutoStart();
          break;
        }
        const course = list[this.outside]?.querySelector('.content-box')?.querySelector('section');
        if (!course) {
          panel.log('未找到当前课程节点，跳过');
          this.updateProgress(this.outside + 1, 0);
          continue;
        }
        const type = course.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || 'piliang';
        const title = course.querySelector('h2')?.innerText?.trim() || `第${this.outside + 1}项`;

        // 预检查完成状态
        const statusBox = course.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';

        // 判断是否已完成
        let isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          panel.log(`✅ ${title} 已完成，跳过`);
          this.updateProgress(this.outside + 1, 0);
          continue;
        }

        panel.log(`刷课状态：第 ${this.outside + 1}/${list.length} 个，类型 ${type}，标题：${title}`);
        if (type.includes('shipin')) {
          await this.handleVideo(course);
        } else if (type.includes('piliang')) {
          await this.handleBatch(course, list);
        } else if (type.includes('ketang')) {
          await this.handleClassroom(course);
        } else if (type.includes('kejian')) {
          await this.handleCourseware(course);
        } else if (type.includes('kaoshi')) {
          panel.log('考试区域脚本会被屏蔽，已跳过');
          this.updateProgress(this.outside + 1, 0);
        } else {
          panel.log('非视频/批量/课件/考试，已跳过');
          this.updateProgress(this.outside + 1, 0);
        }
        if (this.shouldStop || Session.isStopped()) return;
      }
    }

    async autoSlide() {
      const frequency = Math.floor((this.outside + 1) / 20) + 1;
      for (let i = 0; i < frequency; i++) {
        // 下滑到最底部，触发课程加载
        const container = document.querySelector('.viewContainer');
        if (container) container.scrollTop = container.scrollHeight;
        await Utils.sleep(800);
      }
    }

    async handleVideo(course) {
      course.click();
      if (await this.waitForExternalHandoff(1500)) return;
      await Utils.sleep(3000);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      const title = document.querySelector('.title')?.innerText || '视频';
      const isDeadline = document.querySelector('.box')?.innerText.includes('已过考核截止时间');
      if (isDeadline) panel.log(`${title} 已过截止，进度不再增加，将直接跳过`);
      Player.applySpeed();
      Player.mute();
      const stopObserve = Player.blockPause(document.querySelector('video'));
      await Utils.poll(() => {
        Utils.dismissPopups();
        return isDeadline || Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 5000, timeout: await Utils.getDDL() });
      stopObserve();
      if (Session.isStopped()) return;
      this.updateProgress(this.outside + 1, 0);
      if (haltIfNoAutoSwitch('当前视频播放完成')) {
        this.shouldStop = true;
        return;
      }
      history.back();
      await Utils.sleep(1200);
    }

    async handleBatch(course, list) {
      const expandBtn = course.querySelector('.sub-info')?.querySelector('.gray')?.querySelector('span');
      if (!expandBtn) {
        panel.log('未找到批量展开按钮，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      expandBtn.click();
      await Utils.sleep(1200);
      const activities = list[this.outside]?.querySelector('.leaf_list__wrap')?.querySelectorAll('.activity__wrap') || [];
      let idx = this.inside;
      panel.log(`进入批量区，内部进度 ${idx}/${activities.length}`);
      while (idx < activities.length) {
        const item = activities[idx];
        if (!item) break;

        const tagText = item.querySelector('.tag')?.innerText || '';
        const tagHref = item.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || '';
        const title = item.querySelector('h2')?.innerText || `第${idx + 1}项`;

        // 检查当前项目的完成状态
        const statusBox = item.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';
        const isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          panel.log(`✅ ${title} 已完成，跳过`);
          idx++;
          this.updateProgress(this.outside, idx);
          continue;
        }

        if (tagText === '音频') {
          idx = await this.playMediaItem(item, title, idx, true);
        } else if (tagHref.includes('shipin')) {
          idx = await this.playMediaItem(item, title, idx);
        } else if (tagHref.includes('tuwen') || tagHref.includes('taolun')) {
          idx = await this.autoCommentItem(item, tagHref.includes('tuwen') ? '图文' : '讨论', idx);
        } else if (tagHref.includes('zuoye')) {
          idx = await this.handleHomework(item, idx);
        } else {
          panel.log(`类型未知，已跳过：${title}`);
          idx++;
          this.updateProgress(this.outside, idx);
        }
        if (this.shouldStop || Session.isStopped()) return;
      }
      this.updateProgress(this.outside + 1, 0);
      await Utils.sleep(1000);
    }

    // 批量区媒体条目：打开并等待播放进度完成，audio 区分音频/视频的接管方式
    async playMediaItem(item, title, idx, audio = false) {
      panel.log(`开始播放${audio ? '音频' : '视频'}：${title}`);
      item.click();
      if (await this.waitForExternalHandoff()) return idx;
      await Utils.sleep(2500);
      let stopPause = () => { };
      if (audio) {
        Player.applySpeed(document.querySelector('audio'), true);
      } else {
        Player.applySpeed();
        Player.mute();
        stopPause = Player.blockPause(document.querySelector('video'));
      }
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      await Utils.poll(() => {
        Utils.dismissPopups();
        return Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 3000, timeout: await Utils.getDDL() });
      stopPause();
      if (Session.isStopped()) return idx;
      panel.log(`${title} 播放完成`);
      idx++;
      this.updateProgress(this.outside, idx);
      if (haltIfNoAutoSwitch(`${title} 播放完成`)) {
        this.shouldStop = true;
        return idx;
      }
      history.back();
      await Utils.sleep(1500);
      return idx;
    }

    async autoCommentItem(item, typeText, idx) {
      panel.log(`开始处理${typeText}：${item.querySelector('h2')?.innerText || ''}`);
      item.click();
      await Utils.sleep(1200);

      // 检查是否开启自动评论功能
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoComment) {
        panel.log(`${typeText}已查看，但未开启自动回复功能`);
        idx++;
        this.updateProgress(this.outside, idx);
        if (haltIfNoAutoSwitch(`${typeText}已查看`)) {
          this.shouldStop = true;
          return idx;
        }
        history.back();
        await Utils.sleep(1000);
        return idx;
      }

      // 开启了自动评论功能，执行评论逻辑
      window.scrollTo(0, document.body.scrollHeight);
      await Utils.sleep(800);
      window.scrollTo(0, 0);
      const commentSelectors = ['#new_discuss .new_discuss_list .cont_detail', '.new_discuss_list dd .cont_detail', '.cont_detail.word-break'];
      let firstComment = '';
      for (let retry = 0; retry < 30 && !firstComment; retry++) {
        for (const sel of commentSelectors) {
          const list = document.querySelectorAll(sel);
          for (const node of list) {
            if (node?.innerText?.trim()) {
              firstComment = node.innerText.trim();
              break;
            }
          }
          if (firstComment) break;
        }
        if (!firstComment) await Utils.sleep(500);
      }
      if (!firstComment) {
        panel.log('未找到评论内容，跳过该项');
      } else {
        const input = document.querySelector('.el-textarea__inner');
        if (input) {
          input.value = firstComment;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await Utils.sleep(800);
          const sendBtn = document.querySelector('.el-button.submitComment') ||
            document.querySelector('.publish_discuss .postBtn button') ||
            document.querySelector('.el-button--primary');
          if (sendBtn && !sendBtn.disabled && !sendBtn.classList.contains('is-disabled')) {
            sendBtn.click();
            panel.log(`已在${typeText}区发表评论`);
          } else {
            panel.log('发送按钮不可用或不存在');
          }
        } else {
          panel.log('未找到评论输入框，跳过');
        }
      }
      idx++;
      this.updateProgress(this.outside, idx);
      if (haltIfNoAutoSwitch(`${typeText}已处理`)) {
        this.shouldStop = true;
        return idx;
      }
      history.back();
      await Utils.sleep(1000);
      return idx;
    }

    async handleHomework(item, idx) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        panel.log('已关闭AI自动答题，跳过该项');
        idx++;
        this.updateProgress(this.outside, idx);
        return idx;
      }
      const mode = Solver.resolveAnswerMode();
      panel.log(mode === 'vision' ? '进入作业，启动 截图直传 + AI' : '进入作业，启动 OCR + AI');
      item.click();
      await Utils.sleep(1500);
      let i = 0;
      const maxRetry = 3; // 最大重试次数
      while (true) {
        const items = document.querySelectorAll('.subject-item.J_order');
        if (i >= items.length) {
          panel.log(`所有题目处理完毕，共 ${items.length} 题，准备交卷`);
          break;
        }
        const listItem = items[i];
        listItem.scrollIntoView({ behavior: 'smooth', block: 'center' });
        listItem.click();
        await Utils.sleep(1800);
        const disabled = document.querySelectorAll('.el-button.el-button--info.is-disabled.is-plain');
        if (disabled.length > 0) {
          panel.log(`第 ${i + 1} 题已完成，跳过...`);
          i++;
          continue;
        }
        const targetEl = document.querySelector('.item-type')?.parentElement || document.querySelector('.item-body');
        let optionCount = 0;
        const listContainer = targetEl?.querySelector('.list-inline.list-unstyled-radio') ||
          targetEl?.querySelector('.list-unstyled.list-unstyled-radio') ||
          targetEl?.querySelector('ul.list');
        if (listContainer) optionCount = listContainer.querySelectorAll('li').length;
        const questionInput = await Solver.prepareQuestion(targetEl, mode);
        if (questionInput) {
          let retryCount = 0;
          let success = false;
          while (retryCount < maxRetry && !success) {
            try {
              if (retryCount > 0) {
                panel.log(`🔄 第 ${i + 1} 题重试 ${retryCount}/${maxRetry}...`);
              }
              panel.log('🤖 请求 AI 获取答案...');
              const aiText = await Solver.askAI(questionInput, optionCount);
              const result = await Solver.autoSelectAndSubmit(aiText, targetEl);
              if (!result.selected) throw new Error('未提取到有效答案');
              success = true;
            } catch (err) {
              retryCount++;
              panel.log(`AI 答题失败：${err}`);
              if (retryCount < maxRetry) {
                panel.log(`等待 5 秒后重试...`);
                await Utils.sleep(5000);
              } else {
                panel.log(`⚠️ 第 ${i + 1} 题重试 ${maxRetry} 次后仍失败，跳过`);
              }
            }
          }
        }
        await Utils.sleep(1500);
        i++;
      }
      idx++;
      this.updateProgress(this.outside, idx);
      if (haltIfNoAutoSwitch('当前作业处理完成')) {
        this.shouldStop = true;
        return idx;
      }
      history.back();
      await Utils.sleep(1200);
      return idx;
    }

    async handleClassroom(course) {
      panel.log('进入课堂模式...');
      course.click();
      await Utils.sleep(5000);
      const iframe = document.querySelector('iframe.lesson-report-mobile');
      if (!iframe || !iframe.contentDocument) {
        panel.log('未找到课堂 iframe，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      const video = iframe.contentDocument.querySelector('video');
      const audio = iframe.contentDocument.querySelector('audio');
      if (video) {
        Player.applySpeed(video, true);
        await Player.waitForEnd(video);
      }
      if (!Session.isStopped() && audio) {
        Player.applySpeed(audio, true);
        await Player.waitForEnd(audio);
      }
      if (Session.isStopped()) return;
      this.updateProgress(this.outside + 1, 0);
      if (haltIfNoAutoSwitch('当前课堂内容播放完成')) {
        this.shouldStop = true;
        return;
      }
      history.go(-1);
      await Utils.sleep(1200);
    }

    // 等待课件视频播放完毕；播放器被关闭（弹窗关闭/元素销毁）时自动重新打开
    async waitCoursewareVideo() {
      const deadline = await Utils.getDDL();
      const start = Date.now();
      let boundVideo = null;
      let stopObserve = () => { };
      let reopenAttempts = 0;
      try {
        while (Date.now() - start < deadline && !Session.isStopped()) {
          Utils.dismissPopups();
          const video = document.querySelector('video');
          const display = document.querySelector('.xt_video_player_current_time_display');
          if (!video) {
            // 播放器被关闭或视频元素被销毁，重新打开视频框
            const videoBox = document.querySelector('.video-box');
            if (videoBox && !videoBox.innerText.includes('已完成')) {
              panel.log('播放器被关闭，正在重新打开');
              videoBox.click();
              boundVideo = null;
            }
            reopenAttempts++;
            if (reopenAttempts >= 4) {
              panel.log('播放器恢复失败，刷新页面重试');
              location.reload();
              return false;
            }
            await Utils.sleep(2000);
            continue;
          }
          reopenAttempts = 0;
          if (!display) {
            // 播放器加载中，等待渲染
            await Utils.sleep(800);
            continue;
          }
          if (video !== boundVideo) {
            stopObserve();
            Player.applySpeed();
            Player.mute();
            boundVideo = video;
            stopObserve = Player.blockPause(video);
          }
          const times = display.innerText || '';
          const [nowTime, totalTime] = times.split(' / ');
          if (nowTime && totalTime && nowTime === totalTime) return true;
          await Utils.sleep(800);
        }
        return false;
      } finally {
        stopObserve();
      }
    }

    async handleCourseware(course) {
      const tableData = course.parentNode?.parentNode?.parentNode?.__vue__?.tableData;
      const deadlinePassed = (tableData?.deadline || tableData?.end) ? (tableData.deadline < Date.now() || tableData.end < Date.now()) : false;
      if (deadlinePassed) {
        panel.log(`${course.querySelector('h2')?.innerText || '课件'} 已结课，跳过`);
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      course.click();
      await Utils.sleep(3000);

      // 检测"查看课件"按钮（课件概况页专用）
      const checkBtn = document.querySelector('.ppt_img_box .check') || document.querySelector('p.check');
      if (checkBtn && checkBtn.innerText?.trim() === '查看课件') {
        panel.log('检测到"查看课件"按钮，正在点击...');
        checkBtn.click();
        await Utils.sleep(2000);
      }
      const classType = document.querySelector('.el-card__header')?.innerText || '';
      const className = document.querySelector('.dialog-header')?.firstElementChild?.innerText || '课件';
      if (classType.includes('PPT')) {
        const slides = document.querySelector('.swiper-wrapper')?.children || [];
        panel.log(`开始播放 PPT：${className}`);
        for (let i = 0; i < slides.length; i++) {
          if (Session.isStopped()) return;
          slides[i].click();
          panel.log(`${className}：第 ${i + 1} 张`);
          await Utils.sleep(Config.pptInterval);
        }
        await Utils.sleep(Config.pptInterval);
        const videoBoxes = document.querySelectorAll('.video-box');
        if (videoBoxes?.length) {
          panel.log('PPT 中有视频，继续播放');
          for (let i = 0; i < videoBoxes.length; i++) {
            if (Session.isStopped()) return;
            if (videoBoxes[i].innerText === '已完成') {
              panel.log(`第 ${i + 1} 个视频已完成，跳过`);
              continue;
            }
            videoBoxes[i].click();
            await Utils.sleep(2000);
            await this.waitCoursewareVideo();
          }
        }
        panel.log(`${className} 已播放完毕`);
      } else {
        const videoBox = document.querySelector('.video-box');
        if (videoBox) {
          videoBox.click();
          await Utils.sleep(1800);
          await this.waitCoursewareVideo();
          panel.log(`${className} 视频播放完毕`);
        }
      }
      if (Session.isStopped()) return;
      this.updateProgress(this.outside + 1, 0);
      if (haltIfNoAutoSwitch('当前课件播放完成')) {
        this.shouldStop = true;
        return;
      }
      history.back();
      await Utils.sleep(1000);
    }
  }

  // ---- pro/lms 旧版（仅做转发） ----
  class ProOldRunner {
    run() {
      panel.log('准备打开新标签页...');
      const leafDetail = document.querySelectorAll('.leaf-detail');
      let classCount = Store.getProClassCount() - 1;
      while (leafDetail[classCount] && !leafDetail[classCount].firstChild.querySelector('i').className.includes('shipin')) {
        classCount++;
        Store.setProClassCount(classCount + 1);
        panel.log('课程不属于视频，已跳过');
      }
      leafDetail[classCount]?.click();
    }
  }

  // ---- pro/lms 新版（主要逻辑） ----
  class ProNewRunner {
    async run() {
      preventScreenCheck();
      let classCount = Store.getProClassCount();
      while (!Session.isStopped()) {
        panel.log(`准备播放第 ${classCount} 集...`);
        await Utils.sleep(2000);
        const className = document.querySelector('.header-bar')?.firstElementChild?.innerText || '';
        const classType = document.querySelector('.header-bar')?.firstElementChild?.firstElementChild?.getAttribute('class') || '';
        const classStatus = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
        if (classType.includes('tuwen') && !classStatus.includes('已读')) {
          panel.log(`正在阅读：${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('taolun')) {
          panel.log(`讨论区暂不自动发帖，${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('shipin') && !classStatus.includes('100%')) {
          panel.log(`2s 后开始播放：${className}`);
          await Utils.sleep(2000);
          let statusTimer;
          let videoTimer;
          try {
            statusTimer = setInterval(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              if (status.includes('100%') || status.includes('99%') || status.includes('98%') || status.includes('已完成')) {
                panel.log(`${className} 播放完毕`);
                clearInterval(statusTimer);
                statusTimer = null;
              }
            }, 200);

            const videoWaitStart = Date.now();
            videoTimer = setInterval(() => {
              if (Session.isStopped()) return;
              const video = document.querySelector('video');
              if (video) {
                setTimeout(() => {
                  if (Session.isStopped()) return;
                  Player.applySpeed();
                  Player.mute();
                  Player.blockPause(video); // 不接管清理：暂停拦截随页面持续生效，跨集数不中断
                }, 2000);
                clearInterval(videoTimer);
                videoTimer = null;
              } else if (Date.now() - videoWaitStart > 20000) {
                location.reload();
              }
            }, 5000);

            await Utils.sleep(8000);
            await Utils.poll(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              return status.includes('100%') || status.includes('99%') || status.includes('98%') || status.includes('已完成');
            }, { interval: 1000, timeout: await Utils.getDDL() });
          } finally {
            if (statusTimer) clearInterval(statusTimer);
            if (videoTimer) clearInterval(videoTimer);
          }
        } else if (classType.includes('zuoye')) {
          panel.log(`进入作业：${className}（暂无自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('kaoshi')) {
          panel.log(`进入考试：${className}（不会自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('ketang')) {
          panel.log(`进入课堂：${className}（暂无自动功能）`);
          await Utils.sleep(2000);
        } else {
          panel.log(`已看过：${className}`);
          await Utils.sleep(2000);
        }
        if (Session.isStopped()) return;
        panel.log(`第 ${classCount} 集播放完毕`);
        classCount++;
        Store.setProClassCount(classCount);
        const nextBtn = document.querySelector('.btn-next');
        if (nextBtn) {
          if (haltIfNoAutoSwitch(`第 ${classCount - 1} 集播放完毕`)) break;
          const event1 = new Event('mousemove', { bubbles: true });
          event1.clientX = 9999;
          event1.clientY = 9999;
          nextBtn.dispatchEvent(event1);
          nextBtn.dispatchEvent(new Event('click'));
        } else {
          localStorage.removeItem(Config.storageKeys.proClassCount);
          panel.log('课程播放完毕 🎉');
          Store.clearPendingAutoStart();
          panel.resetStartButton('开始刷课');
          break;
        }
      }
    }
  }

  // ---- ai-workspace 新版学习空间 ----
  class AiWorkspaceRunner {

    // 获取要跳转回去的目标地址
    getReturnUrl() {
      const pending = Store.getPendingAutoStart();
      const route = AiWorkspace.getRoute();
      if (!pending || !route) return '';
      if (pending.classroomId !== route.classroomId) return '';
      console.log(`returnUrl:${pending.returnUrl}`)
      return pending.returnUrl || '';
    }

    async autoSelect() {
      if (Session.isStopped()) return;
      // 进入ai - workspace的方式有两种：可以处理两种不同的逻辑，增加兼容性
      const returnUrl = this.getReturnUrl()
      // 1. 从传统的 v2 - pro / lms 的目录新开标签页进入（开始刷课）的
      if (returnUrl) {
        await this.returnToSource(returnUrl)
      } else {
        // 2. 直接从ai - workspac页面进入（开始刷课）的
        panel.log("检测到是从ai - workspac页面点击开始刷课");
        this.source = document.querySelectorAll('.nav-item-leaf-box'); // ai-workspace 课程列表
        this.activateIndex = Array.from(this.source).findIndex(el => el.firstChild.classList.contains("is-active")) // 现在正在刷第几个（从0开始）
        await this.handleNext(this.activateIndex + 1)
      }
    }

    async returnToSource(returnUrl) {
      panel.log('媒体播放完成，返回课程目录页继续匹配');
      await Utils.sleep(1200);
      // 取回打开本页的课程目录窗口（跨域 opener 不可用）
      let sourceWindow = null;
      try {
        if (window.opener && !window.opener.closed && window.opener.location.origin === location.origin) {
          sourceWindow = window.opener;
        }
      } catch (_) { }
      if (sourceWindow) {
        try {
          sourceWindow.location.href = returnUrl;
          sourceWindow.focus();
          window.close();
          return true;
        } catch (e) {
          console.error("跳转父窗口异常", e);
        }
      }
      // if (location.href !== returnUrl) {
      //   location.href = returnUrl;
      // } else {
      //   history.back();
      // }
      // return true;
    }

    async handleMedia(route) {
      const title = AiWorkspace.getActiveLeafTitle() || `${route.type} ${route.leafId}`;
      panel.log(`开始播放：${title}`);
      const ready = await Utils.poll(() => Boolean(AiWorkspace.getMedia()), { interval: 500, timeout: 20000 });
      if (Session.isStopped()) return false;
      let media = AiWorkspace.getMedia();
      if (!ready || !media) {
        panel.log('未找到视频/音频元素，停止当前轮次');
        return false;
      }

      const playbackState = { completed: false };
      const shouldResume = () => !playbackState.completed;
      let stopObserve = () => { };
      if (media.tagName.toLowerCase() === 'video') {
        Player.applySpeed(media);
        Player.mute();
        stopObserve = Player.blockPause(media, shouldResume);
      } else {
        Player.applySpeed(media, true);
      }
      const stopKeepAlive = AiWorkspace.keepAlive(shouldResume);
      const rateConf = Store.getRateConf();
      panel.log(`已接管播放器：${media.tagName.toLowerCase()}，目标倍速 ${rateConf.targetRate}x，静音开启；按钮设速:${rateConf.buttonSetEnabled ? '开' : '关'} 直设倍速:${rateConf.directSetEnabled ? '开' : '关'} 倍速保活:${rateConf.keepAliveEnabled ? '开' : '关'} 回写拦截:${rateConf.ratechangeBlockEnabled ? '开' : '关'}`);
      try {
        let startTime = Number(media.currentTime || 0);
        const started = await Utils.poll(() => {
          const currentMedia = AiWorkspace.getMedia();
          if (currentMedia) media = currentMedia;
          if (!media) return false;
          const currentTime = Number(media.currentTime || 0);
          return currentTime > startTime + 0.5 || (!media.paused && media.readyState >= 2 && currentTime > startTime + 0.2);
        }, { interval: 500, timeout: 15000 });
        if (!started) {
          if (!Session.isStopped()) panel.log('未确认到视频实际开始播放，停止当前轮次');
          return false;
        }
        startTime = Number(media.currentTime || 0);

        let resolveEnded;
        const endedPromise = new Promise(resolve => {
          resolveEnded = resolve;
        });
        const onEnded = () => {
          playbackState.completed = true;
          resolveEnded(true);
        };
        media.addEventListener('ended', onEnded);
        const done = await Promise.race([
          endedPromise,
          Utils.poll(() => {
            if (playbackState.completed) return true;
            const currentMedia = AiWorkspace.getMedia();
            if (currentMedia) media = currentMedia;
            if (AiWorkspace.isPlayerDone(media, { startTime, minPlayedDelta: 3 })) {
              playbackState.completed = true;
              return true;
            }
            return false;
          }, { interval: 1000, timeout: await Utils.getDDL() })
        ]);
        media.removeEventListener('ended', onEnded);
        playbackState.completed = true;
        if (!done) {
          if (!Session.isStopped()) panel.log('等待播放完成超时，停止当前轮次');
          return false;
        }
      } finally {
        stopObserve();
        stopKeepAlive();
      }

      panel.log(`${title} 播放完成`);
      return true;
    }

    // 提交后等待页面自动切到下一题并完成渲染：期间不点击任何切题按钮，避免重复切题触发风控
    async waitNextQuestion(previousFingerprint, timeout = 15000) {
      if (!previousFingerprint) return false;
      let last = '';
      return Utils.poll(() => {
        AiWorkspace.confirmSubmitDialog();
        const container = AiWorkspace.getExerciseContainer();
        if (!container) {
          last = '';
          return false;
        }
        const fingerprint = AiWorkspace.getExerciseFingerprint(container);
        if (!fingerprint || fingerprint === previousFingerprint) {
          last = '';
          return false;
        }
        // 连续两次读数一致才认为新题已渲染完成，避免在题目还在切换时开始作答
        const ready = fingerprint === last;
        last = fingerprint;
        return ready;
      }, { interval: 500, timeout });
    }

    // 当前题已完成（例如中途开始刷课停在已答题）才单击一次下一个未作答题号；
    // 正常提交后不调用这里，避免页面自动跳题后又多点一次
    async openNextUnansweredTab(previousFingerprint) {
      if (Session.isStopped()) return false;
      const container = AiWorkspace.getExerciseContainer();
      const tabs = AiWorkspace.getExerciseQuestionTabs(container);
      if (!tabs.length) return false;
      const isAnsweredTab = tab => /primary/.test(tab.className) || Boolean(tab.querySelector('.icon-status.success'));
      const activeIndex = tabs.findIndex(tab => /active|current|selected|is-active/.test(tab.className));
      const ordered = activeIndex >= 0
        ? [...tabs.slice(activeIndex + 1), ...tabs.slice(0, activeIndex)]
        : tabs;
      const pending = ordered.find(tab => !isAnsweredTab(tab));
      if (!pending) return false;
      panel.log('当前题目已完成，切换到下一道未作答题目');
      await Utils.sleep(300 + Math.random() * 300);
      await Utils.humanClick(pending);
      return this.waitNextQuestion(previousFingerprint, 15000);
    }

    async solveExerciseQuestion(root, label = '', { fingerprint = '', cache = null } = {}) {
      let questionRoot = AiWorkspace.getExerciseQuestionBody(root);
      if (!questionRoot) {
        panel.log('未找到题目容器，停止当前轮次');
        return { ok: false, submitted: false, skipped: false, aiFailed: false, fingerprint };
      }
      if (AiWorkspace.isExerciseAnswered(questionRoot.closest?.('.container-problem') || root)) {
        panel.log(`${label || '当前题目'} 已完成，跳过`);
        return { ok: true, submitted: false, skipped: true, aiFailed: false, fingerprint };
      }

      // 选项只定位一次：选项数量、点选都复用同一批元素
      let options = AiWorkspace.getExerciseOptions(questionRoot);
      if (!options.length) {
        // 刚切到新题时选项可能仍在渲染，短暂等待后重新取样，避免把渲染中的题目当成“无选项”跳过
        await Utils.poll(() => {
          const latestRoot = AiWorkspace.getExerciseContainer() || root;
          return AiWorkspace.getExerciseOptions(AiWorkspace.getExerciseQuestionBody(latestRoot)).length > 0;
        }, { interval: 300, timeout: 2000 });
        if (Session.isStopped()) {
          return { ok: false, submitted: false, skipped: false, aiFailed: false, fingerprint };
        }
        const latestRoot = AiWorkspace.getExerciseContainer() || root;
        questionRoot = AiWorkspace.getExerciseQuestionBody(latestRoot) || questionRoot;
        options = AiWorkspace.getExerciseOptions(questionRoot);
      }
      if (!options.length) {
        panel.log(`${label || '当前题目'} 未找到选项，跳过`);
        return { ok: false, submitted: false, skipped: true, aiFailed: false, fingerprint };
      }

      const cacheKey = AiWorkspace.normalizeText(questionRoot.innerText || '') || fingerprint;
      let aiText = cache?.get(cacheKey) || '';
      if (aiText) {
        panel.log(`${label || '当前题目'} 命中答案缓存，跳过 AI 请求`);
      } else {
        const mode = Solver.resolveAnswerMode();
        const questionInput = await Solver.prepareQuestion(questionRoot, mode);
        if (!questionInput) {
          panel.log(`${label || '当前题目'} ${mode === 'vision' ? '截图失败' : 'OCR 结果过短'}，跳过`);
          return { ok: false, submitted: false, skipped: true, aiFailed: false, fingerprint };
        }

        const maxRetry = 3;
        for (let retryCount = 0; retryCount < maxRetry && !aiText; retryCount++) {
          try {
            if (retryCount > 0) panel.log(`${label || '当前题目'} 重试 ${retryCount}/${maxRetry - 1}`);
            panel.log('🤖 请求 AI 获取答案...');
            aiText = await Solver.askAI(questionInput, options.length);
          } catch (err) {
            panel.log(`AI 答题失败：${err}`);
            if (retryCount < maxRetry - 1) await Utils.sleep(3000);
          }
        }
        if (!aiText) {
          panel.log(`⚠️ ${label || '当前题目'} 未获取到答案，跳过`);
          return { ok: false, submitted: false, skipped: false, aiFailed: true, fingerprint };
        }
        cache?.set(cacheKey, aiText);
      }
      if (Session.isStopped()) {
        return { ok: false, submitted: false, skipped: false, aiFailed: false, fingerprint };
      }

      const result = await Solver.autoSelectAndSubmit(aiText, questionRoot, options);
      if (!result.selected) {
        // 无法把答案映射到选项：清掉缓存，避免下次仍用同一份无效答案
        cache?.delete(cacheKey);
        panel.log(`⚠️ ${label || '当前题目'} 未能匹配选项，跳过`);
        return { ok: false, submitted: false, skipped: false, aiFailed: true, fingerprint };
      }
      return {
        ok: true,
        submitted: result.submitted,
        skipped: false,
        aiFailed: false,
        fingerprint: result.fingerprint || fingerprint
      };
    }

    async handleExercise(route) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        panel.log('已关闭 AI 自动答题，作业将直接跳过');
        return true;
      }
      // 未配置有效 Key 时直接跳过，避免每题都截图/OCR 后才发现请求必然失败
      const aiConf = Store.getAIConf();
      if (!aiConf.key || aiConf.key.includes('sk-xxxx')) {
        panel.log('⚠️ 未配置有效的 API Key，本次作业跳过自动作答');
        return true;
      }

      const ready = await Utils.poll(() => Boolean(AiWorkspace.getExerciseContainer()), { interval: 500, timeout: 20000 });
      if (Session.isStopped()) return true;
      if (!ready) {
        panel.log('未找到作业容器，停止当前轮次');
        return false;
      }

      panel.log(`开始处理作业：${AiWorkspace.getActiveLeafTitle() || route.leafId}`);
      // 本次作业内的答案缓存：页面回退或重新进入同一题时不再重复请求 AI
      const answerCache = new Map();
      const processed = new Set();
      const maxQuestions = 100; // 防御题号不变化的异常页面导致无限作答
      let currentIndex = 0;

      for (let i = 0; i < maxQuestions; i++) {
        if (Session.isStopped()) return true;
        const currentRoot = AiWorkspace.getExerciseContainer();
        if (!currentRoot) break;
        const fingerprint = AiWorkspace.getExerciseFingerprint(currentRoot);
        if (!fingerprint) break;
        if (processed.has(fingerprint)) {
          panel.log('题目内容未再变化，作业处理结束');
          break;
        }

        const tabs = AiWorkspace.getExerciseQuestionTabs(currentRoot);
        if (i === 0 && tabs.length) panel.log(`检测到题目索引 ${tabs.length} 个`);
        const activeIndex = tabs.findIndex(tab => /active|current|selected|is-active/.test(tab.className));
        if (activeIndex >= 0) currentIndex = activeIndex;
        const activeTab = tabs[currentIndex];
        const label = AiWorkspace.normalizeText(activeTab?.innerText || '') || `第 ${currentIndex + 1} 题`;

        const result = await this.solveExerciseQuestion(currentRoot, label, { fingerprint, cache: answerCache });
        if (Session.isStopped()) return true;
        processed.add(fingerprint);

        const baseline = result.fingerprint || fingerprint;
        if (result.submitted) {
          // 站点提交成功后会自动切到下一题：这里只等待新题加载完成，不再点任何切题按钮
          if (await this.waitNextQuestion(baseline, 15000)) {
            panel.log('页面已自动切换到下一题');
            if (activeIndex < 0 && tabs.length) currentIndex += 1;
            continue;
          }
          if (Session.isStopped()) return true;
          panel.log('提交后未检测到页面自动切题，已停止继续作答以避免重复切题');
          break;
        }
        if (result.skipped) {
          // 当前题已完成或不是可作答题型：单击一次下一道未作答题号继续
          if (await this.openNextUnansweredTab(baseline)) {
            if (activeIndex < 0 && tabs.length) currentIndex += 1;
            continue;
          }
          panel.log('没有可继续作答的题目，作业处理结束');
          break;
        }
        panel.log('本题未提交成功，已停止继续作答以避免重复切题');
        break;
      }
      return true;
    }

    // 直接在ai-workspace页面处理课程的逻辑
    async handleNext(count) {
      if (Session.isStopped()) return;
      if (count >= this.source.length) {
        panel.log('课程刷完啦 🎉');
        panel.resetStartButton('刷完啦~');
        Store.clearPendingAutoStart();
        return;
      }
      this.source[count].firstChild.click();
      await Utils.sleep(2000);
      await this.run(false)
    }

    async run(preventScreenCheckSwitch = true) {
      // 仅开启一次防切屏
      if (preventScreenCheckSwitch) preventScreenCheck();
      const route = AiWorkspace.getRoute();
      if (!route) {
        panel.log('当前页面已离开 ai-workspace/lms-graph');
        return;
      }
      if (!route.leafId) {
        panel.log('未能识别当前知识点');
        return;
      }
      let ok = false;
      if (route.type === 'video' || route.type === 'audio') {
        ok = await this.handleMedia(route);
      } else if (route.type === 'exercise') {
        ok = await this.handleExercise(route);
      } else {
        panel.log(`当前类型为 ${route.type}，当前暂不自动处理此类型，自动跳过`);
        await Utils.sleep(2000);
        ok = true;
      }
      if (Session.isStopped()) return;
      if (!ok) panel.warn(Store.getFlowConf().autoSwitch ? '(该视频可能已经刷完了)，即将跳过开始下一个' : '(该视频可能已经刷完了)');
      // 继续下一个任务点/界面；关闭自动切换时停留当前页面，避免切换后抓取失败
      if (haltIfNoAutoSwitch(ok ? '当前任务点处理完成' : '当前任务点处理结束')) return;
      await this.autoSelect()
    }
  }

  // ---- 路由 ----
  // 停止刷课：结束当前会话、还原对页面/播放器的修改，并持久化停止状态（重新加载也不会自动恢复）
  function stopBrushing() {
    Session.stop();
    Store.clearPendingAutoStart();
    const restoreOnStop = Store.getFlowConf().restoreOnStop;
    if (restoreOnStop) PageRestore.restoreAll();
    // 释放复用的 OCR worker，避免停止后仍占用 wasm 线程与内存
    Solver.resetOcrWorker();
    panel.resetStartButton('开始刷课');
    panel.log(restoreOnStop
      ? '已停止刷课：对页面/播放器的修改已还原；重新加载后不会自动恢复，点击[开始刷课]可重新启动'
      : '已停止刷课：已按设置保留对页面/播放器的修改（倍速/静音等）；重新加载后不会自动恢复，点击[开始刷课]可重新启动');
  }

  function start() {
    // 显式开始刷课：清除“用户已停止”状态，之后的跨页面跳转才允许自动续跑
    Session.begin();
    // ---- ai-workspace获取课程根目录信息并保存（处理完一个课程重定向到根目录） ----
    const classroomId = Utils.getCurrentClassroomId();
    const returnUrl = Utils.returnUrl()
    Store.setPendingAutoStart(classroomId, returnUrl);
    const aiRoute = AiWorkspace.getRoute();
    if (aiRoute) {
      panel.log(`正在匹配处理逻辑：ai-workspace/lms-graph/${aiRoute.type}`);
      new AiWorkspaceRunner().run();
      return;
    }
    // ---- ai-workspace end
    const url = location.host;
    const path = location.pathname.split('/');
    const matchURL = `${url}${path[0]}/${path[1]}/${path[2]}`;
    panel.log(`正在匹配处理逻辑：${matchURL}`);
    if (matchURL.includes('yuketang.cn/v2/web') || matchURL.includes('gdufemooc.cn/v2/web')) {
      new V2Runner().run();
    } else if (matchURL.includes('yuketang.cn/pro/lms') || matchURL.includes('gdufemooc.cn/pro/lms')) {
      if (document.querySelector('.btn-next')) {
        new ProNewRunner().run();
      } else {
        new ProOldRunner().run();
      }
    } else {
      panel.resetStartButton('开始刷课');
      panel.log('当前页面非刷课页面，应匹配 */v2/web/*、*/pro/lms/* 或 */ai-workspace/lms-graph/*');
    }
  }

  // ---- 启动 ----
  async function boot() {
    // 主要是规避firefox会创建多个iframe的问题
    if (window.top !== window.self) return;
    await Utils.waitForMountTarget();
    try {
      panel = createPanel();
      panel.log(`雨课堂刷课助手 v${Config.version} 已加载`);
      panel.setStartHandler(start);
      panel.setStopHandler(stopBrushing);
      const pendingAutoStart = Store.getPendingAutoStart();
      const currentClassroomId = Utils.getCurrentClassroomId();
      if (
        pendingAutoStart
        && !Session.isStopped()
        && Utils.isSupportedLearningPage()
        && currentClassroomId
        && pendingAutoStart.classroomId === currentClassroomId
      ) {
        panel.log(`检测到跨页面跳转，自动恢复刷课：课堂 ${currentClassroomId}`);
        setTimeout(() => panel.start(), 1200);
      }
    } catch (err) {
      console.error('面板初始化失败:', err);
    }
  }

  boot();

})();

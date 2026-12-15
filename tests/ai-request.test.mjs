import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { api, createPatchRegistry, setupBase, teardownBase } from './helpers.mjs';

let registry;
let ctx;
beforeEach(() => {
  registry = createPatchRegistry();
  ctx = setupBase(registry);
});
afterEach(() => teardownBase(registry));

function setAI(overrides = {}) {
  api.Store.setAIConf({
    url: 'https://api.example.test/v1/chat/completions?token=url-query-secret',
    key: 'sk-live-secret-key',
    model: 'test-model',
    apiFormat: 'openai',
    authMethod: 'bearer',
    ...overrides
  });
}

function installGm(responder = null) {
  const calls = [];
  registry.patch(globalThis, 'GM_xmlhttpRequest', options => {
    const call = { options, aborted: false, handle: null };
    call.handle = {
      abort() {
        call.aborted = true;
        options.onabort?.();
      }
    };
    calls.push(call);
    if (responder) queueMicrotask(() => responder(options, call));
    return call.handle;
  });
  return calls;
}

function captureConsole() {
  const entries = [];
  for (const level of ['log', 'warn', 'error']) {
    registry.patch(console, level, (...args) => {
      entries.push(args.map(arg => typeof arg === 'string' ? arg : (() => { try { return JSON.stringify(arg); } catch (_) { return String(arg); } })()).join(' '));
    });
  }
  return entries;
}

test('getAIConf 对空白或非法配置回退默认值并清理首尾空格', () => {
  ctx.storage.setItem(api.Config.storageKeys.ai, JSON.stringify({
    url: '   ', key: '  sk-trimmed  ', model: '', apiFormat: 'weird', authMethod: 'weird'
  }));
  assert.deepEqual(api.Store.getAIConf(), {
    url: 'https://api.deepseek.com/chat/completions',
    key: 'sk-trimmed',
    model: 'deepseek-chat',
    apiFormat: 'openai',
    authMethod: 'bearer'
  });
  assert.deepEqual(JSON.parse(ctx.storage.getItem(api.Config.storageKeys.ai)).key, 'sk-trimmed');
});

test('extractResponseText 支持 Anthropic 多块响应并忽略 thinking', () => {
  assert.equal(api.Solver.extractResponseText({
    content: [{ type: 'thinking', thinking: '内部推理' }, { type: 'text', text: '正确答案：A' }]
  }, 'anthropic'), '正确答案：A');
  assert.equal(api.Solver.extractResponseText({
    content: [{ type: 'redacted_thinking', data: 'x' }, { type: 'text', text: '正确答案：B' }]
  }, 'anthropic'), '正确答案：B');
  assert.equal(api.Solver.extractResponseText({
    content: [{ type: 'thinking', thinking: '先分析' }, { type: 'text', text: '正确答案：A' }, { type: 'text', text: '补充说明' }]
  }, 'anthropic'), '正确答案：A\n补充说明');
  assert.equal(api.Solver.extractResponseText({
    content: [{ type: 'thinking', thinking: '只有想法' }]
  }, 'anthropic'), '');
});

test('extractResponseText 兼容 OpenAI 字符串、内容数组与中转回退结构', () => {
  assert.equal(api.Solver.extractResponseText({ choices: [{ message: { content: '  正确答案：C  ' } }] }, 'openai'), '正确答案：C');
  assert.equal(api.Solver.extractResponseText({
    choices: [{ message: { content: [{ type: 'text', text: '正确答案：D' }, { type: 'image_url', image_url: { url: 'ignored' } }] } }]
  }, 'openai'), '正确答案：D');
  assert.equal(api.Solver.extractResponseText({ content: [{ type: 'text', text: '正确答案：B' }] }, 'openai'), '正确答案：B');
  assert.equal(api.Solver.extractResponseText({ choices: [{ message: { content: '   ' } }] }, 'openai'), '');
  assert.equal(api.Solver.extractResponseText(null, 'openai'), '');
  assert.equal(api.Solver.extractResponseText({ choices: [] }, 'openai'), '');
});

test('Anthropic 请求不把密钥、请求体或响应正文写入控制台与面板日志', async () => {
  setAI({
    url: 'https://api.anthropic.com/v1/messages?token=query-secret',
    key: 'anthropic-secret-key',
    model: 'claude-test',
    apiFormat: 'anthropic',
    authMethod: 'x-api-key'
  });
  const consoleEntries = captureConsole();
  const calls = installGm(options => options.onload({
    status: 200,
    responseText: JSON.stringify({ content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '正确答案：A' }] })
  }));
  const answer = await api.Solver.askAI('题干敏感文本', 4);
  assert.equal(answer, '正确答案：A');
  assert.equal(calls.length, 1);
  assert.equal(api.Solver.activeRequests.size, 0);
  const request = calls[0].options;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://api.anthropic.com/v1/messages?token=query-secret');
  assert.equal(request.headers['x-api-key'], 'anthropic-secret-key');
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.headers['anthropic-version'], '2023-06-01');
  const body = JSON.parse(request.data);
  assert.equal(body.model, 'claude-test');
  assert.equal(body.max_tokens, 1024);
  assert.ok(body.system.includes('只输出答案'));
  assert.ok(body.messages[0].content.includes('题干敏感文本'));
  const everything = consoleEntries.concat(ctx.logs).join('\n');
  for (const secret of ['anthropic-secret-key', 'query-secret', '题干敏感文本', 'Authorization', 'x-api-key', 'hidden']) {
    assert.equal(everything.includes(secret), false, '日志不应包含：' + secret);
  }
  assert.ok(ctx.logs.some(line => line.includes('https://api.anthropic.com/v1/messages')));
});

test('OpenAI 多模态请求沿用原负载格式，且日志不含图片 Base64', async () => {
  setAI({ url: 'https://api.openai.com/v1/chat/completions?api_key=url-secret', key: 'sk-vision-secret' });
  const consoleEntries = captureConsole();
  const calls = installGm(options => options.onload({
    status: 201,
    responseText: JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: '正确答案：B' }] } }] })
  }));
  const image = { base64: 'BASE64_SECRET_PAYLOAD', dataUrl: 'data:image/jpeg;base64,BASE64_SECRET_PAYLOAD', mediaType: 'image/jpeg' };
  const answer = await api.Solver.askAI(image, 4);
  assert.equal(answer, '正确答案：B');
  const request = calls[0].options;
  assert.equal(request.headers.Authorization, 'Bearer sk-vision-secret');
  const body = JSON.parse(request.data);
  assert.equal(body.model, 'test-model');
  assert.equal(body.temperature, 0.1);
  assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.messages[1].content[1], { type: 'image_url', image_url: { url: image.dataUrl } });
  const everything = consoleEntries.concat(ctx.logs).join('\n');
  for (const secret of ['sk-vision-secret', 'BASE64_SECRET_PAYLOAD', 'data:image', 'url-secret']) {
    assert.equal(everything.includes(secret), false, '日志不应包含：' + secret);
  }
});

test('HTTP 错误只反馈状态码，不回显响应正文', async () => {
  setAI();
  const consoleEntries = captureConsole();
  installGm(options => options.onload({ status: 500, responseText: 'leaked-body-secret' }));
  await assert.rejects(api.Solver.askAI('题目', 4), err => err === '请求失败: HTTP 500');
  const everything = consoleEntries.concat(ctx.logs).join('\n');
  assert.equal(everything.includes('leaked-body-secret'), false);
  assert.ok(ctx.logs.some(line => line === '请求失败: HTTP 500'));
});

test('异常响应明确报错：非法 JSON 与只有 thinking 块均不静默返回 undefined', async () => {
  setAI();
  let responder = options => options.onload({ status: 200, responseText: 'not-json' });
  installGm(options => responder(options));
  await assert.rejects(api.Solver.askAI('题目', 4), err => err === 'JSON 解析失败');
  responder = options => options.onload({ status: 200, responseText: JSON.stringify({ content: [{ type: 'thinking', thinking: 'only' }] }) });
  await assert.rejects(api.Solver.askAI('题目', 4), err => err === 'AI 响应中没有可用的文本内容');
});

test('未配置有效 Key 时不发起请求', async () => {
  setAI({ key: 'sk-xxxxxxx' });
  const calls = installGm();
  await assert.rejects(api.Solver.askAI('题目', 4), err => String(err).includes('API Key'));
  assert.equal(calls.length, 0);
  assert.ok(ctx.logs.some(line => line.includes('API Key')));
});

test('停止会话会中止在途请求并清理活动句柄', async () => {
  setAI();
  const calls = installGm();
  const pending = api.Solver.askAI('题目', 4).then(() => null, err => err);
  assert.equal(calls.length, 1);
  assert.equal(api.Solver.activeRequests.size, 1);
  api.Session.stop();
  assert.equal(calls[0].aborted, true);
  assert.equal(await pending, '请求已取消');
  assert.equal(api.Solver.activeRequests.size, 0);
});

test('请求完成或网络错误后会释放活动句柄', async () => {
  setAI();
  let mode = 'ok';
  installGm(options => {
    if (mode === 'ok') options.onload({ status: 200, responseText: JSON.stringify({ choices: [{ message: { content: '正确答案：A' } }] }) });
    else options.onerror();
  });
  assert.equal(await api.Solver.askAI('题目', 4), '正确答案：A');
  assert.equal(api.Solver.activeRequests.size, 0);
  mode = 'error';
  await assert.rejects(api.Solver.askAI('题目', 4), err => err === '网络错误');
  assert.equal(api.Solver.activeRequests.size, 0);
});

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

function setupSolveHarness({ optionCount = 4 } = {}) {
  const questionRoot = { innerText: '题干样本' };
  const options = Array.from({ length: optionCount }, () => ({}));
  const root = { querySelector() { return null; } };
  registry.patch(api.AiWorkspace, 'getExerciseQuestionBody', () => questionRoot);
  registry.patch(api.AiWorkspace, 'isExerciseAnswered', () => false);
  registry.patch(api.AiWorkspace, 'getExerciseOptions', () => options);
  const calls = { prepare: 0, ask: 0, auto: 0 };
  const state = { aiText: '' };
  registry.patch(api.Solver, 'prepareQuestion', async () => { calls.prepare += 1; return '题目输入'; });
  registry.patch(api.Solver, 'askAI', async () => { calls.ask += 1; return typeof state.aiText === 'function' ? state.aiText(calls.ask) : state.aiText; });
  return { root, questionRoot, options, calls, state, runner: new api.AiWorkspaceRunner() };
}

function installValidatingAutoSelect() {
  registry.patch(api.Solver, 'autoSelectAndSubmit', async aiText => {
    const parsed = api.Solver.parseAnswer(aiText);
    const validation = api.Solver.validateAnswer(parsed, 4, false);
    return validation.ok
      ? { selected: true, submitted: true, fingerprint: 'new-fp' }
      : { selected: false, submitted: false, reason: validation.reason };
  });
}

test('新版答题：首次回答格式不合规会再次请求，验证通过后才写缓存', async () => {
  const h = setupSolveHarness();
  h.state.aiText = n => n === 1 ? '无法确定' : '**正确答案：** **A**';
  installValidatingAutoSelect();
  const cache = new Map();
  const result = await h.runner.solveExerciseQuestion(h.root, '第 1 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.ok, true);
  assert.equal(result.submitted, true);
  assert.equal(result.fingerprint, 'new-fp');
  assert.equal(h.calls.prepare, 1);
  assert.equal(h.calls.ask, 2);
  assert.equal(cache.size, 1);
  assert.equal(cache.get('题干样本'), '**正确答案：** **A**');
  assert.ok(ctx.logs.some(line => line.includes('重试 1/2')));
});

test('新版答题：三次回答都无法映射时不提交且不写缓存', async () => {
  const h = setupSolveHarness();
  h.state.aiText = '无法判断';
  installValidatingAutoSelect();
  const cache = new Map();
  const result = await h.runner.solveExerciseQuestion(h.root, '第 2 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.ok, false);
  assert.equal(result.aiFailed, true);
  assert.equal(h.calls.prepare, 1);
  assert.equal(h.calls.ask, 3);
  assert.equal(cache.size, 0);
  assert.ok(ctx.logs.some(line => line.includes('未获取到可用答案')));
});

test('新版答题：缓存答案校验失败时会丢弃并用新答案替换', async () => {
  const h = setupSolveHarness();
  h.state.aiText = '正确答案：C';
  installValidatingAutoSelect();
  const cache = new Map([['题干样本', '无法判断']]);
  const result = await h.runner.solveExerciseQuestion(h.root, '第 3 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.ok, true);
  assert.equal(h.calls.ask, 1);
  assert.equal(cache.get('题干样本'), '正确答案：C');
});

test('新版答题：有效缓存直接复用，不重复请求 AI', async () => {
  const h = setupSolveHarness();
  installValidatingAutoSelect();
  const cache = new Map([['题干样本', '正确答案：B']]);
  const result = await h.runner.solveExerciseQuestion(h.root, '第 4 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.ok, true);
  assert.equal(h.calls.ask, 0);
  assert.equal(h.calls.prepare, 0);
  assert.equal(cache.get('题干样本'), '正确答案：B');
});

test('新版答题：缺少提交按钮时立即停题，不浪费 AI 重试且不写缓存', async () => {
  const h = setupSolveHarness();
  h.state.aiText = '正确答案：A';
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => ({
    selected: true, submitted: false, reason: 'submit-unavailable', fingerprint: 'fp'
  }));
  const cache = new Map();
  const result = await h.runner.solveExerciseQuestion(h.root, '第 5 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.ok, false);
  assert.equal(result.aiFailed, true);
  assert.equal(h.calls.ask, 1);
  assert.equal(cache.size, 0);
  assert.ok(ctx.logs.some(line => line.includes('提交按钮')));
});

test('新版答题：prepareQuestion 期间点击停止后不再请求 AI', async () => {
  const h = setupSolveHarness();
  registry.patch(api.Solver, 'prepareQuestion', async () => { api.Session.stop(); return '题目输入'; });
  const cache = new Map();
  const result = await h.runner.solveExerciseQuestion(h.root, '第 6 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(result.aiFailed, false);
  assert.equal(h.calls.ask, 0);
  assert.equal(cache.size, 0);
});

test('新版答题：在途请求内点击停止并失败时只调用一次 AI', async () => {
  const h = setupSolveHarness();
  h.state.aiText = () => { api.Session.stop(); throw new Error('请求已取消'); };
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => { throw new Error('不应继续勾选'); });
  const cache = new Map();
  const result = await h.runner.solveExerciseQuestion(h.root, '第 7 题', { fingerprint: 'old-fp', cache });
  assert.equal(result.stopped, true);
  assert.equal(result.aiFailed, false);
  assert.equal(h.calls.ask, 1);
  assert.equal(cache.size, 0);
  assert.equal(ctx.logs.some(line => line.includes('请求已取消')), false);
});

test('新版答题：重试退避期间点击停止后不再发起下一次请求', async () => {
  const h = setupSolveHarness();
  h.state.aiText = () => { throw new Error('临时网络错误'); };
  registry.patch(api.Utils, 'sleep', async ms => { if (ms === 3000) api.Session.stop(); });
  const result = await h.runner.solveExerciseQuestion(h.root, '第 8 题', { fingerprint: 'old-fp', cache: null });
  assert.equal(result.stopped, true);
  assert.equal(h.calls.ask, 1);
});


test('新版答题：重试退避中停止并立即重新开始，旧代次不再请求，新代次正常作答', async () => {
  const h = setupSolveHarness();
  h.state.aiText = () => { throw new Error('临时网络错误'); };
  let cycled = false;
  registry.patch(api.Utils, 'sleep', async ms => {
    if (ms === 3000 && !cycled) {
      cycled = true;
      api.Session.stop();
      api.Session.begin();
    }
  });
  const oldResult = await h.runner.solveExerciseQuestion(h.root, '旧代次', { fingerprint: 'old-fp', cache: null });
  assert.equal(oldResult.stopped, true);
  assert.equal(h.calls.ask, 1);

  h.state.aiText = '正确答案：A';
  installValidatingAutoSelect();
  const freshRunner = new api.AiWorkspaceRunner();
  const cache = new Map();
  const newResult = await freshRunner.solveExerciseQuestion(h.root, '新代次', { fingerprint: 'old-fp', cache });
  assert.equal(newResult.ok, true);
  assert.equal(newResult.submitted, true);
  assert.equal(h.calls.ask, 2);
  assert.equal(cache.get('题干样本'), '正确答案：A');
});

function setupExerciseRunnerHarness(h) {
  api.Store.setFeatureConf({ autoAI: true, autoComment: false, useOCR: true });
  api.Store.setAIConf({
    url: 'https://api.example.test/v1/chat/completions', key: 'sk-valid-test', model: 'test-model', apiFormat: 'openai', authMethod: 'bearer'
  });
  registry.patch(api.Utils, 'poll', async checker => Boolean(await checker()));
  registry.patch(api.AiWorkspace, 'getExerciseContainer', () => h.root);
  registry.patch(api.AiWorkspace, 'getExerciseQuestionTabs', () => []);
  registry.patch(api.AiWorkspace, 'getExerciseFingerprint', () => 'exercise-fp');
  registry.patch(api.AiWorkspace, 'getActiveLeafTitle', () => '测试作业');
  registry.patch(api.AiWorkspace, 'getRoute', () => ({ classroomId: 'class-1', type: 'exercise', leafId: 'leaf-1', nodeId: '' }));
  const calls = { auto: 0, openNext: 0 };
  registry.patch(api.AiWorkspaceRunner.prototype, 'autoSelect', async () => { calls.auto += 1; });
  registry.patch(api.AiWorkspaceRunner.prototype, 'openNextUnansweredTab', async () => { calls.openNext += 1; return true; });
  api.Store.setPendingAutoStart('class-1', 'https://example.test/learn');
  return { calls };
}

test('新版答题：全部重试失败后停在当前任务，不调用自动切题或跨任务续跑', async () => {
  const h = setupSolveHarness();
  h.state.aiText = '无法判断';
  installValidatingAutoSelect();
  const spies = setupExerciseRunnerHarness(h);
  await h.runner.run(false);
  assert.equal(h.calls.ask, 3);
  assert.equal(h.runner.shouldStop, true);
  assert.equal(spies.calls.auto, 0);
  assert.equal(spies.calls.openNext, 0);
  assert.equal(api.Store.getPendingAutoStart(), null);
  assert.ok(ctx.resets.includes('开始刷课'));
  assert.ok(ctx.logs.some(line => line.includes('停留在当前任务点')));
});

test('新版答题：截图或 OCR 失败返回失败并停止，不当作已完成去点下一题', async () => {
  const h = setupSolveHarness();
  registry.patch(api.Solver, 'prepareQuestion', async () => null);
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => { throw new Error('不应勾选'); });
  const spies = setupExerciseRunnerHarness(h);
  await h.runner.run(false);
  assert.equal(h.calls.ask, 0);
  assert.equal(h.runner.shouldStop, true);
  assert.equal(spies.calls.auto, 0);
  assert.equal(spies.calls.openNext, 0);
  assert.equal(api.Store.getPendingAutoStart(), null);
  assert.ok(ctx.resets.includes('开始刷课'));
  assert.ok(ctx.logs.some(line => line.includes('OCR 结果过短，停止当前轮次')));
});

test('旧版 V2 作业：退避中停止并立即重新开始，旧循环不再重试或提交', async () => {
  const dom = setupV2(registry);
  let askCalls = 0;
  let autoCalls = 0;
  registry.patch(api.Solver, 'askAI', async () => { askCalls += 1; throw new Error('临时网络错误'); });
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => { autoCalls += 1; return { selected: true, submitted: true }; });
  let cycled = false;
  registry.patch(api.Utils, 'sleep', async ms => {
    if (ms === 5000 && !cycled) {
      cycled = true;
      api.Session.stop();
      api.Session.begin();
    }
  });
  const runner = new api.V2Runner();
  const result = await runner.handleHomework({ click() {} }, 0);
  assert.equal(result, 0);
  assert.equal(askCalls, 1);
  assert.equal(autoCalls, 0);
  assert.equal(dom.history.backs, 0);
  assert.equal(api.Store.getProgress(dom.location.href).current.inside, 0);
});

test('新版答题：提交后未检测到自动切题时停止整轮，不自动切换下一任务', async () => {
  const h = setupSolveHarness();
  h.state.aiText = '正确答案：A';
  installValidatingAutoSelect();
  const spies = setupExerciseRunnerHarness(h);
  registry.patch(api.AiWorkspaceRunner.prototype, 'waitNextQuestion', async () => false);
  await h.runner.run(false);
  assert.equal(h.calls.ask, 1);
  assert.equal(h.runner.shouldStop, true);
  assert.equal(spies.calls.auto, 0);
  assert.equal(spies.calls.openNext, 0);
  assert.equal(api.Store.getPendingAutoStart(), null);
  assert.ok(ctx.resets.includes('开始刷课'));
  assert.ok(ctx.logs.some(line => line.includes('提交后未检测到页面自动切题')));
});

test('ProNewRunner：停止后立即重启，旧代次从休眠恢复也不会读取页面或推进集数', async () => {
  const win = { addEventListener() {} };
  const doc = {
    addEventListener() {},
    querySelector() { throw new Error('旧 Runner 不应继续读取页面'); },
  };
  registry.patch(globalThis, 'unsafeWindow', win);
  registry.patch(globalThis, 'document', doc);
  const runner = new api.ProNewRunner();
  let cycled = false;
  registry.patch(api.Utils, 'sleep', async ms => {
    if (ms === 2000 && !cycled) {
      cycled = true;
      api.Session.stop();
      api.Session.begin();
    }
  });
  try {
    await runner.run();
  } finally {
    api.PageRestore.screenCheckUndo?.();
    api.PageRestore.screenCheckUndo = null;
  }
  assert.equal(cycled, true);
  assert.equal(runner.isActive(), false);
  assert.equal(api.Session.isActive(api.Session.current()), true);
  assert.equal(ctx.storage.getItem(api.Config.storageKeys.proClassCount), null);
});

function setupV2(registry) {
  const targetEl = { querySelector() { return null; } };
  const listItem = { scrollIntoView() {}, click() {} };
  const doc = {
    querySelectorAll(selector) { return selector === '.subject-item.J_order' ? [listItem] : []; },
    querySelector(selector) { return selector === '.item-body' ? targetEl : null; }
  };
  registry.patch(globalThis, 'document', doc);
  const location = { href: 'https://example.test/v2/web/studentLog/42' };
  registry.patch(globalThis, 'location', location);
  const history = { backs: 0, back() { this.backs += 1; } };
  registry.patch(globalThis, 'history', history);
  api.Store.setFeatureConf({ autoAI: true, autoComment: false, useOCR: true });
  registry.patch(api.Solver, 'prepareQuestion', async () => '题目输入');
  return { targetEl, listItem, location, history };
}

test('旧版 V2 作业：AI 返回后已点击停止时不再勾选或推进进度', async () => {
  const dom = setupV2(registry);
  let autoCalls = 0;
  registry.patch(api.Solver, 'askAI', async () => { api.Session.stop(); return '正确答案：A'; });
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => { autoCalls += 1; return { selected: true, submitted: true }; });
  const runner = new api.V2Runner();
  const result = await runner.handleHomework({ click() {} }, 0);
  assert.equal(result, 0);
  assert.equal(autoCalls, 0);
  assert.equal(dom.history.backs, 0);
  assert.equal(api.Store.getProgress(dom.location.href).current.inside, 0);
});

test('旧版 V2 作业：首次请求失败会重试，成功后仅推进一次进度', async () => {
  const dom = setupV2(registry);
  let askCalls = 0;
  registry.patch(api.Solver, 'askAI', async () => {
    askCalls += 1;
    if (askCalls === 1) throw new Error('临时网络错误');
    return '正确答案：A';
  });
  let autoCalls = 0;
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => { autoCalls += 1; return { selected: true, submitted: true, fingerprint: 'fp' }; });
  const runner = new api.V2Runner();
  const result = await runner.handleHomework({ click() {} }, 0);
  assert.equal(result, 1);
  assert.equal(askCalls, 2);
  assert.equal(autoCalls, 1);
  assert.equal(dom.history.backs, 1);
  assert.equal(api.Store.getProgress(dom.location.href).current.inside, 1);
});

test('旧版 V2 作业：选中后无提交按钮时停住，不把作业标为完成', async () => {
  const dom = setupV2(registry);
  let askCalls = 0;
  registry.patch(api.Solver, 'askAI', async () => { askCalls += 1; return '正确答案：A'; });
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => ({ selected: true, submitted: false, reason: 'submit-unavailable' }));
  const runner = new api.V2Runner();
  const result = await runner.handleHomework({ click() {} }, 0);
  assert.equal(result, 0);
  assert.equal(askCalls, 1);
  assert.equal(runner.shouldStop, true);
  assert.equal(dom.history.backs, 0);
  assert.equal(api.Store.getProgress(dom.location.href).current.inside, 0);
  assert.ok(ctx.resets.includes('开始刷课'));
  assert.ok(ctx.logs.some(line => line.includes('未找到可用的提交按钮')));
});

test('旧版 V2 作业：三次答案校验失败后停止，避免跳过未答题目', async () => {
  const dom = setupV2(registry);
  let askCalls = 0;
  registry.patch(api.Solver, 'askAI', async () => { askCalls += 1; return '不知道'; });
  registry.patch(api.Solver, 'autoSelectAndSubmit', async () => ({ selected: false, submitted: false, reason: 'unparseable' }));
  const runner = new api.V2Runner();
  const result = await runner.handleHomework({ click() {} }, 0);
  assert.equal(result, 0);
  assert.equal(askCalls, 3);
  assert.equal(runner.shouldStop, true);
  assert.equal(dom.history.backs, 0);
  assert.equal(api.Store.getProgress(dom.location.href).current.inside, 0);
  assert.ok(ctx.logs.some(line => line.includes('重试 3 次后仍未成功提交')));
});

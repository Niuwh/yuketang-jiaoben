import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, createPatchRegistry, setupBase, teardownBase,
  createNativeChoiceFixture, createCustomChoiceFixture
} from './helpers.mjs';

let registry;
let ctx;
beforeEach(() => {
  registry = createPatchRegistry();
  ctx = setupBase(registry);
  registry.patch(api.AiWorkspace, 'getExerciseFingerprint', () => 'fingerprint-test');
});
afterEach(() => teardownBase(registry));

test('parseAnswer 兼容常见答案格式并忽略干扰项', () => {
  const cases = [
    ['正确答案：A', 'A', [0], false],
    ['正确答案是：A', 'A', [0], false],
    ['正确答案为：B', 'B', [1], false],
    ['答案是：D', 'D', [3], false],
    ['答案选A', 'A', [0], false],
    ['最终答案：C', 'C', [2], false],
    ['答案：A、C', 'AC', [0, 2], false],
    ['答案：a,c', 'ac', [0, 2], false],
    ['正确答案：A B D', 'ABD', [0, 1, 3], false],
    ['**正确答案：** **ABD**', 'ABD', [0, 1, 3], false],
    ['正确答案：`C`', 'C', [2], false],
    ['正确答案：AA', 'AA', [0], false],
    ['正确答案：G', 'G', [6], false],
    ['错误答案：B；正确答案：A', 'A', [0], false],
    ['不正确答案：A；正确答案：C', 'C', [2], false],
    ['正确答案：A。\n解析：常见错误答案：B', 'A', [0], false],
    ['正确答案：A\nB. 错误选项', 'A', [0], false],
    ['正确答案：对', '对', [0], true],
    ['答案：正确', '正确', [0], true],
    ['正确答案：错误', '错误', [1], true],
    ['答案：错', '错', [1], true],
    ['正确答案：A Explanation follows', 'A', [0], false],
    ['答案：a explanation', 'a', [0], false],
    ['正确答案：正确选项是B', 'B', [1], false],
    ['正确选项是C', 'C', [2], false],
    ['答案：选A', 'A', [0], false],
    ['答案：选择B', 'B', [1], false],
    ['答案是：选B', 'B', [1], false],
    ['答案：选项C', 'C', [2], false],
    ['答案：应该是：D', 'D', [3], false],
    ['答案：ab', 'ab', [0, 1], false],
    ['正确答案：正确。', '正确', [0], true],
    ['答案：错误选项是B；正确选项是C', 'C', [2], false]
  ];
  for (const [input, raw, indices, judge] of cases) {
    assert.deepEqual(api.Solver.parseAnswer(input), { raw, indices, judge }, input);
  }
});

test('parseAnswer 对缺失答案或错误否定格式返回 null，并允许标题后的标点', () => {
  for (const input of ['', '无法判断', '这道题我不会', '答案：不正确', '答案：']) {
    assert.equal(api.Solver.parseAnswer(input), null, input);
  }
  assert.deepEqual(api.Solver.parseAnswer('正确答案：H？').indices, [7]);
});

test('validateAnswer 拒绝越界与单选题多字母，支持多选和判断题', () => {
  assert.equal(api.Solver.validateAnswer(api.Solver.parseAnswer('正确答案：E'), 4, false).reason, 'out-of-range');
  assert.equal(api.Solver.validateAnswer(api.Solver.parseAnswer('正确答案：AC'), 4, false).reason, 'multiple-for-single');
  assert.deepEqual(api.Solver.validateAnswer(api.Solver.parseAnswer('正确答案：AC'), 4, true), { ok: true, indices: [0, 2], message: '' });
  assert.equal(api.Solver.validateAnswer(api.Solver.parseAnswer('正确答案：G'), 7, false).ok, true);
  assert.equal(api.Solver.validateAnswer(api.Solver.parseAnswer('正确答案：G'), 6, false).reason, 'out-of-range');
  assert.deepEqual(api.Solver.validateAnswer(api.Solver.parseAnswer('答案：错误'), 2, false).indices, [1]);
  assert.equal(api.Solver.validateAnswer(api.Solver.parseAnswer('答案：错误'), 1, false).reason, 'out-of-range');
  assert.equal(api.Solver.validateAnswer(null, 4, false).reason, 'unparseable');
});

test('单选题越界答案会被拒绝，且不点击选项或提交', async () => {
  const fixture = createNativeChoiceFixture({ count: 4 });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：E', fixture.body, fixture.options);
  assert.equal(result.selected, false);
  assert.equal(result.submitted, false);
  assert.equal(result.reason, 'out-of-range');
  assert.deepEqual(fixture.state, [false, false, false, false]);
  assert.deepEqual(fixture.clicks, []);
  assert.equal(fixture.submit.clicks, 0);
  assert.ok(ctx.logs.some(line => line.includes('超出题目选项范围')));
});

test('单选题返回多个字母时不提交任何选项', async () => {
  const fixture = createNativeChoiceFixture({ count: 4 });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：AC', fixture.body, fixture.options);
  assert.equal(result.reason, 'multiple-for-single');
  assert.equal(result.selected, false);
  assert.deepEqual(fixture.clicks, []);
  assert.deepEqual(fixture.state, [false, false, false, false]);
  assert.equal(fixture.submit.clicks, 0);
});

test('单选题按答案勾选并核验最终状态后只提交一次', async () => {
  const fixture = createNativeChoiceFixture({ count: 4, checked: [0] });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：B', fixture.body, fixture.options);
  assert.equal(result.selected, true);
  assert.equal(result.submitted, true);
  assert.equal(result.fingerprint, 'fingerprint-test');
  assert.deepEqual(fixture.state, [false, true, false, false]);
  assert.deepEqual(fixture.clicks, [1]);
  assert.equal(fixture.submit.clicks, 1);
  assert.deepEqual(fixture.changes.filter(item => item.type === 'change').map(item => item.index), [1]);
});

test('多选题清理残留草稿并核验全部目标项', async () => {
  const fixture = createNativeChoiceFixture({ type: 'checkbox', count: 4, checked: [1] });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：A、C', fixture.body, fixture.options);
  assert.equal(result.selected, true);
  assert.equal(result.submitted, true);
  assert.deepEqual(fixture.state, [true, false, true, false]);
  assert.deepEqual(fixture.clicks, [1, 0, 2]);
  assert.equal(fixture.submit.clicks, 1);
});

test('自定义选项点击后未变为选中态时取消提交', async () => {
  const fixture = createCustomChoiceFixture({ clickEffect: null });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：A', fixture.body, fixture.options);
  assert.equal(result.selected, false);
  assert.equal(result.submitted, false);
  assert.equal(result.reason, 'selection-mismatch');
  assert.equal(fixture.labelClicks.length, 1);
  assert.equal(fixture.submit.clicks, 0);
  assert.ok(ctx.logs.some(line => line.includes('勾选状态与目标答案不一致')));
});

test('自定义选项点击生效时通过核验并提交', async () => {
  const fixture = createCustomChoiceFixture({ clickEffect: state => { state.checked = true; } });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：A', fixture.body, fixture.options);
  assert.equal(result.selected, true);
  assert.equal(result.submitted, true);
  assert.equal(fixture.state.checked, true);
  assert.equal(fixture.submit.clicks, 1);
});

test('题目没有可用提交按钮时报告未提交，便于上层停止重试', async () => {
  const fixture = createNativeChoiceFixture({ count: 4, withSubmit: false });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：B', fixture.body, fixture.options);
  assert.equal(result.selected, true);
  assert.equal(result.submitted, false);
  assert.equal(result.reason, 'submit-unavailable');
  assert.equal(result.fingerprint, 'fingerprint-test');
});

test('停止后立即取消作答；点击等待中停止也不会真正点击', async () => {
  let fixture = createNativeChoiceFixture({ count: 4 });
  api.Session.stop();
  let result = await api.Solver.autoSelectAndSubmit('正确答案：A', fixture.body, fixture.options);
  assert.equal(result.stopped, true);
  assert.deepEqual(fixture.clicks, []);
  assert.equal(fixture.submit.clicks, 0);

  api.Session.begin();
  fixture = createNativeChoiceFixture({ count: 4 });
  let sleepCalls = 0;
  registry.patch(api.Utils, 'sleep', async () => {
    sleepCalls += 1;
    // 第 1 次是作答前停顿，第 2 次是 humanClick 按下 mousedown 后的等待
    if (sleepCalls === 2) api.Session.stop();
  });
  result = await api.Solver.autoSelectAndSubmit('正确答案：A', fixture.body, fixture.options);
  assert.equal(result.stopped, true);
  assert.equal(result.selected, false);
  assert.deepEqual(fixture.clicks, []);
  assert.deepEqual(fixture.labelEvents.map(item => item.type), ['mousedown', 'mouseup']);
  assert.equal(fixture.submit.clicks, 0);
});

test('旧会话停止后立即重启时，携带旧代次令牌的作答不会恢复', async () => {
  const fixture = createNativeChoiceFixture({ count: 4 });
  const token = api.Session.current();
  const isActive = () => api.Session.isActive(token);
  let sleepCalls = 0;
  registry.patch(api.Utils, 'sleep', async () => {
    sleepCalls += 1;
    if (sleepCalls === 2) {
      api.Session.stop();
      api.Session.begin();
    }
  });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：A', fixture.body, fixture.options, isActive);
  assert.equal(result.stopped, true);
  assert.equal(result.selected, false);
  assert.deepEqual(fixture.clicks, []);
  assert.deepEqual(fixture.labelEvents.map(item => item.type), ['mousedown', 'mouseup']);
  assert.equal(fixture.submit.clicks, 0);
  assert.equal(isActive(), false);
  assert.equal(api.Session.isActive(api.Session.current()), true);
});

test('选项已勾选但提交前停止时不会点击提交按钮', async () => {
  const fixture = createNativeChoiceFixture({ count: 4 });
  registry.patch(api.AiWorkspace, 'getExerciseFingerprint', () => { api.Session.stop(); return 'stop-fp'; });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：B', fixture.body, fixture.options);
  assert.equal(result.stopped, true);
  assert.equal(result.submitted, false);
  assert.equal(result.selected, true);
  assert.deepEqual(fixture.state, [false, true, false, false]);
  assert.equal(fixture.submit.clicks, 0);
});

test('题目超过六个选项时仍按字母顺序映射', async () => {
  const fixture = createNativeChoiceFixture({ count: 7 });
  const result = await api.Solver.autoSelectAndSubmit('正确答案：G', fixture.body, fixture.options);
  assert.equal(result.selected, true);
  assert.deepEqual(fixture.state, [false, false, false, false, false, false, true]);
});

test('截图缩放对长题目真正限制最长边，同时保留 2 倍上限', async () => {
  registry.patch(globalThis, 'html2canvas', async (element, options) => ({ element, options }));
  const captureWith = async (width, height, maxSide) => {
    const element = { getBoundingClientRect: () => ({ width, height }) };
    const result = await api.Solver.capture(element, maxSide);
    return result.options.scale;
  };
  assert.equal(await captureWith(1600, 3200, 1600), 0.5);
  assert.equal(await captureWith(2000, 1000, 1600), 0.8);
  assert.equal(await captureWith(400, 300, 1600), 2);
});

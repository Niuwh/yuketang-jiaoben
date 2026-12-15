import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { api, createPatchRegistry, setupBase, teardownBase } from './helpers.mjs';

let registry;
let ctx;
let warnings;
beforeEach(() => {
  registry = createPatchRegistry();
  ctx = setupBase(registry);
  registry.patch(globalThis, 'navigator', { userActivation: { isActive: false } });
  warnings = [];
  registry.patch(console, 'warn', (...args) => { warnings.push(args); });
});
afterEach(() => teardownBase(registry));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, { timeout = 600, interval = 4 } = {}) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) return false;
    await delay(interval);
  }
  return true;
}

function createPlayableMedia({ tagName = 'VIDEO', playImpl = null } = {}) {
  const listeners = new Map();
  const media = {
    tagName,
    _rate: 1,
    volume: 0.8,
    muted: false,
    defaultMuted: false,
    ended: false,
    paused: true,
    readyState: 4,
    currentTime: 0,
    duration: 100,
    isConnected: true,
    playCalls: 0,
    pauseCalls: 0,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type, event = {}) {
      const payload = { type, target: media, ...event };
      for (const handler of [...(listeners.get(type) || [])]) handler(payload);
    }
  };
  Object.defineProperty(media, 'playbackRate', {
    configurable: true,
    enumerable: true,
    get() { return this._rate; },
    set(value) { this._rate = Number(value); }
  });
  media.pause = function () { this.pauseCalls += 1; };
  media.play = function () {
    this.playCalls += 1;
    if (playImpl) return playImpl.call(this, this);
    this.paused = false;
    return Promise.resolve();
  };
  return media;
}

function installBrowserMocks() {
  const windowListeners = new Map();
  const documentListeners = new Map();
  const state = { video: null, display: null };
  const add = (bucket, type, handler) => {
    if (!bucket.has(type)) bucket.set(type, new Set());
    bucket.get(type).add(handler);
  };
  const remove = (bucket, type, handler) => bucket.get(type)?.delete(handler);
  const document = {
    addEventListener(type, handler) { add(documentListeners, type, handler); },
    removeEventListener(type, handler) { remove(documentListeners, type, handler); },
    querySelector(selector) {
      if (selector === 'video') return state.video;
      if (selector === '.xt_video_player_current_time_display') return state.display;
      return null;
    },
    getElementsByTagName() { return []; },
    querySelectorAll() { return []; }
  };
  const window = {
    addEventListener(type, handler) { add(windowListeners, type, handler); },
    removeEventListener(type, handler) { remove(windowListeners, type, handler); }
  };
  registry.patch(globalThis, 'document', document);
  registry.patch(globalThis, 'window', window);
  return {
    state,
    triggerFocus() { for (const handler of [...(windowListeners.get('focus') || [])]) handler(); },
    triggerVisibility() { for (const handler of [...(documentListeners.get('visibilitychange') || [])]) handler(); }
  };
}

test('startPlayback 在 play 被拒后按间隔重试，成功起播后停止排程且只告警一次', async () => {
  const media = createPlayableMedia();
  let attempts = 0;
  media.play = function () {
    attempts += 1;
    this.playCalls += 1;
    if (attempts < 3) return Promise.reject(new Error('NotAllowedError'));
    this.paused = false;
    return Promise.resolve();
  };
  const controller = api.Player.startPlayback(media, () => true, { retryDelay: 8 });
  try {
    assert.equal(attempts, 1);
    assert.equal(await waitFor(() => attempts >= 3), true);
    assert.equal(media.paused, false);
    await delay(30);
    assert.equal(attempts, 3);
    assert.equal(warnings.length, 1);
    controller.kick();
    await Promise.resolve();
    assert.equal(attempts, 3, '已在播放且无待重试时 kick 不应重复调用 play');
  } finally {
    controller.stop();
  }
});

test('startPlayback 达到 maxAttempts 后不再排程重试', async () => {
  const media = createPlayableMedia();
  let attempts = 0;
  media.play = function () { attempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  const controller = api.Player.startPlayback(media, () => true, { retryDelay: 6, maxAttempts: 3 });
  try {
    assert.equal(await waitFor(() => attempts >= 3), true);
    await delay(30);
    assert.equal(attempts, 3);
  } finally {
    controller.stop();
  }
});

test('startPlayback.stop 立即取消待执行重试，迟到的 Promise 拒绝也不会再排程', async () => {
  const rejecting = createPlayableMedia();
  let rejectAttempts = 0;
  rejecting.play = function () { rejectAttempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  const scheduled = api.Player.startPlayback(rejecting, () => true, { retryDelay: 15 });
  await Promise.resolve();
  await Promise.resolve();
  scheduled.stop();
  await delay(40);
  assert.equal(rejectAttempts, 1);

  const pendingMedia = createPlayableMedia();
  let rejectPending;
  let pendingAttempts = 0;
  pendingMedia.play = function () {
    pendingAttempts += 1;
    this.playCalls += 1;
    return new Promise((_, reject) => { rejectPending = reject; });
  };
  const pending = api.Player.startPlayback(pendingMedia, () => true, { retryDelay: 10 });
  pending.stop();
  rejectPending(new Error('late rejection'));
  await delay(30);
  pending.kick();
  await Promise.resolve();
  assert.equal(pendingAttempts, 1);
});

test('startPlayback 退避期间 kick 不抢跑，播放器再次被暂停时 kick 会重新起播', async () => {
  const media = createPlayableMedia();
  let attempts = 0;
  media.play = function () {
    attempts += 1;
    this.playCalls += 1;
    if (attempts === 1) return Promise.reject(new Error('blocked'));
    this.paused = false;
    return Promise.resolve();
  };
  const controller = api.Player.startPlayback(media, () => true, { retryDelay: 35 });
  try {
    await Promise.resolve();
    await Promise.resolve();
    controller.kick();
    assert.equal(attempts, 1, '退避等待期间 tick 不应抢跑重试');
    assert.equal(await waitFor(() => attempts >= 2), true);
    await delay(2);
    assert.equal(media.paused, false);
    assert.equal(attempts, 2);
    media.paused = true;
    controller.kick();
    await Promise.resolve();
    assert.equal(attempts, 3);
    assert.equal(media.paused, false);
  } finally {
    controller.stop();
  }
});

test('startPlayback 在会话停止、任务结束、媒体已结束或临近结尾时不调用 play', async () => {
  const stoppedMedia = createPlayableMedia();
  api.Session.stop();
  let controller = api.Player.startPlayback(stoppedMedia, () => true, { retryDelay: 8 });
  controller.stop();
  assert.equal(stoppedMedia.playCalls, 0);
  api.Session.begin();

  const disabledMedia = createPlayableMedia();
  let enabled = false;
  controller = api.Player.startPlayback(disabledMedia, () => enabled, { retryDelay: 8 });
  assert.equal(disabledMedia.playCalls, 0);
  enabled = true;
  controller.kick();
  await Promise.resolve();
  assert.equal(disabledMedia.playCalls, 1);
  controller.stop();

  const detachedMedia = createPlayableMedia();
  detachedMedia.isConnected = false;
  controller = api.Player.startPlayback(detachedMedia, () => true, { retryDelay: 8 });
  controller.stop();
  assert.equal(detachedMedia.playCalls, 0, '已脱离文档的旧媒体不应继续收到 play');

  const endedMedia = createPlayableMedia();
  endedMedia.ended = true;
  controller = api.Player.startPlayback(endedMedia, () => true, { retryDelay: 8 });
  controller.stop();
  assert.equal(endedMedia.playCalls, 0);

  const nearEndMedia = createPlayableMedia();
  nearEndMedia.currentTime = 99.5;
  controller = api.Player.startPlayback(nearEndMedia, () => true, { retryDelay: 8 });
  controller.stop();
  assert.equal(nearEndMedia.playCalls, 0);
});

test('Player.applySpeed 的自动播放分支使用受控重试且不再产生未处理拒绝', async () => {
  installBrowserMocks();
  const audio = createPlayableMedia({ tagName: 'AUDIO' });
  let attempts = 0;
  audio.play = function () {
    attempts += 1;
    this.playCalls += 1;
    if (attempts === 1) return Promise.reject(new Error('NotAllowedError'));
    this.paused = false;
    return Promise.resolve();
  };
  const controller = api.Player.applySpeed(audio, true, { retryDelay: 8 });
  assert.equal(typeof controller?.stop, 'function');
  try {
    assert.equal(attempts, 1);
    assert.equal(audio.volume, 0);
    assert.equal(await waitFor(() => attempts >= 2), true);
    assert.equal(audio.paused, false);
    await delay(25);
    assert.equal(attempts, 2);
  } finally {
    controller.stop();
  }
});

test('Player.blockPause 可关闭自带起播以供保活统一接管，旧版默认仍会重试播放', async () => {
  const managed = createPlayableMedia();
  const stopManaged = api.Player.blockPause(managed, () => true, { autoPlay: false });
  try {
    await delay(15);
    assert.equal(managed.playCalls, 0);
    assert.equal(api.PauseGuard.installed.has(managed), true);
  } finally {
    stopManaged();
  }
  assert.equal(api.PauseGuard.installed.has(managed), false);

  const legacy = createPlayableMedia();
  let attempts = 0;
  legacy.play = function () {
    attempts += 1;
    this.playCalls += 1;
    if (attempts === 1) return Promise.reject(new Error('blocked'));
    this.paused = false;
    return Promise.resolve();
  };
  const stopLegacy = api.Player.blockPause(legacy, () => true, { retryDelay: 8 });
  try {
    assert.equal(attempts, 1);
    assert.equal(await waitFor(() => attempts >= 2), true);
    assert.equal(legacy.paused, false);
  } finally {
    stopLegacy();
  }
  await delay(25);
  assert.equal(attempts, 2);
});

test('keepAlive 会为音频/视频新媒体起播，并在 play 被拒后原地重试', async () => {
  const browser = installBrowserMocks();
  const audio = createPlayableMedia({ tagName: 'AUDIO' });
  let audioAttempts = 0;
  audio.play = function () {
    audioAttempts += 1;
    this.playCalls += 1;
    if (audioAttempts === 1) return Promise.reject(new Error('NotAllowedError'));
    this.paused = false;
    return Promise.resolve();
  };
  const video = createPlayableMedia({ tagName: 'VIDEO' });
  const current = { media: audio };
  registry.patch(api.AiWorkspace, 'getMedia', () => current.media);
  const stop = api.AiWorkspace.keepAlive(() => true, { playRetryDelay: 8 });
  try {
    assert.equal(audioAttempts, 1);
    assert.equal(await waitFor(() => audioAttempts >= 2), true);
    assert.equal(audio.paused, false);
    await delay(25);
    assert.equal(audioAttempts, 2);

    current.media = video;
    browser.triggerFocus();
    assert.equal(video.playCalls, 1);
    assert.equal(video.paused, false);
    assert.equal(audio.playCalls, 2, '切换后旧音频不再收到新的起播调用');
    assert.equal(api.PauseGuard.installed.has(audio), false);
    assert.equal(api.PauseGuard.installed.has(video), true);
    await delay(25);
    assert.equal(video.playCalls, 1);
  } finally {
    stop();
  }
  assert.equal(api.PauseGuard.installed.size, 0);
});

test('keepAlive 切换媒体或停止时取消旧媒体的待重试播放', async () => {
  const browser = installBrowserMocks();
  const first = createPlayableMedia({ tagName: 'VIDEO' });
  const second = createPlayableMedia({ tagName: 'AUDIO' });
  let secondAttempts = 0;
  second.play = function () { secondAttempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  const third = createPlayableMedia({ tagName: 'VIDEO' });
  let thirdAttempts = 0;
  third.play = function () { thirdAttempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  const current = { media: first };
  registry.patch(api.AiWorkspace, 'getMedia', () => current.media);
  const stop = api.AiWorkspace.keepAlive(() => true, { playRetryDelay: 45 });
  try {
    assert.equal(first.playCalls, 1);
    current.media = second;
    browser.triggerFocus();
    assert.equal(secondAttempts, 1);
    await Promise.resolve();
    await Promise.resolve();
    current.media = third;
    browser.triggerFocus();
    assert.equal(thirdAttempts, 1);
    await Promise.resolve();
    await Promise.resolve();
    stop();
    await delay(80);
    assert.equal(secondAttempts, 1, '第二媒体的重试应随切换被取消');
    assert.equal(thirdAttempts, 1, '当前媒体的重试应随保活停止被取消');
    assert.equal(first.playCalls, 1);
  } finally {
    stop();
  }
});

test('同一媒体上旧 keepAlive 的清理只停止自己的播放重试，不影响新会话继续重试', async () => {
  installBrowserMocks();
  const media = createPlayableMedia({ tagName: 'VIDEO' });
  let attempts = 0;
  media.play = function () { attempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  registry.patch(api.AiWorkspace, 'getMedia', () => media);
  const stopOld = api.AiWorkspace.keepAlive(() => true, { playRetryDelay: 18 });
  const stopNew = api.AiWorkspace.keepAlive(() => true, { playRetryDelay: 18 });
  try {
    assert.equal(attempts, 2, '两个 keepAlive 各尝试一次');
    await Promise.resolve();
    await Promise.resolve();
    stopOld();
    assert.equal(await waitFor(() => attempts >= 3, { timeout: 400 }), true, '新会话的重试不应被旧清理停止');
  } finally {
    stopOld();
    stopNew();
  }
  const afterStop = attempts;
  await delay(50);
  assert.equal(attempts, afterStop, '新会话清理后不应再有重试');
});

test('legacy applySpeed 的旧媒体重试在停止后立即重启时不复活，新代次正常起播', async () => {
  installBrowserMocks();
  const oldAudio = createPlayableMedia({ tagName: 'AUDIO' });
  let oldAttempts = 0;
  oldAudio.play = function () { oldAttempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  const oldController = api.Player.applySpeed(oldAudio, true, { retryDelay: 25, maxAttempts: 3 });
  try {
    assert.equal(oldAttempts, 1);
    await Promise.resolve();
    await Promise.resolve();
    api.Session.stop();
    api.Session.begin();
    await delay(70);
    assert.equal(oldAttempts, 1, '旧代次的音频重试不应在新会话中继续执行');

    const freshAudio = createPlayableMedia({ tagName: 'AUDIO' });
    let freshAttempts = 0;
    freshAudio.play = function () { freshAttempts += 1; this.playCalls += 1; this.paused = false; return Promise.resolve(); };
    const freshController = api.Player.applySpeed(freshAudio, true, { retryDelay: 8, maxAttempts: 3 });
    try {
      assert.equal(freshAttempts, 1);
      assert.equal(freshAudio.paused, false);
    } finally {
      freshController.stop();
    }
  } finally {
    oldController.stop();
  }
});

test('legacy blockPause 的旧媒体重试在停止后立即重启时同样失效（覆盖 ProNew 丢弃清理句柄路径）', async () => {
  const oldMedia = createPlayableMedia({ tagName: 'VIDEO' });
  let oldAttempts = 0;
  oldMedia.play = function () { oldAttempts += 1; this.playCalls += 1; return Promise.reject(new Error('blocked')); };
  const oldCleanup = api.Player.blockPause(oldMedia, () => true, { retryDelay: 25 });
  try {
    assert.equal(oldAttempts, 1);
    await Promise.resolve();
    await Promise.resolve();
    api.Session.stop();
    api.Session.begin();
    await delay(70);
    assert.equal(oldAttempts, 1, '旧代次的 blockPause 重试不应在重启后继续调用 play');

    const freshMedia = createPlayableMedia({ tagName: 'VIDEO' });
    const freshCleanup = api.Player.blockPause(freshMedia, () => true, { retryDelay: 8 });
    try {
      assert.equal(freshMedia.playCalls, 1);
      assert.equal(freshMedia.paused, false);
    } finally {
      freshCleanup();
    }
  } finally {
    oldCleanup();
  }
});

test('handleMedia 会接管新媒体起播并重置起播/完成计时，不沿用旧媒体 startTime', async () => {
  const browser = installBrowserMocks();
  const first = createPlayableMedia({ tagName: 'VIDEO' });
  first.currentTime = 50;
  const second = createPlayableMedia({ tagName: 'VIDEO' });
  second.currentTime = 0;
  const third = createPlayableMedia({ tagName: 'VIDEO' });
  third.currentTime = 20;
  const current = { media: first };
  browser.state.video = first;
  browser.state.display = { innerText: '00:23 / 00:23' };
  registry.patch(api.AiWorkspace, 'getMedia', () => current.media);
  registry.patch(api.AiWorkspace, 'getActiveLeafTitle', () => '测试视频');
  registry.patch(api.Utils, 'getDDL', async () => 500);

  let pollCall = 0;
  let completionTick = 0;
  registry.patch(api.Utils, 'poll', async (checker, { shouldStop = () => api.Session.isStopped() } = {}) => {
    pollCall += 1;
    const phase = pollCall;
    for (let iteration = 0; iteration < 40; iteration += 1) {
      if (shouldStop()) return false;
      if (phase === 2 && iteration === 0) {
        current.media = second;
        browser.triggerFocus();
      }
      if (phase === 2 && iteration >= 1) second.currentTime += 0.25;
      if (phase === 3 && iteration === 0) {
        current.media = third;
        browser.triggerFocus();
      }
      if (phase === 3 && iteration >= 1) {
        third.currentTime += 0.5;
        completionTick = iteration;
      }
      await Promise.resolve();
      if (checker()) return true;
    }
    return false;
  });

  const runner = new api.AiWorkspaceRunner();
  const ok = await runner.handleMedia({ type: 'video', leafId: 'leaf-1' });
  assert.equal(ok, true);
  assert.equal(first.playCalls, 1);
  assert.equal(second.playCalls, 1, '起播确认期间替换的新媒体必须被自动起播');
  assert.equal(third.playCalls, 1, '播放期间替换的新媒体也必须被自动起播');
  assert.equal(second.paused, false);
  assert.equal(third.paused, false);
  assert.ok(third.currentTime >= 23, '完成判定应从新媒体的 currentTime=20 起再观察至少 3 秒，实际 tick=' + completionTick);
  assert.equal(api.PauseGuard.installed.size, 0);
  assert.equal(api.RateUnlock.installedMedia.size, 0);
});

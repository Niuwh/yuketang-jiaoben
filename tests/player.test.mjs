import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { api, createPatchRegistry, setupBase, teardownBase } from './helpers.mjs';

let registry;
let ctx;
beforeEach(() => {
  registry = createPatchRegistry();
  ctx = setupBase(registry);
  registry.patch(globalThis, 'navigator', { userActivation: { isActive: false } });
});
afterEach(() => teardownBase(registry));

function createFakeMedia({ rate = 1, volume = 0.8, muted = false, defaultMuted = false } = {}) {
  const media = {
    _rate: rate,
    volume,
    muted,
    defaultMuted,
    ended: false,
    paused: true,
    currentTime: 0,
    duration: 100,
    isConnected: true,
    pauseCalls: 0,
    playCalls: 0
  };
  Object.defineProperty(media, 'playbackRate', {
    configurable: true,
    enumerable: true,
    get() { return this._rate; },
    set(value) { this._rate = Number(value); }
  });
  media.originalPause = function () { this.pauseCalls += 1; };
  media.pause = media.originalPause;
  media.play = function () { this.playCalls += 1; this.paused = false; return Promise.resolve(); };
  return media;
}

function installMuteDom({ video, withButton = true, onButtonClick = null } = {}) {
  let button = null;
  if (withButton) {
    button = {
      clicks: 0,
      click() { this.clicks += 1; if (onButtonClick) onButtonClick(video); }
    };
  }
  const document = {
    querySelector(selector) {
      if (selector.includes('xt-volumebutton')) return button;
      if (selector === 'video') return video;
      return null;
    }
  };
  registry.patch(globalThis, 'document', document);
  return { button };
}

test('Player.mute 在点击原生按钮前记录原始状态，重复调用保持幂等且可完整还原', () => {
  const video = createFakeMedia({ rate: 1, volume: 0.8, muted: false, defaultMuted: false });
  const { button } = installMuteDom({
    video,
    onButtonClick: media => { media.muted = !media.muted; }
  });
  api.Player.mute();
  assert.deepEqual(api.PageRestore.mediaStates.get(video), {
    playbackRate: 1, volume: 0.8, muted: false, defaultMuted: false
  });
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0);
  assert.equal(button.clicks, 1);

  api.Player.mute();
  assert.equal(button.clicks, 1, '已经静音后再次调用不应再点 toggle 按钮');
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0);

  api.PageRestore.restoreAll();
  assert.equal(video.muted, false);
  assert.equal(video.volume, 0.8);
  assert.equal(video.defaultMuted, false);
  assert.equal(video.playbackRate, 1);
});

test('Player.mute 对用户原本静音的视频不会先点按钮解除静音', () => {
  const video = createFakeMedia({ rate: 1.25, volume: 0.6, muted: true, defaultMuted: true });
  const { button } = installMuteDom({
    video,
    onButtonClick: media => { media.muted = !media.muted; }
  });
  api.Player.mute();
  assert.equal(button.clicks, 0);
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0);
  assert.deepEqual(api.PageRestore.mediaStates.get(video), {
    playbackRate: 1.25, volume: 0.6, muted: true, defaultMuted: true
  });
  api.PageRestore.restoreAll();
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0.6);
  assert.equal(video.defaultMuted, true);
  assert.equal(video.playbackRate, 1.25);
});

test('Player.mute 在页面缺少原生静音按钮时仍直接静音并可还原', () => {
  const video = createFakeMedia({ volume: 0.7, muted: false });
  installMuteDom({ video, withButton: false });
  api.Player.mute();
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0);
  api.PageRestore.restoreAll();
  assert.equal(video.muted, false);
  assert.equal(video.volume, 0.7);
});

test('Player.mute 在会话已停止时不点击按钮也不修改媒体', () => {
  const video = createFakeMedia({ volume: 0.5, muted: false });
  const { button } = installMuteDom({ video, onButtonClick: media => { media.muted = !media.muted; } });
  api.Session.stop();
  api.Player.mute();
  assert.equal(button.clicks, 0);
  assert.equal(video.muted, false);
  assert.equal(video.volume, 0.5);
  assert.equal(api.PageRestore.mediaStates.has(video), false);
});

test('PauseGuard 的旧租约不能拆掉后来者的包装，释放最后租约才恢复原 pause', () => {
  const media = createFakeMedia();
  let allowPause = false;
  const firstRelease = api.PauseGuard.install(media, () => allowPause);
  assert.equal(typeof firstRelease, 'function');
  assert.notEqual(media.pause, media.originalPause);
  media.pause();
  assert.equal(media.pauseCalls, 0, '拦截期间应吞掉 pause');
  assert.equal(api.PauseGuard.installed.has(media), true);

  const secondRelease = api.PauseGuard.install(media, () => allowPause);
  firstRelease();
  assert.equal(api.PauseGuard.installed.has(media), true, '旧租约释放不应影响新租约');
  allowPause = true;
  media.pause();
  assert.equal(media.pauseCalls, 1);
  allowPause = false;
  secondRelease();
  assert.equal(api.PauseGuard.installed.has(media), false);
  assert.equal(media.pause, media.originalPause);
  media.pause();
  assert.equal(media.pauseCalls, 2);
});

test('PauseGuard 卸载后重新安装会使用新租约，旧释放函数不会误删新包装', () => {
  const media = createFakeMedia();
  const oldRelease = api.PauseGuard.install(media, () => false);
  api.PauseGuard.uninstallAll();
  const newRelease = api.PauseGuard.install(media, () => false);
  assert.equal(typeof newRelease, 'function');
  oldRelease();
  assert.equal(api.PauseGuard.installed.has(media), true);
  assert.notEqual(media.pause, media.originalPause);
  newRelease();
  assert.equal(api.PauseGuard.installed.has(media), false);
});

test('RateUnlock 使用租约保护倍速拦截，旧租约或旧会话释放不会移除新包装', () => {
  const media = createFakeMedia({ rate: 2 });
  const firstRelease = api.RateUnlock.ensure(media);
  assert.equal(typeof firstRelease, 'function');
  media.playbackRate = 1;
  assert.equal(media.playbackRate, 2, '低于目标倍速的非手动回写应被拦截');

  const secondRelease = api.RateUnlock.ensure(media);
  firstRelease();
  assert.equal(api.RateUnlock.installedMedia.has(media), true);
  media.playbackRate = 1.25;
  assert.equal(media.playbackRate, 2);
  secondRelease();
  assert.equal(api.RateUnlock.installedMedia.has(media), false);
  media.playbackRate = 1.25;
  assert.equal(media.playbackRate, 1.25, '最后一个租约释放后应恢复原始 setter');

  const thirdRelease = api.RateUnlock.ensure(media);
  media.playbackRate = 2;
  api.RateUnlock.uninstallAll();
  const fourthRelease = api.RateUnlock.ensure(media);
  thirdRelease();
  assert.equal(api.RateUnlock.installedMedia.has(media), true);
  fourthRelease();
  assert.equal(api.RateUnlock.installedMedia.has(media), false);
});

test('RateUnlock 被动 ensure 不夺取已有 owner 的租约，也不返回可释放权限', () => {
  const media = createFakeMedia({ rate: 2 });
  const ownerRelease = api.RateUnlock.ensure(media);
  assert.equal(typeof ownerRelease, 'function');
  const passiveResult = api.RateUnlock.ensure(media, { takeover: false });
  assert.equal(passiveResult, null);
  media.playbackRate = 1;
  assert.equal(media.playbackRate, 2);
  ownerRelease();
  assert.equal(api.RateUnlock.installedMedia.has(media), false);
  assert.equal(typeof api.RateUnlock.ensure(media, { takeover: false }), 'function', '没有 owner 时被动调用仍可创建包装');
  api.RateUnlock.uninstallAll();
});

test('包装释放同时覆盖原型上的 playbackRate 与 pause，不残留自有属性', () => {
  class FakeHTMLMediaElement {
    pause() { this.pauseCalls = (this.pauseCalls || 0) + 1; }
  }
  Object.defineProperty(FakeHTMLMediaElement.prototype, 'playbackRate', {
    configurable: true,
    get() { return this._rate; },
    set(value) { this._rate = Number(value); }
  });
  registry.patch(globalThis, 'HTMLMediaElement', FakeHTMLMediaElement);
  const media = Object.create(FakeHTMLMediaElement.prototype);
  media._rate = 2;
  media.ended = false;
  media.currentTime = 0;
  media.duration = 100;

  const releaseRate = api.RateUnlock.ensure(media);
  assert.equal(Object.prototype.hasOwnProperty.call(media, 'playbackRate'), true);
  media.playbackRate = 1;
  assert.equal(media.playbackRate, 2);
  releaseRate();
  assert.equal(Object.prototype.hasOwnProperty.call(media, 'playbackRate'), false);
  media.playbackRate = 1.25;
  assert.equal(media.playbackRate, 1.25);

  const releasePause = api.PauseGuard.install(media, () => false);
  assert.equal(Object.prototype.hasOwnProperty.call(media, 'pause'), true);
  releasePause();
  assert.equal(Object.prototype.hasOwnProperty.call(media, 'pause'), false);
  media.pause();
  assert.equal(media.pauseCalls, 1);
});

test('Player.blockPause 的清理只释放自己的租约，不会拆除后来者安装的拦截', async () => {
  const media = createFakeMedia();
  const stopBlock = api.Player.blockPause(media, () => true);
  assert.equal(api.PauseGuard.installed.has(media), true);
  assert.equal(media.playCalls, 1);
  const newerRelease = api.PauseGuard.install(media, () => false);
  stopBlock();
  assert.equal(api.PauseGuard.installed.has(media), true, '旧任务清理不应影响新任务包装');
  assert.notEqual(media.pause, media.originalPause);
  newerRelease();
  assert.equal(api.PauseGuard.installed.has(media), false);
});

function installKeepAliveGlobals() {
  const listeners = { window: new Map(), document: new Map() };
  const makeTarget = bucket => ({
    addEventListener(type, handler) { bucket.set(type, handler); },
    removeEventListener(type, handler) { if (bucket.get(type) === handler) bucket.delete(type); }
  });
  const fakeWindow = makeTarget(listeners.window);
  const fakeDocument = makeTarget(listeners.document);
  registry.patch(globalThis, 'window', fakeWindow);
  registry.patch(globalThis, 'document', fakeDocument);
  return {
    triggerFocus() {
      const handler = listeners.window.get('focus');
      if (handler) handler();
    }
  };
}

test('keepAlive 更换媒体时释放旧媒体的 PauseGuard 与 RateUnlock 包装，停止时释放当前媒体', () => {
  const first = createFakeMedia({ rate: 1, volume: 0.8, muted: false });
  const middle = createFakeMedia({ rate: 1, volume: 0.5, muted: false });
  const last = createFakeMedia({ rate: 1.2, volume: 0.4, muted: false });
  const current = { media: first };
  registry.patch(api.AiWorkspace, 'getMedia', () => current.media);
  const { triggerFocus } = installKeepAliveGlobals();
  let stopKeepAlive = null;
  try {
    stopKeepAlive = api.AiWorkspace.keepAlive(() => true);
    assert.equal(api.PauseGuard.installed.has(first), true);
    assert.equal(api.RateUnlock.installedMedia.has(first), true);
    assert.equal(first.playbackRate, 2);
    assert.equal(first.muted, true);
    assert.equal(first.volume, 0);

    current.media = middle;
    triggerFocus();
    assert.equal(api.PauseGuard.installed.has(first), false, '旧媒体的暂停包装应及时释放');
    assert.equal(api.RateUnlock.installedMedia.has(first), false, '旧媒体的倍速包装应及时释放');
    assert.equal(first.pause, first.originalPause);
    first.playbackRate = 1.25;
    assert.equal(first.playbackRate, 1.25);
    assert.equal(api.PauseGuard.installed.has(middle), true);
    assert.equal(api.RateUnlock.installedMedia.has(middle), true);
    assert.equal(middle.playbackRate, 2);
    assert.equal(middle.muted, true);

    current.media = last;
    triggerFocus();
    assert.equal(api.PauseGuard.installed.has(middle), false);
    assert.equal(api.RateUnlock.installedMedia.has(middle), false);
    assert.equal(api.PauseGuard.installed.has(last), true);
    assert.equal(api.RateUnlock.installedMedia.has(last), true);
    assert.equal(last.playbackRate, 2);
    assert.equal(api.PageRestore.mediaStates.has(first), true, '还原快照应保留到停止刷课时统一还原');
  } finally {
    if (stopKeepAlive) stopKeepAlive();
  }
  assert.equal(api.PauseGuard.installed.has(last), false);
  assert.equal(api.RateUnlock.installedMedia.has(last), false);
  assert.equal(api.PauseGuard.installed.size, 0);
  assert.equal(api.RateUnlock.installedMedia.size, 0);
  assert.equal(last.pause, last.originalPause);

  api.PageRestore.restoreAll();
  assert.equal(first.playbackRate, 1);
  assert.equal(first.volume, 0.8);
  assert.equal(first.muted, false);
  assert.equal(middle.volume, 0.5);
  assert.equal(last.playbackRate, 1.2);
  assert.equal(api.PageRestore.mediaStates.size, 0);
});

test('keepAlive 发现当前媒体的包装被保存设置或手动还原卸载时会在下一拍补装', () => {
  const media = createFakeMedia({ rate: 1, volume: 0.8, muted: false });
  registry.patch(api.AiWorkspace, 'getMedia', () => media);
  const { triggerFocus } = installKeepAliveGlobals();
  let stopKeepAlive = null;
  try {
    stopKeepAlive = api.AiWorkspace.keepAlive(() => true);
    assert.equal(api.PauseGuard.installed.has(media), true);
    assert.equal(api.RateUnlock.installedMedia.has(media), true);
    // 保存脚本设置时目前只会卸载 RateUnlock，KeepAlive 需要自动恢复倍速拦截
    api.RateUnlock.uninstallAll();
    assert.equal(api.RateUnlock.installedMedia.has(media), false);
    triggerFocus();
    assert.equal(api.RateUnlock.installedMedia.has(media), true);
    media.playbackRate = 1;
    assert.equal(media.playbackRate, 2);

    // 两个包装都被卸载时，下一拍全部补装，停止后仍能清理干净
    api.RateUnlock.uninstallAll();
    api.PauseGuard.uninstallAll();
    triggerFocus();
    assert.equal(api.PauseGuard.installed.has(media), true);
    assert.equal(api.RateUnlock.installedMedia.has(media), true);
  } finally {
    stopKeepAlive();
  }
  assert.equal(api.PauseGuard.installed.size, 0);
  assert.equal(api.RateUnlock.installedMedia.size, 0);
});

test('keepAlive 旧会话的清理不会拆除同一媒体上新会话的拦截包装', () => {
  const media = createFakeMedia({ rate: 1, volume: 0.8, muted: false });
  registry.patch(api.AiWorkspace, 'getMedia', () => media);
  installKeepAliveGlobals();
  const stopOld = api.AiWorkspace.keepAlive(() => true);
  const stopNew = api.AiWorkspace.keepAlive(() => true);
  try {
    assert.equal(api.PauseGuard.installed.has(media), true);
    assert.equal(api.RateUnlock.installedMedia.has(media), true);
    stopOld();
    assert.equal(api.PauseGuard.installed.has(media), true, '旧 keepAlive 不应卸载新 keepAlive 的暂停包装');
    assert.equal(api.RateUnlock.installedMedia.has(media), true, '旧 keepAlive 不应卸载新 keepAlive 的倍速包装');
    media.playbackRate = 1;
    assert.equal(media.playbackRate, 2);
    assert.notEqual(media.pause, media.originalPause);
  } finally {
    stopOld();
    stopNew();
  }
  assert.equal(api.PauseGuard.installed.has(media), false);
  assert.equal(api.RateUnlock.installedMedia.has(media), false);
  assert.equal(media.pause, media.originalPause);
});

test('keepAlive 更换媒体时只释放自己的旧包装，保留其他 owner 在同一媒体上的新包装', () => {
  const first = createFakeMedia({ rate: 1 });
  const second = createFakeMedia({ rate: 1 });
  const current = { media: first };
  registry.patch(api.AiWorkspace, 'getMedia', () => current.media);
  const { triggerFocus } = installKeepAliveGlobals();
  let stopKeepAlive = null;
  let releaseExternalPause = null;
  let releaseExternalRate = null;
  try {
    stopKeepAlive = api.AiWorkspace.keepAlive(() => true);
    releaseExternalPause = api.PauseGuard.install(first, () => true);
    releaseExternalRate = api.RateUnlock.ensure(first);
    current.media = second;
    triggerFocus();
    assert.equal(api.PauseGuard.installed.has(first), true, '较新的外部暂停包装应由其 owner 释放');
    assert.equal(api.RateUnlock.installedMedia.has(first), true, '较新的外部倍速包装应由其 owner 释放');
    assert.equal(api.PauseGuard.installed.has(second), true);
    assert.equal(api.RateUnlock.installedMedia.has(second), true);
  } finally {
    if (stopKeepAlive) stopKeepAlive();
    if (releaseExternalPause) releaseExternalPause();
    if (releaseExternalRate) releaseExternalRate();
  }
  assert.equal(api.PauseGuard.installed.size, 0);
  assert.equal(api.RateUnlock.installedMedia.size, 0);
});

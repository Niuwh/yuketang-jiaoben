import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const api = require('../yuketang.js');

export class MemoryStorage {
  constructor() { this.data = new Map(); }
  getItem(key) { return this.data.has(String(key)) ? this.data.get(String(key)) : null; }
  setItem(key, value) { this.data.set(String(key), String(value)); }
  removeItem(key) { this.data.delete(String(key)); }
  clear() { this.data.clear(); }
}

export class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
}

export function createPatchRegistry() {
  const originals = [];
  return {
    patch(target, key, value) {
      originals.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
      Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: true });
    },
    restore() {
      while (originals.length) {
        const [target, key, descriptor] = originals.pop();
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
      }
    }
  };
}

export function setupBase(registry) {
  try { api.PageRestore.restoreAll(); } catch (_) { }
  const storage = new MemoryStorage();
  registry.patch(globalThis, 'localStorage', storage);
  api.Solver.activeRequests.clear();
  api.Session.begin();
  registry.patch(api.Utils, 'sleep', async () => {});
  const logs = [];
  const resets = [];
  const panel = {
    log(message) { logs.push(String(message)); },
    warn(message) { logs.push('WARN ' + message); },
    error(message) { logs.push('ERROR ' + message); },
    resetStartButton(text) { resets.push(text); }
  };
  api.__setPanel(panel);
  return { storage, logs, resets, panel };
}

export function teardownBase(registry) {
  try { api.PageRestore.restoreAll(); } catch (_) { }
  try { api.Solver.abortActiveRequests(); } catch (_) { }
  api.__setPanel(undefined);
  registry.restore();
}

export function createNativeChoiceFixture({ type = 'radio', count = 4, checked = [], withSubmit = true } = {}) {
  const state = Array.from({ length: count }, (_, index) => checked.includes(index));
  const clicks = [];
  const changes = [];
  const labelEvents = [];
  let submit = null;
  const defaultView = { Event: FakeEvent, MouseEvent: FakeEvent };
  const ownerDocument = {
    defaultView,
    querySelectorAll(selector) {
      return withSubmit && selector.includes('primary') && submit ? [submit] : [];
    }
  };
  if (withSubmit) {
    submit = {
      ownerDocument, innerText: '提交', className: 'el-button', disabled: false, offsetParent: {},
      clicks: 0, events: [],
      click() { this.clicks += 1; },
      dispatchEvent(event) { this.events.push(event.type); return true; }
    };
  }
  const options = state.map((_, index) => {
    const input = {
      type,
      get checked() { return state[index]; },
      set checked(value) { state[index] = Boolean(value); },
      dispatchEvent(event) { changes.push({ index, type: event.type }); return true; }
    };
    const label = {
      ownerDocument,
      className: type === 'radio' ? 'el-radio' : 'el-checkbox',
      getAttribute() { return null; },
      dispatchEvent(event) { labelEvents.push({ index, type: event.type }); return true; },
      click() {
        clicks.push(index);
        if (type === 'radio') {
          state.fill(false);
          state[index] = true;
        } else {
          state[index] = !state[index];
        }
      }
    };
    const checkboxSelector = 'input[type="checkbox"], label.el-checkbox, .el-checkbox, [role="checkbox"]';
    const radioLabelSelector = 'label.el-radio, label.el-checkbox, .el-radio, .el-checkbox, [role="radio"], [role="checkbox"]';
    const option = {
      ownerDocument,
      className: 'option-item',
      getAttribute() { return null; },
      matches(selector) { return selector === checkboxSelector ? type === 'checkbox' : false; },
      querySelector(selector) {
        if (selector === 'input' || selector === 'input[type="radio"], input[type="checkbox"]') return input;
        if (selector === checkboxSelector) return type === 'checkbox' ? input : null;
        if (selector === 'label.el-radio') return type === 'radio' ? label : null;
        if (selector === 'label.el-checkbox') return type === 'checkbox' ? label : null;
        if (selector === radioLabelSelector) return label;
        if (selector === '.is-checked, [aria-checked="true"]') return null;
        return null;
      }
    };
    return option;
  });
  const body = {
    ownerDocument,
    parentElement: { querySelectorAll() { return []; } },
    querySelectorAll(selector) { return withSubmit && submit && selector.includes('button') ? [submit] : []; }
  };
  return { options, state, clicks, changes, labelEvents, body, ownerDocument, submit };
}

export function createCustomChoiceFixture({ initiallyChecked = false, clickEffect = null, withSubmit = true } = {}) {
  const state = { checked: initiallyChecked };
  const labelClicks = [];
  let submit = null;
  const defaultView = { Event: FakeEvent, MouseEvent: FakeEvent };
  const ownerDocument = {
    defaultView,
    querySelectorAll(selector) { return withSubmit && submit && selector.includes('primary') ? [submit] : []; }
  };
  if (withSubmit) {
    submit = {
      ownerDocument, innerText: '提交', className: 'el-button', disabled: false, offsetParent: {},
      clicks: 0, events: [],
      click() { this.clicks += 1; },
      dispatchEvent(event) { this.events.push(event.type); return true; }
    };
  }
  const label = {
    ownerDocument,
    get className() { return state.checked ? 'el-radio is-checked' : 'el-radio'; },
    getAttribute(name) { return name === 'aria-checked' ? String(state.checked) : null; },
    events: [],
    dispatchEvent(event) { this.events.push(event.type); return true; },
    click() { labelClicks.push('click'); if (clickEffect) clickEffect(state); }
  };
  const checkboxSelector = 'input[type="checkbox"], label.el-checkbox, .el-checkbox, [role="checkbox"]';
  const radioLabelSelector = 'label.el-radio, label.el-checkbox, .el-radio, .el-checkbox, [role="radio"], [role="checkbox"]';
  const option = {
    ownerDocument,
    className: 'option-item',
    getAttribute() { return null; },
    matches() { return false; },
    querySelector(selector) {
      if (selector === 'label.el-radio' || selector === radioLabelSelector) return label;
      if (selector === '.is-checked, [aria-checked="true"]') return state.checked ? label : null;
      return null;
    }
  };
  const body = {
    ownerDocument,
    parentElement: { querySelectorAll() { return []; } },
    querySelectorAll(selector) { return withSubmit && submit && selector.includes('button') ? [submit] : []; }
  };
  return { options: [option], label, state, labelClicks, body, ownerDocument, submit };
}

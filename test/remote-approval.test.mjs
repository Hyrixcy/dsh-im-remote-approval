import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, deriveWeixinConversationKey } from '../lib/config.js';
import { ImControl, ROUTES } from '../lib/control.js';
import { RemoteApprovalRuntime } from '../lib/runtime.js';
import {
  buildQueueUpdate,
  buildReasonSummary,
  extractOperationPreview,
  formatSessionLabel,
  permissionLabel,
  pickApprovalWhy,
} from '../lib/messages.js';
import { apply } from '../index.js';

const silentLogger = { warn() {}, info() {}, error() {} };
const BOT = 'wx_test_bot';
const USER = 'user-1@im.wechat';
const OLD_SESSION = 'session-old';

function makeDshIm({ targets = [], send } = {}) {
  const calls = [];
  const created = [];
  const state = {
    listTargetsFails: 0,
    async listBots() {
      return [{ botId: BOT, channel: 'weixin' }];
    },
    async describeBot() {
      return { version: 1, botId: BOT, connected: true };
    },
    async listTargets() {
      if (state.listTargetsFails > 0) {
        state.listTargetsFails -= 1;
        throw Object.assign(new Error('not ready'), { code: 'unknown-bot' });
      }
      return targets;
    },
    async createTarget(botId, target) {
      created.push({ botId, target });
      targets.push({ ...target, name: target.name ?? '手机远程授权' });
      return targets.at(-1);
    },
    async send(botId, targetId, text, options = {}) {
      calls.push({ botId, targetId, text, options });
      if (send) return send(botId, targetId, text, options);
      return { sent: true };
    },
  };
  return { ...state, calls, created, targets, state };
}

class FakeControl {
  constructor({ binding = OLD_SESSION, settings, targetSync = false, failures = {} } = {}) {
    this.state = {
      binding,
      targetSync,
      settings: settings ?? { mirrorUserInput: false, deliverModelAnswers: false, inputIcon: '', modelIcon: '' },
    };
    this.calls = [];
    this.failures = new Map(Object.entries(failures));
    this.failAlways = new Set();
  }

  async #run(name, args, mutate) {
    this.calls.push({ name, args });
    const failure = this.failures.get(name);
    if (failure) {
      this.failures.delete(name);
      throw failure;
    }
    if (this.failAlways.has(name)) {
      throw Object.assign(new Error(`${name} is still failing`), { code: 'restore-failed' });
    }
    if (mutate) mutate();
  }

  async getWeixinBinding(botId, conversationKey) {
    await this.#run('getBinding', { botId, conversationKey });
    return { botId, conversationKey, sessionId: this.state.binding };
  }

  async setWeixinBinding(botId, conversationKey, sessionId) {
    await this.#run('setBinding', { botId, conversationKey, sessionId }, () => {
      this.state.binding = sessionId;
    });
    return { botId, conversationKey, sessionId };
  }

  async setTargetSessionSync(botId, targetId, enabled) {
    await this.#run('setTargetSessionSync', { botId, targetId, enabled }, () => {
      this.state.targetSync = enabled;
    });
    return { enabled, state: enabled ? 'active' : 'off' };
  }

  async getDeliverySyncSettings() {
    await this.#run('getSettings', {});
    return { ...this.state.settings };
  }

  async setDeliverySyncSettings(patch) {
    await this.#run('setSettings', { patch }, () => {
      this.state.settings = { ...this.state.settings, ...patch };
    });
    return { ...this.state.settings };
  }
}

function makeConfig(overrides = {}) {
  return normalizeConfig({
    botId: BOT,
    targetId: 'remote-approval',
    targetKind: 'user',
    targetRoute: { toUserId: USER },
    ...overrides,
  });
}

const TITLES = new Map([
  ['session-a', '修复登录流程'],
  ['session-b', '排查支付回调'],
]);

function makeTitleServices() {
  return {
    sessionQuery: {
      async readTitle(sessionId) {
        return TITLES.has(sessionId) ? { title: TITLES.get(sessionId) } : undefined;
      },
    },
    workspaceRegistry: {
      resolveBySession(sessionId) {
        return { title: sessionId === 'session-a' ? '工作区 A' : '' };
      },
    },
  };
}

/**
 * Build a live-Session-shaped fixture that supports dsh-im's synchronous
 * snapshotEvents/ownEvents reads, without depending on the real application.
 */
function makeRequest({
  sessionId = 'session-a',
  toolName = 'pwsh',
  callId = 'call-1',
  args = JSON.stringify({ command: 'npm test', description: '运行测试' }),
  reason = 'Verify the change works',
  displayReason = { zh: '验证修改是否通过。', en: 'Verify the change works.' },
  signal,
} = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, data: { callId, name: toolName, arguments: args } },
    { type: 'approval/asked', seq: 3, data: { id: `approval-${callId}`, callId, toolName, reason } },
  ];
  const session = {
    id: sessionId,
    seq: 4,
    inheritedEventCount: 0,
    ownEvents() {
      return events;
    },
    snapshotEvents(from = 0, to = session.seq) {
      return events.filter((event) => event.seq >= from && event.seq < to);
    },
  };
  const controller = new AbortController();
  return {
    toolName,
    callId,
    reason,
    displayReason,
    signal: signal ?? controller.signal,
    agent: { id: sessionId, session },
    _session: session,
    _events: events,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeRuntime({
  dshIm = makeDshIm(),
  control = new FakeControl(),
  config = makeConfig(),
  startupWaitMs = 0,
  retryDelayMs = 0,
  services = makeTitleServices(),
  handoffGraceMs,
  sleep,
} = {}) {
  const runtime = new RemoteApprovalRuntime({
    dshIm,
    control,
    config,
    logger: silentLogger,
    startupWaitMs,
    retryDelayMs,
    sleep: sleep ?? (async () => {}),
    ...(handoffGraceMs === undefined ? {} : { handoffGraceMs }),
    ...services,
  });
  await runtime.initialize();
  return { runtime, dshIm, control };
}

async function flushEventLoop(rounds = 12) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function callsNamed(control, name) {
  return control.calls.filter((call) => call.name === name);
}

test('initialization creates the target, enables its session sync, and validates all three dsh-im routes', async () => {
  const dshIm = makeDshIm();
  const control = new FakeControl();
  const { runtime } = await makeRuntime({ dshIm, control });

  assert.equal(runtime.status().ready, true);
  assert.equal(runtime.status().conversationKey, `p2p:${USER}`);
  assert.equal(dshIm.created.length, 1);
  assert.deepEqual(dshIm.created[0].target.route, { toUserId: USER });
  assert.equal(control.state.targetSync, true);
  assert.equal(callsNamed(control, 'setTargetSessionSync').at(-1).args.enabled, true);
  assert.equal(callsNamed(control, 'setBinding').length, 0, 'initialization must not move the chat binding');
  assert.equal(callsNamed(control, 'getSettings').length, 1, 'initialization validates the delivery-sync route');
});

test('a manual approval is bound, personalized in Chinese, and restored after it resolves', async () => {
  const { runtime, control, dshIm } = await makeRuntime();
  const request = makeRequest();
  let stateDuringNext;
  let reasonDuringNext;
  const result = await runtime.handleApproval(request, async () => {
    stateDuringNext = {
      binding: control.state.binding,
      settings: { ...control.state.settings },
    };
    reasonDuringNext = request.reason;
    return 'allowed-once';
  });

  assert.equal(result, 'allowed-once');
  assert.equal(stateDuringNext.binding, 'session-a');
  assert.equal(stateDuringNext.settings.deliverModelAnswers, true);
  assert.equal(stateDuringNext.settings.mirrorUserInput, false, 'only the final-answer switch is enabled');
  assert.match(reasonDuringNext, /来自会话「修复登录流程」（a）/u);
  assert.match(reasonDuringNext, /申请运行 PowerShell 命令/u);
  assert.match(reasonDuringNext, /验证修改是否通过/u);
  assert.match(reasonDuringNext, /队列：当前第 1 个，共 1 个待审批/u);
  assert.equal(request.reason, 'Verify the change works', 'the original reason is restored for later answerers');
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
  assert.equal(callsNamed(control, 'setBinding').length, 2, 'bind for approval and restore afterward');
  assert.equal(callsNamed(control, 'setSettings').length, 2, 'enable then restore the sync switch');
  assert.equal(dshIm.calls.length, 0, 'no extra proactive text is sent for a single phone-active approval');
  assert.equal(runtime.status().active, false);
});

test('a more detailed operation is reduced to a short preview while the raw arguments stay off the phone', async () => {
  const { runtime } = await makeRuntime();
  const request = makeRequest({
    args: JSON.stringify({
      command: `Write-Output '${'很长的工作内容'.repeat(30)}'`,
      timeoutMs: 120_000,
      secretToken: 'do-not-send-this-raw-field',
    }),
  });
  let callEvent;
  let reason;
  const result = await runtime.handleApproval(request, async () => {
    const session = request.agent.session;
    const events = session.snapshotEvents(0, session.seq);
    callEvent = events.find((event) => event.type === 'tool/call');
    reason = request.reason;
    return 'allowed-once';
  });
  assert.equal(result, 'allowed-once');
  assert.match(callEvent.data.arguments, /^操作：Write-Output/u);
  assert.ok(Array.from(callEvent.data.arguments).length < 90, 'operation preview stays bounded');
  assert.doesNotMatch(callEvent.data.arguments, /secretToken|timeoutMs|do-not-send/u);
  assert.match(reason, /来自会话「修复登录流程」（a）/u);
  assert.match(reason, /申请运行 PowerShell 命令/u);
  await flushEventLoop();
  assert.equal(request.agent.session.snapshotEvents(0, 4).find((event) => event.type === 'tool/call').data.arguments, request._events[1].data.arguments);
});

test('an already-open sync gate is left alone, and a chat already bound to the session is not rebound', async () => {
  const control = new FakeControl({
    binding: 'session-a',
    settings: { mirrorUserInput: false, deliverModelAnswers: true, inputIcon: 'a', modelIcon: 'b' },
  });
  const { runtime } = await makeRuntime({ control });
  const result = await runtime.handleApproval(makeRequest(), async () => 'rejected');
  assert.equal(result, 'rejected');
  assert.equal(callsNamed(control, 'setSettings').length, 0);
  assert.equal(callsNamed(control, 'setBinding').length, 0);
  assert.equal(control.state.binding, 'session-a');
  assert.equal(control.state.settings.deliverModelAnswers, true);
  assert.equal(control.state.settings.mirrorUserInput, false);
});

test('requests are processed as a FIFO queue and the active request shows the live queue position', async () => {
  const { runtime, control, dshIm } = await makeRuntime();
  const aNext = deferred();
  let aReason;
  let bStarted = false;
  let bReason;
  const aRequest = makeRequest({ sessionId: 'session-a', callId: 'call-a' });
  const bRequest = makeRequest({
    sessionId: 'session-b',
    callId: 'call-b',
    toolName: 'apply_patch',
    args: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/pay.ts\n@@\n*** End Patch' }),
    displayReason: { zh: '修复支付回调的边界情况。' },
  });

  const aPromise = runtime.handleApproval(aRequest, () => {
    aReason = aRequest.reason;
    return aNext.promise;
  });
  await flushEventLoop();
  assert.equal(control.state.binding, 'session-a');
  assert.match(aReason, /验证修改是否通过/u);
  assert.match(aReason, /队列：当前第 1 个，共 1 个待审批/u);

  const bPromise = runtime.handleApproval(bRequest, async () => {
    bStarted = true;
    bReason = bRequest.reason;
    return 'rejected';
  });
  await flushEventLoop();
  assert.equal(runtime.status().active, true);
  assert.equal(runtime.status().activeSessionId, 'session-a');
  assert.equal(runtime.status().queueLength, 1);
  assert.equal(bStarted, false, 'the second request waits behind the first one');
  assert.equal(control.state.binding, 'session-a', 'the active request keeps its chat binding');
  assert.equal(dshIm.calls.length, 1);
  assert.match(dshIm.calls[0].text, /排队更新：当前第 1 个，共 2 个待审批/u);
  assert.match(dshIm.calls[0].text, /当前：来自会话「修复登录流程」（a）/u);
  assert.match(dshIm.calls[0].text, /第 2 个：来自会话「排查支付回调」（b）/u);
  assert.match(dshIm.calls[0].text, /请先处理当前审批/u);

  aNext.resolve('allowed-once');
  assert.equal(await aPromise, 'allowed-once');
  assert.equal(await bPromise, 'rejected');
  assert.equal(bStarted, true);
  assert.match(bReason, /来自会话「排查支付回调」（b）/u);
  assert.match(bReason, /申请修改文件/u);
  assert.match(bReason, /修复支付回调的边界情况/u);
  assert.match(bReason, /队列：当前第 1 个，共 1 个待审批/u);
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
  assert.equal(runtime.status().active, false);
  assert.equal(runtime.status().queueLength, 0);
});

test('three queued requests show their positions, advance after the desktop decision, and update the queue', async () => {
  const { runtime, control, dshIm } = await makeRuntime();
  const aNext = deferred();
  const bNext = deferred();
  let bReason;
  let cReason;
  const aPromise = runtime.handleApproval(makeRequest({ sessionId: 'session-a', callId: 'a' }), () => aNext.promise); // resolves as if decided on desktop
  await flushEventLoop();
  const bRequest = makeRequest({ sessionId: 'session-b', callId: 'b' });
  const bPromise = runtime.handleApproval(bRequest, () => {
    bReason = bRequest.reason;
    return bNext.promise;
  });
  const cRequest = makeRequest({ sessionId: 'session-c', callId: 'c', toolName: 'read', args: JSON.stringify({ file_path: 'README.md' }) });
  const cPromise = runtime.handleApproval(cRequest, async () => {
    cReason = cRequest.reason;
    return 'allowed-once';
  });
  await flushEventLoop();
  assert.equal(runtime.status().queueLength, 2);
  const lastUpdate = dshIm.calls.at(-1).text;
  assert.match(lastUpdate, /排队更新：当前第 1 个，共 3 个待审批/u);
  assert.match(lastUpdate, /第 2 个：来自会话「排查支付回调」（b）/u);
  assert.match(lastUpdate, /第 3 个：来自会话 c/u);

  aNext.resolve('allowed-once');
  assert.equal(await aPromise, 'allowed-once');
  await flushEventLoop();
  assert.match(bReason, /队列：当前第 1 个，共 2 个待审批/u);
  bNext.resolve('rejected');
  assert.equal(await bPromise, 'rejected');
  assert.equal(await cPromise, 'allowed-once');
  assert.match(cReason, /申请读取文件/u);
  assert.match(cReason, /队列：当前第 1 个，共 1 个待审批/u);
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
});

test('the next queued phone prompt waits for the outcome-notice handoff window', async () => {
  const sleeps = [];
  const { runtime } = await makeRuntime({
    handoffGraceMs: 77,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const aNext = deferred();
  const aPromise = runtime.handleApproval(makeRequest({ sessionId: 'session-a', callId: 'a' }), () => aNext.promise);
  await flushEventLoop();
  const bPromise = runtime.handleApproval(
    makeRequest({ sessionId: 'session-b', callId: 'b' }),
    async () => 'allowed-once',
  );
  await flushEventLoop();
  assert.equal(sleeps.filter((ms) => ms === 77).length, 0, 'no handoff wait while the active approval is still pending');

  aNext.resolve('allowed-once');
  assert.equal(await aPromise, 'allowed-once');
  assert.equal(await bPromise, 'allowed-once');
  assert.equal(sleeps.filter((ms) => ms === 77).length, 1, 'one handoff window before presenting the queued prompt');
});

test('an aborted queued request is removed without disturbing the active approval and refreshes the queue notice', async () => {
  const { runtime, control, dshIm } = await makeRuntime();
  const aNext = deferred();
  const aPromise = runtime.handleApproval(makeRequest({ sessionId: 'session-a', callId: 'a' }), () => aNext.promise);
  await flushEventLoop();
  const controller = new AbortController();
  const bRequest = makeRequest({ sessionId: 'session-b', callId: 'b', signal: controller.signal });
  let bStarted = false;
  const bPromise = runtime.handleApproval(bRequest, async () => {
    bStarted = true;
    return 'allowed-once';
  });
  await flushEventLoop();
  assert.equal(runtime.status().queueLength, 1);
  controller.abort();
  assert.equal(await bPromise, 'cancelled');
  assert.equal(bStarted, false);
  assert.equal(runtime.status().queueLength, 0);
  await flushEventLoop();
  assert.match(dshIm.calls.at(-1).text, /当前第 1 个，共 1 个待审批/u);
  assert.match(dshIm.calls.at(-1).text, /当前没有其他排队请求/u);
  aNext.resolve('allowed-once');
  assert.equal(await aPromise, 'allowed-once');
  assert.equal(control.state.binding, OLD_SESSION);
});

test('optional metadata falls back to a short session ID, a workspace title, and a bounded reason', async () => {
  const { runtime } = await makeRuntime({ services: { sessionQuery: null, workspaceRegistry: null } });
  let reason;
  const request = makeRequest({
    sessionId: 'session-12345678-aaaa-bbbb',
    displayReason: {},
    reason: 'Run a manual approval test',
  });
  const result = await runtime.handleApproval(request, async () => {
    reason = request.reason;
    return 'allowed-once';
  });
  assert.equal(result, 'allowed-once');
  assert.match(reason, /来自会话 12345678/u);
  assert.match(reason, /Run a manual approval test/u);
  await flushEventLoop();
});

test('a native approval failure still restores the chat binding and sync switch', async () => {
  const { runtime, control } = await makeRuntime();
  await assert.rejects(
    runtime.handleApproval(makeRequest(), async () => {
      throw new Error('native handler failed');
    }),
    /native handler failed/u,
  );
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
  assert.equal(runtime.status().active, false);
});

test('a partial setup failure rolls back, leaves the desktop approval available, and informs the phone', async () => {
  const control = new FakeControl({
    failures: { setSettings: Object.assign(new Error('settings locked'), { code: 'delivery-sync-settings-unavailable' }) },
  });
  const { runtime, control: fake, dshIm } = await makeRuntime({ control });
  let nextCalled = false;
  const result = await runtime.handleApproval(makeRequest(), async () => {
    nextCalled = true;
    return 'allowed-once';
  });
  assert.equal(nextCalled, true, 'the desktop/dsh-im approval pipeline must still be reached');
  assert.equal(result, 'allowed-once');
  assert.equal(fake.state.binding, OLD_SESSION);
  assert.equal(fake.state.settings.deliverModelAnswers, false);
  assert.equal(fake.calls.filter((call) => call.name === 'setBinding').length, 2, 'bind then rollback');
  await flushEventLoop();
  assert.equal(dshIm.calls.length, 2, 'one phone fallback notice and one outcome notice');
  assert.match(dshIm.calls[0].text, /手机远程授权暂时不可用/u);
  assert.match(dshIm.calls[1].text, /已批准/u);
  assert.equal(runtime.status().active, false);
  assert.equal(runtime.status().lastError?.code, 'delivery-sync-settings-unavailable');
});

test('an already aborted request is left to dsh-im/native without touching the chat binding', async () => {
  const { runtime, control } = await makeRuntime();
  const controller = new AbortController();
  controller.abort();
  let nextCalled = false;
  const result = await runtime.handleApproval(makeRequest({ signal: controller.signal }), async () => {
    nextCalled = true;
    return 'cancelled';
  });
  assert.equal(nextCalled, true);
  assert.equal(result, 'cancelled');
  assert.equal(callsNamed(control, 'setBinding').length, 0);
  assert.equal(control.state.binding, OLD_SESSION);
});

test('a chat with no previous binding stays on the approval session because Weixin exposes no unbind control', async () => {
  const control = new FakeControl({ binding: null });
  const { runtime } = await makeRuntime({ control });
  const originalWarn = silentLogger.warn;
  const warnings = [];
  silentLogger.warn = (...args) => warnings.push(args.join(' '));
  try {
    await runtime.handleApproval(makeRequest(), async () => 'allowed-once');
  } finally {
    silentLogger.warn = originalWarn;
  }
  assert.equal(control.state.binding, 'session-a');
  assert.equal(control.state.settings.deliverModelAnswers, false);
  assert.ok(warnings.some((line) => /had no previous binding/u.test(line)));
});

test('a newer binding or a user-changed sync setting is not overwritten during cleanup', async () => {
  const control = new FakeControl();
  const { runtime } = await makeRuntime({ control });
  await runtime.handleApproval(makeRequest(), async () => {
    control.state.binding = 'session-newer';
    control.state.settings.mirrorUserInput = true;
    return 'allowed-once';
  });
  assert.equal(control.state.binding, 'session-newer', 'a newer chat binding must win over stale cleanup');
  assert.equal(control.state.settings.mirrorUserInput, true);
  assert.equal(control.state.settings.deliverModelAnswers, false, 'the plugin still reverts only the field it set');
  assert.equal(callsNamed(control, 'setSettings').length, 2);
});

test('a transient restore failure is retried in the background and recovers', async () => {
  const { runtime, control, dshIm } = await makeRuntime();
  const result = await runtime.handleApproval(makeRequest(), async () => {
    control.failures.set('setBinding', Object.assign(new Error('temporary restore failure'), { code: 'restore-failed' }));
    return 'allowed-once';
  });
  assert.equal(result, 'allowed-once');
  assert.equal(runtime.status().pendingRestores, 1);
  await flushEventLoop();
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
  assert.equal(runtime.status().pendingRestores, 0);
  assert.equal(dshIm.calls.length, 0, 'no fallback text is sent after a successful background retry');
});

test('a persistently failed restore alerts the phone and prevents the next phone setup until repaired', async () => {
  const { runtime, control, dshIm } = await makeRuntime();
  const first = runtime.handleApproval(makeRequest({ sessionId: 'session-a', callId: 'a' }), async () => {
    control.failAlways.add('setBinding');
    return 'allowed-once';
  });
  assert.equal(await first, 'allowed-once');
  await flushEventLoop(24);
  assert.equal(runtime.status().pendingRestores, 1);
  assert.equal(control.state.binding, 'session-a');
  assert.ok(dshIm.calls.some((call) => /未能恢复/u.test(call.text)));

  let secondNextCalled = false;
  const second = runtime.handleApproval(makeRequest({ sessionId: 'session-b', callId: 'b' }), async () => {
    secondNextCalled = true;
    return 'allowed-once';
  });
  assert.equal(await second, 'allowed-once');
  assert.equal(secondNextCalled, true, 'the request still reaches the desktop');
  assert.equal(control.state.binding, 'session-a', 'phone setup is skipped while state is unrestored');
  assert.equal(runtime.status().pendingRestores, 1);

  control.failAlways.delete('setBinding');
  const third = runtime.handleApproval(makeRequest({ sessionId: 'session-a', callId: 'c' }), async () => {
    return 'allowed-once';
  });
  assert.equal(await third, 'allowed-once');
  assert.equal(runtime.status().pendingRestores, 0);
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
  await runtime.dispose();
});

test('startup transient failures are retried until dsh-im is ready', async () => {
  const dshIm = makeDshIm();
  dshIm.state.listTargetsFails = 3;
  const { runtime, control } = await makeRuntime({ dshIm, startupWaitMs: 1000 });
  assert.equal(runtime.status().ready, true);
  assert.equal(dshIm.created.length, 1);
  assert.equal(control.state.targetSync, true);
});

test('unsupported channels fail clearly instead of claiming remote approval works', async () => {
  const dshIm = makeDshIm();
  const runtime = new RemoteApprovalRuntime({
    dshIm,
    control: new FakeControl(),
    config: makeConfig({ channel: 'telegram' }),
    logger: silentLogger,
    startupWaitMs: 0,
  });
  await assert.rejects(runtime.initialize(), (error) => {
    assert.equal(error.code, 'unsupported-channel');
    return true;
  });
  assert.equal(runtime.status().ready, false);
});

test('disposing cancels queued requests and restores the active phone state', async () => {
  const { runtime, control } = await makeRuntime();
  const aPromise = runtime.handleApproval(makeRequest({ sessionId: 'session-a', callId: 'a' }), () => new Promise(() => {}));
  await flushEventLoop();
  let bStarted = false;
  const bPromise = runtime.handleApproval(makeRequest({ sessionId: 'session-b', callId: 'b' }), async () => {
    bStarted = true;
    return 'allowed-once';
  });
  await flushEventLoop();
  assert.equal(control.state.binding, 'session-a');
  assert.equal(runtime.status().queueLength, 1);
  await runtime.dispose();
  assert.equal(await aPromise, 'cancelled');
  assert.equal(await bPromise, 'cancelled');
  assert.equal(bStarted, false);
  assert.equal(control.state.binding, OLD_SESSION);
  assert.equal(control.state.settings.deliverModelAnswers, false);
  assert.equal(runtime.status().disposed, true);
  assert.equal(runtime.status().queueLength, 0);
});

test('queue update formatting hides raw arguments and caps the visible waiting list', () => {
  const active = { label: '会话「主会话」（1）', permission: '运行 PowerShell 命令' };
  const waiting = Array.from({ length: 6 }, (_, index) => ({
    label: `会话「等待 ${index + 1}」（${index + 2}）`,
    permission: '读取文件',
  }));
  const text = buildQueueUpdate(active, waiting);
  assert.match(text, /当前第 1 个，共 7 个待审批/u);
  assert.match(text, /第 2 个：来自会话「等待 1」/u);
  assert.match(text, /第 5 个：来自会话「等待 4」/u);
  assert.doesNotMatch(text, /第 6 个/u);
  assert.match(text, /后面还有 2 个等待/u);
  assert.match(text, /当前完成后会自动推送下一条/u);
});

test('message helpers choose localized Chinese reasons, short IDs, friendly permissions, and bounded previews', () => {
  assert.equal(formatSessionLabel({ title: '修复登录', sessionId: 'session-abcdef12-3456' }), '会话「修复登录」（abcdef12）');
  assert.equal(formatSessionLabel({ workspaceTitle: '工作区 A', sessionId: 'session-abcdef12-3456' }), '会话 abcdef12（工作区 A）');
  assert.equal(permissionLabel('pwsh'), '运行 PowerShell 命令');
  assert.equal(permissionLabel('unknown_tool'), '使用工具 unknown_tool');
  assert.equal(
    pickApprovalWhy({ displayReason: { zh: '中文原因', en: 'English reason' }, reason: 'English' }),
    '中文原因',
  );
  assert.equal(pickApprovalWhy({ reason: '', displayReason: {} }), '');
  assert.equal(extractOperationPreview('pwsh', JSON.stringify({ command: 'npm test' })), 'npm test');
  assert.equal(
    extractOperationPreview('apply_patch', JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/a.ts\n*** Update File: src/b.ts\n*** End Patch' })),
    'src/a.ts、src/b.ts',
  );
  const summary = buildReasonSummary({
    sessionLabel: '会话「修复登录」（a）',
    permission: '运行 PowerShell 命令',
    why: '验证修改是否通过。',
    queueTotal: 2,
    queuePosition: 1,
  });
  assert.equal(summary, '来自会话「修复登录」（a），申请运行 PowerShell 命令；验证修改是否通过。队列：当前第 1 个，共 2 个待审批。');
});

class FakeConnection {
  constructor(resolver) {
    this.resolver = resolver;
    this.requests = [];
    this.peer = { id: 'peer-1', principal: { kind: 'owner' }, dispose: async () => { this.peerDisposed = true; } };
  }

  createSharedFetchHandler(channel) {
    this.channel = channel;
    return {
      fetch: async (request, peer) => {
        const body = await request.json();
        this.requests.push({ url: request.url, method: request.method, body, peer });
        return this.resolver(body, request);
      },
    };
  }

  createPeer(options) {
    this.peerOptions = options;
    return this.peer;
  }
}

test('the in-process control client speaks the installed dsh-im management envelope', async () => {
  const connection = new FakeConnection((body) => {
    if (body.payload.method === 'settings.delivery-sync.set') {
      return Response.json({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { mirrorUserInput: false, deliverModelAnswers: true, inputIcon: '', modelIcon: '' } },
      });
    }
    return Response.json({
      type: 'server-response',
      rpcId: body.rpcId,
      result: { ok: true, value: { sessionId: 'session-1' } },
    });
  });
  const control = new ImControl({ connection });
  const result = await control.getWeixinBinding(BOT, `p2p:${USER}`);
  assert.deepEqual(result, { sessionId: 'session-1' });
  await control.setTargetSessionSync(BOT, 'remote-approval', true);
  await control.setDeliverySyncSettings({ deliverModelAnswers: true });
  assert.equal(connection.channel, '/api');
  assert.equal(connection.requests[0].url, `http://localhost${ROUTES.weixin.path}`);
  assert.equal(connection.requests[0].method, 'POST');
  assert.equal(connection.requests[0].body.type, 'client-request');
  assert.equal(connection.requests[0].body.method, 'dsh-im/weixin');
  assert.equal(connection.requests[0].body.payload.method, 'bot.session-binding.get');
  assert.equal(connection.requests[0].body.payload.payload.botId, BOT);
  assert.equal(connection.requests[0].peer, connection.peer);
  assert.equal(connection.requests[1].body.payload.method, 'target.session-sync.set');
  assert.deepEqual(connection.requests[2].body.payload, {
    method: 'settings.delivery-sync.set',
    payload: { deliverModelAnswers: true },
  });
  await control.dispose();
  assert.equal(connection.peerDisposed, true);
});

test('a control error envelope becomes an error with the dsh-im code, and a missing route is distinguishable', async () => {
  const connection = new FakeConnection((body) => {
    if (body.payload.method === 'target.session-sync.set') {
      return Response.json({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: false, error: { code: 'session-sync-unavailable', message: 'unavailable', details: {} } },
      });
    }
    return new Response('not found', { status: 404 });
  });
  const control = new ImControl({ connection });
  await assert.rejects(control.getWeixinBinding(BOT, `p2p:${USER}`), (error) => {
    assert.equal(error.code, 'route-missing');
    return true;
  });
  await assert.rejects(control.setTargetSessionSync(BOT, 'remote-approval', true), (error) => {
    assert.equal(error.code, 'session-sync-unavailable');
    return true;
  });
  await control.dispose();
});

test('the host wiring initializes first, listens only to manual approval requests, and prepends the queue handler', async () => {
  const dshIm = makeDshIm();
  let binding = OLD_SESSION;
  const settings = { mirrorUserInput: false, deliverModelAnswers: false, inputIcon: '', modelIcon: '' };
  const connection = new FakeConnection((body) => {
    const method = body.payload.method;
    const payload = body.payload.payload;
    const reply = (value) => Response.json({
      type: 'server-response',
      rpcId: body.rpcId,
      result: { ok: true, value },
    });
    if (method === 'bot.session-binding.get') return reply({ sessionId: binding });
    if (method === 'bot.session-binding.set') {
      binding = payload.sessionId;
      return reply({ sessionId: binding });
    }
    if (method === 'target.session-sync.set') return reply({ enabled: true, state: 'active' });
    if (method === 'settings.delivery-sync.get') return reply({ ...settings });
    if (method === 'settings.delivery-sync.set') {
      Object.assign(settings, payload);
      return reply({ ...settings });
    }
    return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: { code: 'bad-method', message: 'bad' } } });
  });
  const handlers = new Map();
  const ctx = {
    dshIm,
    connection,
    ...makeTitleServices(),
    logger: silentLogger,
    effect(factory) {
      return factory();
    },
    on(event, handler, options) {
      handlers.set(event, { handler, options });
      return () => handlers.delete(event);
    },
  };
  const cleanup = await apply(ctx, makeConfig());
  assert.deepEqual([...handlers.keys()], ['approval/request']);
  assert.equal(handlers.get('approval/request').options.global, true);
  assert.equal(handlers.get('approval/request').options.prepend, true);

  const result = await handlers.get('approval/request').handler(makeRequest(), async () => {
    assert.equal(binding, 'session-a');
    assert.equal(settings.deliverModelAnswers, true);
    return 'allowed-once';
  });
  assert.equal(result, 'allowed-once');
  assert.equal(binding, OLD_SESSION);
  assert.equal(settings.deliverModelAnswers, false);
  await cleanup();
  assert.equal(handlers.size, 0);
  assert.equal(connection.peerDisposed, true);
});

test('config normalization, previews, and Weixin conversation-key derivation are strict', () => {
  const config = normalizeConfig({
    setupTimeoutMs: 5,
    maxOperationChars: 5,
    targetId: 'my-target',
    channel: 'Weixin',
  });
  assert.equal(config.setupTimeoutMs, 1000);
  assert.equal(config.maxOperationChars, 20);
  assert.equal(config.channel, 'weixin');
  assert.throws(() => normalizeConfig({ targetId: 'bad target' }), /targetId/u);
  assert.throws(() => normalizeConfig({ channel: 'bad channel' }), /channel/u);
  assert.equal(deriveWeixinConversationKey({ kind: 'user', route: { toUserId: 'wx-user' } }), 'p2p:wx-user');
  assert.equal(deriveWeixinConversationKey({ kind: 'group', route: { chatId: 'g1' } }), '');
  assert.equal(deriveWeixinConversationKey({ kind: 'user', route: {} }), '');
});

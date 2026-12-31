import { deriveWeixinConversationKey } from './config.js';
import {
  buildFallbackAlert,
  buildOutcomeNotice,
  buildQueueUpdate,
  buildReasonSummary,
  buildSyntheticArguments,
  extractOperationPreview,
  formatSessionLabel,
  permissionLabel,
  pickApprovalWhy,
} from './messages.js';

const STARTUP_WAIT_MS = 20_000;
const RETRY_DELAY_MS = 500;
const LABEL_TIMEOUT_MS = 600;
const HANDOFF_GRACE_MS = 1_000;
const NON_RETRYABLE_CODES = new Set([
  'bad-request',
  'invalid-config',
  'invalid-target',
  'target-missing',
  'target-rejected',
  'unsupported-channel',
  'unsupported-target',
]);

function configError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeSettings(value) {
  const input = value && typeof value === 'object' ? value : {};
  return {
    mirrorUserInput: input.mirrorUserInput === true,
    deliverModelAnswers: input.deliverModelAnswers === true,
    inputIcon: typeof input.inputIcon === 'string' ? input.inputIcon : '',
    modelIcon: typeof input.modelIcon === 'string' ? input.modelIcon : '',
  };
}

function findNativeToolCall(session, callId, toolName) {
  if (!session || typeof callId !== 'string' || !callId) return null;
  let events = [];
  try {
    if (typeof session.ownEvents === 'function') events = session.ownEvents();
    else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents();
  } catch {
    return null;
  }
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'tool/call' && event.data?.callId === callId && event.data?.name === toolName) {
      return {
        callId,
        name: toolName,
        arguments: typeof event.data.arguments === 'string' ? event.data.arguments : '',
      };
    }
  }
  return null;
}

/**
 * One queued manual approval. `promise` is what the approval waterfall awaits;
 * only the head entry is ever handed to dsh-im's native approval handler.
 */
export class RemoteApprovalRuntime {
  constructor({
    dshIm,
    control,
    config,
    logger = console,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    startupWaitMs = STARTUP_WAIT_MS,
    retryDelayMs = RETRY_DELAY_MS,
    handoffGraceMs = HANDOFF_GRACE_MS,
    sessionQuery = null,
    workspaceRegistry = null,
  }) {
    if (!dshIm || typeof dshIm.send !== 'function') {
      throw new TypeError('dsh-im proactive delivery service is required');
    }
    const requiredControl = [
      'getWeixinBinding',
      'setWeixinBinding',
      'setTargetSessionSync',
      'getDeliverySyncSettings',
      'setDeliverySyncSettings',
    ];
    if (!control || requiredControl.some((name) => typeof control[name] !== 'function')) {
      throw new TypeError('dsh-im control client is required');
    }
    this.dshIm = dshIm;
    this.control = control;
    this.config = config;
    this.logger = logger ?? console;
    this.now = now;
    this.sleep = sleep;
    this.startupWaitMs = startupWaitMs;
    this.retryDelayMs = retryDelayMs;
    this.handoffGraceMs = handoffGraceMs;
    this.sessionQuery = sessionQuery;
    this.workspaceRegistry = workspaceRegistry;

    this.ready = false;
    this.disposed = false;
    this.botId = '';
    this.targetId = config.targetId;
    this.conversationKey = '';
    this.lastError = null;
    this.initializing = null;

    this.queue = [];
    this.activeEntry = null;
    this.processing = false;
    this.processingPromise = null;
    this.nextSerial = 0;
    this.queueNoticeTask = null;
    this.queueNoticeVersion = 0;

    this.pendingRestores = new Set();
    this.restoreLoops = new Map();
    this.disposeAbort = new AbortController();
    this.disposeWait = new Promise((resolve) => {
      this.resolveDisposeWait = resolve;
    });
  }

  #warn(...args) {
    try {
      if (typeof this.logger.warn === 'function') this.logger.warn(...args);
      else console.warn(...args);
    } catch {
      // Logging must never break the approval flow.
    }
  }

  async #listTargets(botId) {
    const result = await this.dshIm.listTargets(botId);
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.targets)) return result.targets;
    return [];
  }

  async #initializeWithRetry() {
    const deadline = this.now() + this.startupWaitMs;
    let lastError;
    for (;;) {
      try {
        await this.#initializeOnce();
        return;
      } catch (error) {
        lastError = error;
        if (this.disposed || this.now() >= deadline
          || NON_RETRYABLE_CODES.has(error?.code)) {
          throw lastError;
        }
        await this.sleep(this.retryDelayMs);
      }
    }
  }

  async #initializeOnce() {
    if (this.disposed) throw new Error('dsh-im-remote-approval is disposed');
    if (this.config.channel !== 'weixin') {
      throw configError(
        'unsupported-channel',
        'Automatic phone approval binding currently supports weixin private-chat targets only. Set channel to "weixin" and use a Weixin target.',
      );
    }

    let botId = this.config.botId;
    if (!botId) {
      const listed = await this.dshIm.listBots();
      const bots = Array.isArray(listed) ? listed : Array.isArray(listed?.bots) ? listed.bots : [];
      if (bots.length === 1) {
        botId = bots[0].botId;
      } else if (bots.length > 1) {
        const connected = [];
        for (const bot of bots) {
          try {
            const info = await this.dshIm.describeBot(bot.botId);
            if (info?.connected) connected.push(bot);
          } catch {
            // A bot that cannot describe itself is not a usable automatic pick.
          }
        }
        if (connected.length !== 1) {
          throw configError(
            'invalid-config',
            'Set config.botId to choose which dsh-im bot should reach your phone.',
          );
        }
        botId = connected[0].botId;
      } else {
        throw configError(
          'invalid-config',
          'No dsh-im bot is listed yet. Connect a bot in DSH IM settings, or set config.botId.',
        );
      }
    }

    let targets = await this.#listTargets(botId);
    let target = targets.find((entry) => entry?.targetId === this.config.targetId);
    if (!target) {
      if (!this.config.targetRoute) {
        throw configError(
          'target-missing',
          `dsh-im target "${this.config.targetId}" does not exist and config.targetRoute is empty.`,
        );
      }
      try {
        await this.dshIm.createTarget(botId, {
          targetId: this.config.targetId,
          name: this.config.targetName,
          kind: this.config.targetKind,
          route: this.config.targetRoute,
        });
      } catch (error) {
        if (error?.code !== 'target-conflict') throw error;
      }
      targets = await this.#listTargets(botId);
      target = targets.find((entry) => entry?.targetId === this.config.targetId);
      if (!target) throw new Error(`dsh-im did not return the target "${this.config.targetId}"`);
    }

    if (target.kind !== 'user' || typeof target.route?.toUserId !== 'string' || !target.route.toUserId) {
      throw configError(
        'unsupported-target',
        'Automatic phone approval binding needs a Weixin private target of kind "user" with route.toUserId.',
      );
    }
    const derivedKey = deriveWeixinConversationKey(target);
    if (this.config.conversationKey && this.config.conversationKey !== derivedKey) {
      throw configError(
        'invalid-config',
        'config.conversationKey does not match the target route. It must be p2p:<route.toUserId> for a Weixin private target.',
      );
    }
    const conversationKey = derivedKey;
    if (!conversationKey) {
      throw configError('unsupported-target', 'Could not derive a Weixin private conversation key from the target.');
    }

    const callTimeout = () => AbortSignal.timeout(this.config.setupTimeoutMs);
    await this.control.getWeixinBinding(botId, conversationKey, callTimeout());
    await this.control.setTargetSessionSync(botId, target.targetId, true, callTimeout());
    await this.control.getDeliverySyncSettings(callTimeout());
    if (this.disposed) throw new Error('dsh-im-remote-approval is disposed');

    this.botId = botId;
    this.targetId = target.targetId;
    this.conversationKey = conversationKey;
    this.ready = true;
    this.lastError = null;
    try {
      this.logger.info?.(
        `[dsh-im-remote-approval] ready: dsh-im target "${this.targetId}" on ${conversationKey}`,
      );
    } catch {
      // Logging is optional.
    }
  }

  async initialize() {
    if (this.ready || this.disposed) return;
    if (this.config.enabled === false) return;
    if (!this.initializing) {
      this.initializing = this.#initializeWithRetry().catch((error) => {
        this.lastError = error;
        this.initializing = null;
        throw error;
      });
    }
    await this.initializing;
  }

  #sendMessage(text) {
    if (!text || this.disposed || !this.ready) return;
    Promise.resolve()
      .then(() => this.dshIm.send(this.botId, this.targetId, text, { format: 'plain' }))
      .catch((error) => {
        this.#warn('[dsh-im-remote-approval] phone message failed:', error?.code ?? error?.message ?? error);
      });
  }

  #sendAlert(text) {
    if (!this.config.fallbackAlert) return;
    this.#sendMessage(text);
  }

  #sendFallbackAlert(entry) {
    this.#sendAlert(buildFallbackAlert(entry));
  }

  #restoreFailureAlert() {
    this.#sendAlert('⚠️ 手机授权已结束，但未能恢复之前的聊天绑定或同步开关，请在 dsh-im 设置中检查。');
  }

  async #restore(changes) {
    if (!changes || changes.restored) return true;
    if (changes.restorePromise) return changes.restorePromise;
    changes.restorePromise = this.#restoreOnce(changes);
    try {
      return await changes.restorePromise;
    } finally {
      changes.restorePromise = null;
    }
  }

  #scheduleRestore(changes) {
    if (this.disposed) return;
    this.pendingRestores.add(changes);
    if (this.restoreLoops.has(changes)) return;
    const loop = (async () => {
      for (let attempt = 1; attempt <= 4 && !this.disposed; attempt += 1) {
        await this.sleep(attempt * 500);
        if (this.disposed) return;
        if (await this.#restore(changes)) {
          this.pendingRestores.delete(changes);
          return;
        }
      }
    })();
    this.restoreLoops.set(changes, loop);
    loop.finally(() => {
      this.restoreLoops.delete(changes);
      if (!changes.restored && !this.disposed) this.#restoreFailureAlert();
    }).catch(() => {
      // The warn calls inside #restoreOnce already recorded the cause.
    });
  }

  #prepareSignal(requestSignal) {
    const signals = [this.disposeAbort.signal, AbortSignal.timeout(this.config.setupTimeoutMs)];
    if (requestSignal) signals.unshift(requestSignal);
    return AbortSignal.any(signals);
  }

  async #prepare(sessionId, requestSignal) {
    const signal = this.#prepareSignal(requestSignal);
    const changes = {
      sessionId,
      previousSessionId: null,
      bindingChanged: false,
      settingsChanged: false,
      settingsBefore: null,
      settingsAfter: null,
      restored: false,
    };

    try {
      const binding = await this.control.getWeixinBinding(this.botId, this.conversationKey, signal);
      const previous = typeof binding?.sessionId === 'string' ? binding.sessionId : null;
      changes.previousSessionId = previous;
      if (previous !== sessionId) {
        changes.bindingChanged = true;
        await this.control.setWeixinBinding(this.botId, this.conversationKey, sessionId, signal);
      }

      await this.control.setTargetSessionSync(this.botId, this.targetId, true, signal);

      const currentSettings = normalizeSettings(await this.control.getDeliverySyncSettings(signal));
      if (!currentSettings.mirrorUserInput && !currentSettings.deliverModelAnswers) {
        changes.settingsChanged = true;
        changes.settingsBefore = currentSettings;
        changes.settingsAfter = { ...currentSettings, deliverModelAnswers: true };
        const updated = normalizeSettings(
          await this.control.setDeliverySyncSettings({ deliverModelAnswers: true }, signal),
        );
        changes.settingsAfter = updated;
      }
      this.lastError = null;
      return changes;
    } catch (error) {
      if (!await this.#restore(changes)) this.#scheduleRestore(changes);
      throw error;
    }
  }

  async #restoreOnce(changes) {
    let pending = false;
    const callTimeout = () => AbortSignal.timeout(this.config.setupTimeoutMs);

    if (changes.bindingChanged && !changes.bindingHandled) {
      if (!changes.previousSessionId) {
        changes.bindingHandled = true;
        if (!changes.bindingWarned) {
          changes.bindingWarned = true;
          this.#warn(
            '[dsh-im-remote-approval] the chat had no previous binding, so it stays bound to the last approval session.',
          );
        }
      } else {
        try {
          const current = await this.control.getWeixinBinding(this.botId, this.conversationKey, callTimeout());
          if (current?.sessionId === changes.sessionId) {
            await this.control.setWeixinBinding(
              this.botId,
              this.conversationKey,
              changes.previousSessionId,
              callTimeout(),
            );
          }
          changes.bindingHandled = true;
        } catch (error) {
          pending = true;
          this.#warn(
            '[dsh-im-remote-approval] could not restore the previous chat binding:',
            error?.code ?? error?.message ?? error,
          );
        }
      }
    }

    if (changes.settingsChanged && !changes.settingsHandled) {
      try {
        const current = normalizeSettings(
          await this.control.getDeliverySyncSettings(callTimeout()),
        );
        if (changes.settingsBefore && changes.settingsAfter
          && current.deliverModelAnswers === changes.settingsAfter.deliverModelAnswers) {
          await this.control.setDeliverySyncSettings(
            { deliverModelAnswers: changes.settingsBefore.deliverModelAnswers },
            callTimeout(),
          );
        }
        changes.settingsHandled = true;
      } catch (error) {
        pending = true;
        this.#warn(
          '[dsh-im-remote-approval] could not restore the dsh-im delivery-sync switch:',
          error?.code ?? error?.message ?? error,
        );
      }
    }
    changes.restored = !pending;
    return changes.restored;
  }

  #workspaceTitle(sessionId) {
    try {
      return this.workspaceRegistry?.resolveBySession?.(sessionId)?.title ?? '';
    } catch {
      return '';
    }
  }

  async #refreshLabel(entry) {
    if (!this.sessionQuery || typeof this.sessionQuery.readTitle !== 'function') return;
    try {
      const snapshot = await this.sessionQuery.readTitle(
        entry.sessionId,
        AbortSignal.timeout(LABEL_TIMEOUT_MS),
      );
      if (typeof snapshot?.title === 'string' && snapshot.title.trim()) {
        entry.label = formatSessionLabel({
          title: snapshot.title,
          workspaceTitle: entry.workspaceTitle,
          sessionId: entry.sessionId,
        });
      }
    } catch {
      // The short ID/workspace fallback is already usable.
    }
  }

  #makeEntry(request, next) {
    const agent = request?.agent;
    const session = agent?.session;
    const sessionId = session?.id ?? agent?.id ?? '';
    const toolName = typeof request?.toolName === 'string' ? request.toolName : '';
    const workspaceTitle = this.#workspaceTitle(sessionId);
    const nativeToolCall = findNativeToolCall(session, request?.callId, toolName);
    const operationPreview = nativeToolCall
      ? extractOperationPreview(toolName, nativeToolCall.arguments, this.config.maxOperationChars)
      : '';

    let resolveEntry;
    let rejectEntry;
    const promise = new Promise((resolve, reject) => {
      resolveEntry = resolve;
      rejectEntry = reject;
    });
    const entry = {
      serial: ++this.nextSerial,
      request,
      next,
      session,
      sessionId,
      toolName,
      signal: request?.signal,
      nativeToolCall,
      operationPreview,
      permission: permissionLabel(toolName),
      why: pickApprovalWhy(request),
      workspaceTitle,
      label: formatSessionLabel({ workspaceTitle, sessionId }),
      labelReady: null,
      reasonSummary: '',
      syntheticArguments: '',
      promise,
      resolve: resolveEntry,
      reject: rejectEntry,
      settled: false,
      state: 'waiting',
      promptStarted: false,
      finishing: false,
      phoneActive: false,
      changes: null,
      onAbort: null,
    };
    entry.labelReady = this.#refreshLabel(entry);
    entry.onAbort = () => {
      if (entry.state !== 'waiting') return;
      const index = this.queue.indexOf(entry);
      if (index === -1) return;
      this.queue.splice(index, 1);
      this.#cleanupEntry(entry);
      this.#resolveEntry(entry, 'cancelled');
      this.#notifyQueueChanged();
    };
    if (entry.signal?.addEventListener) {
      entry.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    return entry;
  }

  #resolveEntry(entry, outcome) {
    if (entry.settled) return;
    entry.settled = true;
    entry.resolve(outcome);
  }

  #rejectEntry(entry, error) {
    if (entry.settled) return;
    entry.settled = true;
    entry.reject(error);
  }

  #cleanupEntry(entry) {
    if (entry.onAbort && entry.signal?.removeEventListener) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.onAbort = null;
    entry.state = 'done';
    entry.promptStarted = false;
    entry.finishing = true;
    if (this.activeEntry === entry) this.activeEntry = null;
  }

  /**
   * Session titles and workspace names are loaded asynchronously, while queue
   * changes arrive synchronously in bursts. Coalesce those changes behind one
   * sender and wait for the labels once, so a queue update never falls back to
   * a bare session ID merely because a title fetch was still in flight.
   */
  #notifyQueueChanged() {
    if (this.disposed || !this.ready) return;
    this.queueNoticeVersion += 1;
    if (this.queueNoticeTask) return;
    this.queueNoticeTask = this.#flushQueueNotices()
      .catch((error) => {
        this.#warn('[dsh-im-remote-approval] queue update failed:', error?.code ?? error?.message ?? error);
      })
      .finally(() => {
        this.queueNoticeTask = null;
      });
  }

  async #flushQueueNotices() {
    while (!this.disposed) {
      const version = this.queueNoticeVersion;
      const active = this.activeEntry;
      if (!active || !active.promptStarted || !active.phoneActive || active.finishing) return;
      const waiting = this.queue.filter((entry) => entry.state === 'waiting' && !entry.signal?.aborted);
      await Promise.allSettled([active.labelReady, ...waiting.map((entry) => entry.labelReady)]);
      if (this.disposed) return;
      if (version !== this.queueNoticeVersion) continue;
      if (this.activeEntry !== active || !active.promptStarted || !active.phoneActive || active.finishing) return;
      const currentWaiting = this.queue.filter((entry) => entry.state === 'waiting' && !entry.signal?.aborted);
      this.#sendMessage(buildQueueUpdate(active, currentWaiting));
      return;
    }
  }

  #composePresentation(entry) {
    const waiting = this.queue.filter((other) => other.state === 'waiting' && !other.signal?.aborted);
    entry.reasonSummary = buildReasonSummary({
      sessionLabel: entry.label,
      permission: entry.permission,
      why: entry.why,
      queueTotal: 1 + waiting.length,
      queuePosition: 1,
    });
    entry.syntheticArguments = buildSyntheticArguments(entry);
  }

  /**
   * Feed dsh-im only for the synchronous part of its approval listener. The
   * real request/agent/reason are restored before any later answerer runs.
   * This keeps the desktop approval untouched while replacing dsh-im's raw
   * JSON argument dump with a bounded Chinese operation preview and summary.
   */
  #invokeDownstream(entry) {
    const request = entry.request;
    const originalAgent = request?.agent;
    const originalReason = request?.reason;
    let agentSwapped = false;

    if (entry.nativeToolCall && originalAgent?.session) {
      const realSession = originalAgent.session;
      const { callId, name } = entry.nativeToolCall;
      const syntheticArguments = entry.syntheticArguments;
      const sessionView = new Proxy(realSession, {
        get(target, property) {
          if (property === 'snapshotEvents' || property === 'ownEvents') {
            return (...args) => {
              const events = target[property](...args);
              if (!Array.isArray(events)) return events;
              return events.map((event) => {
                if (event?.type === 'tool/call' && event.data?.callId === callId && event.data?.name === name) {
                  return { ...event, data: { ...event.data, arguments: syntheticArguments } };
                }
                return event;
              });
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const agentView = new Proxy(originalAgent, {
        get(target, property) {
          if (property === 'session') return sessionView;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      try {
        request.agent = agentView;
        agentSwapped = true;
      } catch {
        agentSwapped = false;
      }
    }

    try {
      request.reason = entry.reasonSummary;
    } catch {
      // A future read-only request would simply retain the original reason.
    }

    try {
      return entry.next();
    } finally {
      if (agentSwapped) {
        try {
          request.agent = originalAgent;
        } catch {
          // The request was borrowed and is normally a plain mutable object.
        }
      }
      try {
        request.reason = originalReason;
      } catch {
        // Ignore a read-only request after the synchronous setup attempt.
      }
    }
  }

  #startProcessing() {
    if (this.processingPromise || this.disposed || this.queue.length === 0) return;
    this.processing = true;
    const run = this.#processQueueLoop()
      .catch((error) => {
        this.#warn('[dsh-im-remote-approval] approval queue stopped unexpectedly:', error?.code ?? error?.message ?? error);
      })
      .finally(() => {
        this.processing = false;
        this.processingPromise = null;
        if (!this.disposed && this.queue.length > 0) this.#startProcessing();
      });
    this.processingPromise = run;
  }

  async #processQueueLoop() {
    while (!this.disposed && this.queue.length > 0) {
      const entry = this.queue.shift();
      if (!entry || entry.state !== 'waiting') continue;
      if (entry.signal?.aborted) {
        this.#cleanupEntry(entry);
        this.#resolveEntry(entry, 'cancelled');
        continue;
      }
      entry.state = 'active';
      entry.finishing = false;
      this.activeEntry = entry;
      await this.#processEntry(entry);
      // dsh-im sends its native "已批准/已拒绝" notice on its own asynchronous
      // path just after an approval settles. Give that message a short handoff
      // window before presenting the next queued prompt, so the phone sees the
      // outcome first. This matters only when another request is waiting.
      if (!this.disposed
        && this.queue.some((queued) => queued.state === 'waiting' && !queued.signal?.aborted)) {
        await this.sleep(this.handoffGraceMs);
      }
    }
  }

  async #processEntry(entry) {
    let changes = null;
    let outcome;
    let failure;
    let phoneActive = false;

    try {
      await entry.labelReady;
      if (this.disposed || entry.signal?.aborted) {
        outcome = 'cancelled';
      } else {
        if (this.pendingRestores.size > 0) {
          for (const pending of [...this.pendingRestores]) {
            if (await this.#restore(pending)) this.pendingRestores.delete(pending);
          }
        }
        if (this.disposed || entry.signal?.aborted) {
          outcome = 'cancelled';
        } else {
          if (this.pendingRestores.size > 0) {
            this.#warn('[dsh-im-remote-approval] earlier chat state is still not restored; leaving this approval to the desktop.');
            this.#sendFallbackAlert(entry);
          } else {
            try {
              changes = await this.#prepare(entry.sessionId, entry.signal);
              entry.changes = changes;
              phoneActive = true;
              entry.phoneActive = true;
            } catch (error) {
              entry.phoneActive = false;
              this.lastError = error;
              this.#warn(
                '[dsh-im-remote-approval] could not enable phone approval; leaving the desktop prompt available:',
                error?.code ?? error?.message ?? error,
              );
              this.#sendFallbackAlert(entry);
            }
          }

          if (this.disposed || entry.signal?.aborted) {
            outcome = 'cancelled';
          } else {
            this.#composePresentation(entry);
            entry.promptStarted = true;
            let downstream;
            try {
              downstream = this.#invokeDownstream(entry);
            } catch (error) {
              failure = error;
            }
            if (downstream) {
              if (this.queue.some((entry) => entry.state === 'waiting')) this.#notifyQueueChanged();
              try {
                outcome = await Promise.race([downstream, this.disposeWait]);
              } catch (error) {
                failure = error;
              }
            }
          }
        }
      }
    } catch (error) {
      failure = error;
    }

    entry.promptStarted = false;
    entry.finishing = true;
    entry.phoneActive = false;

    if (!this.disposed) await this.sleep(0);

    if (changes) {
      if (!await this.#restore(changes)) this.#scheduleRestore(changes);
      entry.changes = null;
    }

    if (!failure && !this.disposed && outcome !== undefined && !phoneActive) {
      const notice = buildOutcomeNotice(entry, outcome);
      if (notice) this.#sendAlert(notice);
    }

    this.#cleanupEntry(entry);
    if (failure) this.#rejectEntry(entry, failure);
    else this.#resolveEntry(entry, outcome ?? 'unavailable');
  }

  /**
   * A prepended approval/request handler. Manual requests enter this FIFO
   * queue; only the active head is configured in dsh-im and passed downstream,
   * so the next phone prompt cannot overlap the one already being decided.
   * Auto-review allows and automatic Full-access calls never reach this event.
   */
  async handleApproval(request, next) {
    if (!this.ready || this.disposed || this.config.enabled === false) return next();
    const sessionId = request?.agent?.session?.id ?? request?.agent?.id;
    if (typeof sessionId !== 'string' || !sessionId) return next();
    if (request?.signal?.aborted) return next();

    const entry = this.#makeEntry(request, next);
    if (request.signal?.aborted) {
      this.#cleanupEntry(entry);
      this.#resolveEntry(entry, 'cancelled');
      return entry.promise;
    }
    this.queue.push(entry);
    if (this.activeEntry) this.#notifyQueueChanged();
    this.#startProcessing();
    return entry.promise;
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    this.disposeAbort.abort();
    this.resolveDisposeWait?.('cancelled');

    const waiting = [...this.queue];
    this.queue.length = 0;
    for (const entry of waiting) {
      if (entry.state !== 'waiting') continue;
      this.#cleanupEntry(entry);
      this.#resolveEntry(entry, 'cancelled');
    }

    try {
      await this.processingPromise;
    } catch {
      // Processing failures were already reported by the queue loop.
    }

    const changes = new Set(this.pendingRestores);
    for (let attempt = 0; attempt < 2 && changes.size > 0; attempt += 1) {
      for (const entry of [...changes]) {
        if (await this.#restore(entry)) changes.delete(entry);
      }
    }
    for (const entry of changes) {
      this.#warn(
        `[dsh-im-remote-approval] could not restore chat state before unloading (session ${entry.sessionId}).`,
      );
    }
    this.pendingRestores.clear();
  }

  status() {
    return {
      ready: this.ready,
      disposed: this.disposed,
      botId: this.botId,
      targetId: this.targetId,
      conversationKey: this.conversationKey,
      active: this.activeEntry !== null,
      activeSessionId: this.activeEntry?.sessionId ?? '',
      queueLength: this.queue.length,
      pendingRestores: this.pendingRestores.size,
      lastError: this.lastError,
    };
  }
}

import { randomUUID } from 'node:crypto';

const ROUTES = Object.freeze({
  weixin: Object.freeze({ path: '/api/dsh-im/weixin', endpoint: 'dsh-im/weixin' }),
  delivery: Object.freeze({ path: '/api/dsh-im/dsh-im-delivery', endpoint: 'dsh-im/dsh-im-delivery' }),
  deliverySync: Object.freeze({ path: '/api/dsh-im/dsh-im-delivery-sync', endpoint: 'dsh-im/dsh-im-delivery-sync' }),
});

function controlError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

/**
 * Host-side client for the management operations the installed dsh-im plugin
 * already exposes to its own UI. It uses DSH's in-process shared `/api` fetch
 * handler and an owner Peer, so no browser credentials or network hop are
 * involved. This is deliberately limited to the approvals integration:
 * session binding, target session-sync, and the delivery-sync switches.
 */
export class ImControl {
  constructor({ connection, timeoutMs = 6000, fetchHandler, peer } = {}) {
    if (!connection || typeof connection.createSharedFetchHandler !== 'function') {
      throw new TypeError('DSH host connection service with a shared /api handler is required');
    }
    this.fetchHandler = fetchHandler ?? connection.createSharedFetchHandler('/api');
    if (!fetchHandler && !peer && typeof connection.createPeer !== 'function') {
      throw new TypeError('DSH host connection service cannot create an in-process Peer');
    }
    this.peer = peer ?? connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' });
    this.ownsPeer = !peer;
    this.timeoutMs = timeoutMs;
    this.disposed = false;
  }

  async call(route, method, payload, signal) {
    if (this.disposed) throw controlError('disposed', 'dsh-im control client is disposed');
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      const rpcId = randomUUID();
      const request = new Request(`http://localhost${route.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: route.endpoint,
          payload: { method, payload },
        }),
        signal: combined,
      });
      const response = await this.fetchHandler.fetch(request, this.peer);
      if (response.status === 404) {
        throw controlError('route-missing', `dsh-im route ${route.path} is not ready`);
      }
      if (!response.ok) {
        throw controlError('control-http-error', `dsh-im control request failed with HTTP ${response.status}`);
      }
      let message;
      try {
        message = await response.json();
      } catch {
        throw controlError('bad-response', 'dsh-im control response was not JSON');
      }
      const result = message?.result;
      if (result?.ok === true) return result.value;
      throw controlError(
        typeof result?.error?.code === 'string' ? result.error.code : 'bad-response',
        typeof result?.error?.message === 'string' ? result.error.message : 'dsh-im control request failed',
        result?.error?.details,
      );
    } catch (error) {
      if (!signal?.aborted && timeout.signal.aborted) {
        throw controlError('timeout', 'Timed out while configuring dsh-im phone approval');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  getWeixinBinding(botId, conversationKey, signal) {
    return this.call(ROUTES.weixin, 'bot.session-binding.get', { botId, conversationKey }, signal);
  }

  setWeixinBinding(botId, conversationKey, sessionId, signal) {
    return this.call(ROUTES.weixin, 'bot.session-binding.set', { botId, conversationKey, sessionId }, signal);
  }

  setTargetSessionSync(botId, targetId, enabled, signal) {
    return this.call(ROUTES.delivery, 'target.session-sync.set', { botId, targetId, enabled }, signal);
  }

  getDeliverySyncSettings(signal) {
    return this.call(ROUTES.deliverySync, 'settings.delivery-sync.get', {}, signal);
  }

  setDeliverySyncSettings(patch, signal) {
    return this.call(ROUTES.deliverySync, 'settings.delivery-sync.set', patch, signal);
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ownsPeer && typeof this.peer?.dispose === 'function') {
      try {
        await this.peer.dispose();
      } catch {
        // The owning Context may already have disposed the Peer.
      }
    }
  }
}

export { ROUTES };

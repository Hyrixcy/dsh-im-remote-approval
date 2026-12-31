import { normalizeConfig } from './lib/config.js';
import { ImControl } from './lib/control.js';
import { RemoteApprovalRuntime } from './lib/runtime.js';

export const name = 'dsh-im-remote-approval';
export const inject = ['dshIm', 'connection', 'sessionQuery', 'workspaceRegistry'];

export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) return;

  const logger = typeof ctx.logger === 'function' ? ctx.logger(name) : (ctx.logger ?? console);
  const control = new ImControl({
    connection: ctx.connection,
    timeoutMs: config.setupTimeoutMs,
  });
  const runtime = new RemoteApprovalRuntime({
    dshIm: ctx.dshIm,
    control,
    config,
    logger,
    sessionQuery: ctx.sessionQuery,
    workspaceRegistry: ctx.workspaceRegistry,
  });

  let stopped = false;
  let offApproval;
  let cleaningUp = null;
  const cleanup = () => {
    if (cleaningUp) return cleaningUp;
    cleaningUp = (async () => {
      stopped = true;
      try {
        offApproval?.();
      } catch {
        // The listener may already have been removed by its owning Context.
      }
      offApproval = undefined;
      try {
        await runtime.dispose();
      } catch {
        // The approval runtime may already be tearing down.
      }
      try {
        await control.dispose();
      } catch {
        // The Peer may already have been disposed with its owning Context.
      }
    })();
    return cleaningUp;
  };

  ctx.effect(() => () => cleanup(), 'dsh-im-remote-approval: approval bridge');

  try {
    await runtime.initialize();
  } catch (error) {
    await cleanup();
    throw error;
  }
  if (stopped) return cleanup;

  // Register only after initialization, when dsh-im's channel handlers and
  // management routes are live. Prepending puts this setup wrapper ahead of
  // dsh-im's own approval listener and the ordinary Web/Remote answerer, so
  // dsh-im sees the temporary binding before deciding where to push.
  offApproval = ctx.on(
    'approval/request',
    (request, next) => runtime.handleApproval(request, next),
    { global: true, prepend: true },
  );

  return cleanup;
}

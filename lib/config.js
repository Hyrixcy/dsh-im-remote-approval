export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  botId: '',
  targetId: 'remote-approval',
  targetName: '手机远程授权',
  targetKind: 'user',
  targetRoute: null,
  channel: 'weixin',
  conversationKey: '',
  setupTimeoutMs: 6000,
  maxOperationChars: 70,
  fallbackAlert: true,
});

const TARGET_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/u;
const TARGET_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;

function integerInRange(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function plainRoute(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0) return null;
  const clone = {};
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
      clone[key] = entry;
    }
  }
  return Object.keys(clone).length > 0 ? clone : null;
}

/**
 * Normalize the user-editable row config. Missing or invalid values fall back
 * to safe defaults; the setup timeout is clamped so a stuck companion RPC
 * cannot hold the native approval prompt for an unbounded time.
 */
export function normalizeConfig(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const targetId = text(raw.targetId, DEFAULT_CONFIG.targetId) || DEFAULT_CONFIG.targetId;
  if (!TARGET_ID_PATTERN.test(targetId)) {
    throw new TypeError(`targetId must match ${TARGET_ID_PATTERN}`);
  }
  const targetKind = text(raw.targetKind, DEFAULT_CONFIG.targetKind) || DEFAULT_CONFIG.targetKind;
  if (!TARGET_KIND_PATTERN.test(targetKind)) {
    throw new TypeError('targetKind must be a lowercase dsh-im target kind such as "user" or "chat"');
  }
  const channel = text(raw.channel, DEFAULT_CONFIG.channel).toLowerCase() || DEFAULT_CONFIG.channel;
  if (!CHANNEL_PATTERN.test(channel)) {
    throw new TypeError('channel must be a lowercase dsh-im channel key such as "weixin"');
  }
  const targetName = Array.from(text(raw.targetName, DEFAULT_CONFIG.targetName) || DEFAULT_CONFIG.targetName)
    .slice(0, 80)
    .join('');
  return {
    enabled: raw.enabled !== false,
    botId: text(raw.botId),
    targetId,
    targetName,
    targetKind,
    targetRoute: plainRoute(raw.targetRoute),
    channel,
    conversationKey: text(raw.conversationKey),
    setupTimeoutMs: integerInRange(raw.setupTimeoutMs, DEFAULT_CONFIG.setupTimeoutMs, 1000, 30_000),
    maxOperationChars: integerInRange(raw.maxOperationChars, DEFAULT_CONFIG.maxOperationChars, 20, 200),
    fallbackAlert: raw.fallbackAlert !== false,
  };
}

/**
 * The installed dsh-im Weixin channel names a private conversation
 * `p2p:<provider user id>`. Its saved target route carries that same user id.
 */
export function deriveWeixinConversationKey(target) {
  if (!target || typeof target !== 'object') return '';
  if (target.kind !== 'user') return '';
  const userId = target.route?.toUserId;
  if (typeof userId !== 'string' || !userId.trim()) return '';
  return `p2p:${userId.trim()}`;
}

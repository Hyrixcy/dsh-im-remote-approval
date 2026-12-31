const PERMISSION_LABELS = Object.freeze({
  pwsh: '运行 PowerShell 命令',
  bash: '运行终端命令',
  apply_patch: '修改文件',
  write: '写入文件',
  edit: '编辑文件',
  read: '读取文件',
  glob: '查找文件',
  grep: '搜索文件内容',
  web_search: '搜索网页',
  web_fetch: '访问网页',
  plugin_manager: '管理插件',
  plugin_market: '查看插件市场',
  present: '交付文件',
  read_image: '查看图片',
  ask_user_question: '向你提问',
  todo_write: '更新任务列表',
  subagent: '委派子任务',
  subagent_fork: '委派子任务',
  send_message: '给代理发消息',
  list_agents: '查看代理',
  list_subagent_models: '查看子代理模型',
  schedule_create: '创建定时任务',
  schedule_edit: '修改定时任务',
  schedule_list: '查看定时任务',
  schedule_view: '查看定时任务',
  job_list: '查看后台任务',
  job_output: '读取后台任务',
  job_kill: '停止后台任务',
  cua_run_code: '操作电脑',
  skill: '加载技能',
  load_workspace_dependencies: '加载工作区依赖',
  dsh_im_return_file: '通过聊天返回文件',
  create_goal: '创建目标',
  update_goal: '更新目标',
  get_goal: '查看目标',
  write_file: '写入文件',
  read_file: '读取文件',
});

function printable(value) {
  return String(value ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '');
}

export function cleanInline(value, maxLength = 120) {
  const normalized = printable(value).replace(/\s+/gu, ' ').trim();
  if (!normalized) return '';
  const characters = Array.from(normalized);
  if (characters.length <= maxLength) return normalized;
  return `${characters.slice(0, Math.max(1, maxLength - 1)).join('').trimEnd()}…`;
}

export function shortSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return '未知会话';
  const stripped = sessionId.replace(/^session-/u, '');
  return Array.from(stripped).slice(0, 8).join('') || sessionId;
}

/**
 * A human-readable source label with a short stable ID, so two sessions with
 * the same title can still be told apart on the phone.
 */
export function formatSessionLabel({ title = '', workspaceTitle = '', sessionId = '' } = {}) {
  const short = shortSessionId(sessionId);
  const cleanTitle = cleanInline(title, 40);
  const cleanWorkspace = cleanInline(workspaceTitle, 24);
  if (cleanTitle) return `会话「${cleanTitle}」（${short}）`;
  if (cleanWorkspace) return `会话 ${short}（${cleanWorkspace}）`;
  return `会话 ${short}`;
}

export function permissionLabel(toolName) {
  if (typeof toolName !== 'string' || !toolName.trim()) return '执行未命名操作';
  return PERMISSION_LABELS[toolName] ?? `使用工具 ${toolName}`;
}

/**
 * Prefer the localizer's Chinese prompt text. Many tools and Auto review send
 * an English audited reason with a Chinese displayReason; the phone should see
 * the localized one. Fall back to the audited reason if no display text exists.
 */
export function pickApprovalWhy(request) {
  const localized = request?.displayReason;
  if (localized && typeof localized === 'object') {
    for (const key of ['zh', 'zh-CN', 'zh-Hans', 'en']) {
      const candidate = localized[key];
      if (typeof candidate === 'string' && candidate.trim()) return cleanInline(candidate, 180);
    }
    for (const candidate of Object.values(localized)) {
      if (typeof candidate === 'string' && candidate.trim()) return cleanInline(candidate, 180);
    }
  }
  return cleanInline(request?.reason ?? '', 180);
}

function parseArguments(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function patchFiles(input) {
  if (typeof input !== 'string') return '';
  const files = [];
  for (const match of input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)) {
    if (typeof match[1] === 'string' && match[1].trim()) files.push(match[1].trim());
  }
  if (files.length === 0) return '';
  if (files.length <= 2) return files.join('、');
  return `${files.slice(0, 2).join('、')} 等 ${files.length} 个文件`;
}

/**
 * Build a one-line, bounded preview that tells the user what the approval is
 * about without dumping raw JSON, patches, or full command bodies.
 */
export function extractOperationPreview(toolName, rawArguments, maxLength = 70) {
  const parsed = parseArguments(rawArguments);
  let candidate = '';
  if (parsed) {
    if (typeof parsed.command === 'string') candidate = parsed.command;
    else if (toolName === 'apply_patch') candidate = patchFiles(parsed.input ?? parsed.patch);
    else if (typeof parsed.file_path === 'string') candidate = parsed.file_path;
    else if (typeof parsed.path === 'string') candidate = parsed.path;
    else if (typeof parsed.url === 'string') candidate = parsed.url;
    else if (typeof parsed.query === 'string') candidate = parsed.query;
    else if (typeof parsed.description === 'string') candidate = parsed.description;
    else if (typeof parsed.title === 'string') candidate = parsed.title;
    else if (typeof parsed.action === 'string') {
      candidate = [parsed.action, parsed.target].filter((part) => typeof part === 'string' && part.trim()).join(' ');
    } else if (Array.isArray(parsed.files) && typeof parsed.files[0]?.path === 'string') {
      candidate = parsed.files[0].path;
    }
  } else {
    candidate = rawArguments;
  }
  return cleanInline(candidate, maxLength);
}

export function buildReasonSummary({ sessionLabel, permission, why, queueTotal = 1, queuePosition = 1 }) {
  const whyText = cleanInline(why, 180).replace(/[。；;]+$/u, '');
  const whySentence = whyText ? `${whyText}。` : '未提供说明。';
  return `来自${sessionLabel}，申请${permission}；${whySentence}队列：当前第 ${queuePosition} 个，共 ${queueTotal} 个待审批。`;
}

export function buildOperationText(preview) {
  const text = cleanInline(preview, 120);
  return text ? `操作：${text}` : '操作：未提供更多细节';
}

export function buildSyntheticArguments(entry) {
  return buildOperationText(entry.operationPreview);
}

export function buildQueueUpdate(active, waiting) {
  const total = 1 + waiting.length;
  const lines = [
    `⏳ 排队更新：当前第 1 个，共 ${total} 个待审批。`,
    `当前：来自${active.label}，申请${active.permission}。`,
  ];
  const visible = waiting.slice(0, 4);
  for (let index = 0; index < visible.length; index += 1) {
    const entry = visible[index];
    lines.push(`第 ${index + 2} 个：来自${entry.label}，申请${entry.permission}。`);
  }
  if (waiting.length > visible.length) {
    lines.push(`后面还有 ${waiting.length - visible.length} 个等待。`);
  }
  lines.push(waiting.length > 0
    ? '请先处理当前审批，当前完成后会自动推送下一条。'
    : '当前没有其他排队请求。');
  return lines.join('\n');
}

export function buildFallbackAlert(entry) {
  return `⚠️ 手机远程授权暂时不可用。${entry.label} 申请${entry.permission}，请在电脑端处理。`;
}

export function buildOutcomeNotice(entry, outcome) {
  const subject = `${entry.label} 申请${entry.permission}`;
  switch (outcome) {
    case 'allowed-once':
      return `✅ 已批准：${subject}（仅本次有效）。`;
    case 'rejected':
      return `❌ 已拒绝：${subject}。`;
    case 'unavailable':
      return `⚠️ 未能获得批准：${subject}。`;
    default:
      return '';
  }
}

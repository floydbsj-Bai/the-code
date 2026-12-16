import { redact } from './policy.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function breakdown(value) {
  if (!value || typeof value !== 'object') return null;
  const fields = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'];
  const result = Object.fromEntries(fields.map(key => [key, count(value[key])]));
  return result.totalTokens === null || result.inputTokens === null || result.outputTokens === null ? null : result;
}

// Report only observed protocol values. Missing cache counts are unknown, not zero.
export function projectTokenUsage(value, turnId) {
  const total = breakdown(value?.total), last = breakdown(value?.last);
  if (!total || !last || typeof turnId !== 'string') return null;
  const window = count(value.modelContextWindow);
  return { total, last, modelContextWindow: window > 0 ? window : null, turnId, observedAt: new Date().toISOString() };
}

const descriptions = {
  auth: ['连接认证未通过', '核对当前连接的地址与密钥，断开后重新填写。不要改用另一环境的凭据。'],
  quota: ['服务额度不足或达到限制', '到所选服务商核对额度和限制；本客户端不会自动充值或重发任务。'],
  rate: ['请求受到限流', '按服务商提示等待，再核对会话结果；不要连续重复发送。'],
  request: ['接口或模型未接受请求', '核对 API 根地址、模型 ID，以及 Responses 和自定义工具支持情况。'],
  context: ['会话已达到上下文限制', '保留当前会话，整理必要背景后新建会话继续。'],
  stream: ['响应连接中断', '恢复当前会话，先核对已执行的工具和文件，再决定如何继续。'],
  network: ['暂时无法连接服务', '核对所选服务地址和网络状态；恢复会话后核对结果，避免重复操作。'],
  sandbox: ['工具执行受权限限制', '查看具体命令、工作目录和审批结果，再决定是否允许本次操作。'],
  engine: ['任务未能完成', '查看详细信息并恢复会话核对实际结果；本客户端不会自动重发任务。'],
  'workspace-busy': ['目录正在使用', '草稿和附件已保留。'],
  directory: ['目录不可用', '所选目录在磁盘上已不存在，已保持当前工作区不受影响。'],
  'running-guard': ['任务运行中', '请等待当前任务完成后再跨目录移动。'],
  local: ['操作未完成', '按详细信息调整后继续；当前输入和已保存内容会保留。'],
};

export function describeIssue(error, { source = 'local', secrets = [], threadId = null, turnId = null, willRetry = false } = {}) {
  const message = redact(String(error?.message || error || '操作未完成。'), secrets).slice(0, 4000);
  const info = error?.codexErrorInfo;
  const variant = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : '';
  const status = typeof info === 'object' ? info?.[variant]?.httpStatusCode : null;
  const matchedStatus = message.match(/(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected\s+)?status(?:\s+code)?)\s*[:=]?\s*(4\d\d|5\d\d)\b/i);
  const httpStatusCode = Number.isInteger(status) && status >= 400 && status <= 599 ? status : matchedStatus ? Number(matchedStatus[1]) : null;
  let category = source === 'engine' ? 'engine' : 'local';
  if (error?.code === 'WORKSPACE_BUSY') category = 'workspace-busy';
  else if (error?.code === 'PROJECT_PATH_INVALID') category = 'directory';
  else if (error?.code === 'THREAD_RUNNING') category = 'running-guard';
  else if (error?.code === 'CONVERSATION_RESUME') category = 'conversation-resume';
  else if (/insufficient_quota|insufficient.{0,24}(?:credit|balance)|余额不足/i.test(message) || ['usageLimitExceeded', 'sessionBudgetExceeded'].includes(variant)) category = 'quota';
  else if (variant === 'contextWindowExceeded') category = 'context';
  else if (variant === 'unauthorized' || [401, 403].includes(httpStatusCode)) category = 'auth';
  else if (variant === 'rateLimitExceeded' || httpStatusCode === 429) category = 'rate';
  else if (variant === 'badRequest' || [400, 404, 405, 415, 422].includes(httpStatusCode) || /\b(?:unsupported_model|model_not_found|unsupported_parameter|invalid_request_error)\b/i.test(message)) category = 'request';
  else if (variant === 'sandboxError') category = 'sandbox';
  else if (/responseStream|responseTooManyFailed/.test(variant)
    || (source === 'engine' && (!variant || variant === 'other') && /^stream disconnected before completion: idle timeout waiting for SSE\b/i.test(message))) category = 'stream';
  else if (['httpConnectionFailed', 'internalServerError', 'serverOverloaded'].includes(variant) || httpStatusCode >= 500) category = 'network';
  const [title, hint] = category === 'conversation-resume' ? ['无法恢复会话', '草稿已保留，可以重试。'] : descriptions[category];
  return { category, title, hint, message, detail: typeof error?.additionalDetails === 'string' ? redact(error.additionalDetails, secrets).slice(0, 4000) : null,
    source, httpStatusCode, threadId, turnId, willRetry: willRetry === true };
}

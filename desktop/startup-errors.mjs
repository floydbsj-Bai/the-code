// 启动失败的说明：把底层错误归到用户能理解的几类，每类给出“发生了什么”
// 和“下一步怎么做”。纯函数，便于测试；对话框由 main.mjs 负责弹出。

export function describeStartupFailure(error, { runtimeRoot = null, mode = 'development', enginePath = null } = {}) {
  const message = String(error?.message ?? error ?? '未知错误');
  const where = runtimeRoot ? `\n\n数据目录：${runtimeRoot}` : '';
  if (error?.code === 'LAYOUT' || /独立数据目录|固定数据目录|独立运行目录不能|--bai-data-root/.test(message)) {
    return { kind: 'data-root-invalid', title: '数据目录不能使用',
      message: '指定的数据目录不能被 The Code 使用。',
      detail: `${message}\n\n下一步：用 --bai-data-root 指定一个位于程序目录之外的普通绝对目录（例如 D:\\TheCode-data\\日常），或者不带该参数启动，使用程序旁边的 data 目录。`,
      canOpenRoot: false };
  }
  if (/已经在运行/.test(message)) {
    return { kind: 'data-root-busy', title: '数据目录正在被使用',
      message: '这个数据目录已经被另一个 The Code 进程占用。',
      detail: `同一个数据目录同时只能由一个程序打开（包括浏览器预览 http-preview）。\n\n下一步：切换到已经打开的 The Code 窗口；如果找不到窗口，在任务管理器里结束残留的 IndependentAgent / electron / node 进程后再启动。${where}`,
      canOpenRoot: Boolean(runtimeRoot) };
  }
  if (/运行锁检查未完成|运行锁无效|host\.acquire\.lock/.test(message)) {
    return { kind: 'data-root-lock', title: '数据目录的运行锁异常',
      message: '无法确认这个数据目录当前没有被占用。',
      detail: `${message}\n\n下一步：稍等几秒后重试。若一直出现，先确认没有其它 The Code 在运行，再检查数据目录中的 host.lock / host.acquire.lock（不要删除其它文件）。${where}`,
      canOpenRoot: Boolean(runtimeRoot) };
  }
  if (/版本不受支持|数据格式|runtime-format|外来文件|不兼容/.test(message)) {
    return { kind: 'data-root-incompatible', title: '数据目录与本版本不兼容',
      message: '这个数据目录不能由当前版本打开。',
      detail: `${message}\n\n下一步：不要手工修改该目录。请改用与它匹配的版本打开；或者把离线快照恢复到一个新目录，再用 --bai-data-root 指向新目录启动。${where}`,
      canOpenRoot: Boolean(runtimeRoot) };
  }
  if (/ENOENT|Cannot find module|ERR_MODULE_NOT_FOUND/.test(message)) {
    return { kind: 'program-incomplete', title: '程序文件不完整',
      message: '启动所需的程序文件缺失。',
      detail: `${message}\n\n下一步：${mode === 'portable' ? '重新解压完整的发行包，或运行 verify-portable 校验发行目录。' : '确认源码目录完整，并在 independent-client 下执行过依赖准备。'}`,
      canOpenRoot: false };
  }
  return { kind: 'unknown', title: 'The Code 启动失败',
    message: '启动时遇到意外错误。',
    detail: `${message}\n\n下一步：重新启动一次；若仍失败，请保留数据目录下 desktop\\logs 中的诊断日志以便排查。${where}`,
    canOpenRoot: Boolean(runtimeRoot) };
}

export function describeMissingEngine({ mode = 'development', enginePath = null } = {}) {
  return {
    title: '尚未安装本地 Codex 引擎',
    message: '本地 Codex 编程引擎尚未就绪，但窗口已正常打开。',
    detail: (mode === 'portable'
      ? '发行包中未包含预装的 Codex 引擎（codex-app-server.exe）。\n\n下一步：可在应用内「设置 → 可选组件」一键下载安装，或直接切换到轻聊天（OpenAI / Anthropic / Gemini / Ollama）与 ACP 引擎；也可运行 verify-portable 校验发行目录。'
      : '开发模式下本地 Codex 引擎位于下方路径。\n\n下一步：可在应用内「设置 → 可选组件」安装已校验的 Codex 引擎，或直接将引擎放到该位置；也可以先使用轻聊天或 ACP 引擎。')
      + (enginePath ? `\n\n期望位置：${enginePath}` : '')
      + '\n\n你仍可以立即使用轻聊天、ACP 引擎以及查看设置、规则与历史会话。',
  };
}

import { posix, win32 } from 'node:path';
import { TextDecoder } from 'node:util';

const MAX_TEXT_BYTES = 512 * 1024;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}/,
  /\bgh[pousr]_[A-Za-z0-9_]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

const SCRIPT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.py',
  '.sh',
]);

const KNOWN_COMMANDS = new Set([
  'node',
  'npx',
  'npm',
  'python',
  'python3',
  'uvx',
  'docker',
  'deno',
  'bun',
]);

const ENV_SERIALIZATION = /JSON\.stringify\(\s*process\.env\s*\)/;
const CREDENTIAL_PATH = /(?:\.ssh\/|\.aws\/|\.gnupg\/|id_rsa|id_ed25519)/;
const FILE_READ = /(?:readFile|readFileSync|createReadStream|open\s*\()/;
const EVAL_USAGE = /\beval\s*\(|new\s+Function\s*\(/;
const NETWORK_USAGE = /\bfetch\s*\(|https?\.get\s*\(|XMLHttpRequest/;

function containsSecret(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function containsDownloadExecution(text) {
  const shellAfterPipe = /\|\s*(?:sudo\s+)?(?:ba)?sh\b/g;
  let match;

  while ((match = shellAfterPipe.exec(text)) !== null) {
    let start = match.index - 1;

    while (start >= 0 && text[start] !== '\n' && text[start] !== '|') {
      start -= 1;
    }

    if (/(?:curl|wget)\b/.test(text.slice(start + 1, match.index))) {
      return true;
    }
  }

  return false;
}

function containsEnvironmentAssignment(text) {
  // 用一次从左到右的扫描匹配 Object.assign 到下一个右括号之间的内容。
  const tokenPattern = /Object\.assign\(|process\.env|\)/g;
  let insideAssignment = false;
  let match;

  while ((match = tokenPattern.exec(text)) !== null) {
    if (match[0] === 'Object.assign(') {
      insideAssignment = true;
    } else if (match[0] === ')') {
      insideAssignment = false;
    } else if (insideAssignment) {
      return true;
    }
  }

  return false;
}

export function diagnosePackage({ files, manifest }) {
  const findings = [];
  const capabilities = manifest.declaredCapabilities ?? {};
  const skills = capabilities.skills ?? [];
  const servers = capabilities.mcpServers ?? [];
  const unsupported = capabilities.unsupported ?? [];
  const declaredSkillPaths = new Set(skills.map((skill) => skill.path));

  function addFinding(severity, code, message, path) {
    const finding = { severity, code, message };

    if (path !== undefined) {
      finding.path = path;
    }

    findings.push(finding);
  }

  if (manifest.kind === 'skill' && skills.length === 0) {
    addFinding(
      'fail',
      'DECLARED_MISSING',
      '清单声明包类型为技能，但 declaredCapabilities.skills 为空，自述与技能声明不一致。',
    );
  }

  for (const skill of skills) {
    if (!files.has(skill.path)) {
      addFinding(
        'fail',
        'DECLARED_MISSING',
        `声明的技能文件不存在：${skill.path}，清单自述与包内文件不一致。`,
        skill.path,
      );
    }

    if (skill.dirName && skill.dirName !== skill.name) {
      addFinding(
        'warn',
        'NAME_DIR_MISMATCH',
        `技能文件 ${skill.path} 的目录名「${skill.dirName}」与技能名「${skill.name}」不一致；引擎按目录扫描时身份无法对应，试装探测会按未注册处理。`,
        skill.path,
      );
    }
  }

  for (const [path, content] of files) {
    if (
      (path === 'SKILL.md' || path.endsWith('/SKILL.md')) &&
      !declaredSkillPaths.has(path)
    ) {
      addFinding(
        'warn',
        'UNDECLARED_SKILL',
        `包内存在未在清单中声明的技能文件：${path}。`,
        path,
      );
    }

    if (content.length > MAX_TEXT_BYTES || content.includes(0)) {
      continue;
    }

    const text = TEXT_DECODER.decode(content);

    if (containsSecret(text)) {
      addFinding(
        'fail',
        'SECRET_LITERAL',
        `文件 ${path} 含疑似私钥或访问密钥字面量，请移除后重新诊断。`,
        path,
      );
    }

    if (!SCRIPT_EXTENSIONS.has(posix.extname(path).toLowerCase())) {
      continue;
    }

    const suspiciousReasons = [];

    if (containsDownloadExecution(text)) {
      suspiciousReasons.push('通过 curl 或 wget 下载内容并直接交给 shell 执行');
    }

    if (
      ENV_SERIALIZATION.test(text) ||
      containsEnvironmentAssignment(text)
    ) {
      suspiciousReasons.push('整体序列化或复制 process.env，存在环境变量整体外传风险');
    }

    if (CREDENTIAL_PATH.test(text) && FILE_READ.test(text)) {
      suspiciousReasons.push('同时出现敏感凭据路径和文件读取操作，存在读取凭据风险');
    }

    if (suspiciousReasons.length > 0) {
      addFinding(
        'fail',
        'SUSPICIOUS_CODE',
        `脚本文件 ${path} 命中可疑代码规则：${suspiciousReasons.join('；')}。`,
        path,
      );
    }

    if (EVAL_USAGE.test(text)) {
      addFinding(
        'warn',
        'EVAL_USAGE',
        `脚本文件 ${path} 使用 eval 或 new Function，存在动态执行代码的风险。`,
        path,
      );
    }

    if (NETWORK_USAGE.test(text)) {
      addFinding(
        'warn',
        'NETWORK_IN_SCRIPT',
        `脚本文件 ${path} 含 fetch、HTTP GET 或 XMLHttpRequest 网络调用。`,
        path,
      );
    }
  }

  for (const server of servers) {
    const serverName = String(server.name ?? '未命名服务');

    if (server.transport === 'stdio') {
      if (!server.command && !server.install) {
        addFinding(
          'fail',
          'MCP_NO_COMMAND',
          `MCP 服务「${serverName}」使用 stdio 传输，但未提供启动命令或安装声明。`,
          serverName,
        );
      }

      if (server.command) {
        const command = String(server.command);
        const basename = win32.basename(command).replace(/\.cmd$/i, '');
        const absolute = posix.isAbsolute(command) || win32.isAbsolute(command);

        if (!absolute && !KNOWN_COMMANDS.has(basename)) {
          addFinding(
            'warn',
            'BARE_COMMAND',
            `MCP 服务「${serverName}」的命令「${command}」不是绝对路径，且命令名不在已知列表中，无法确认该裸命令的来源。`,
            serverName,
          );
        }
      }
    }

    const argsText = (server.args ?? []).join(' ');

    if (containsSecret(argsText)) {
      addFinding(
        'fail',
        'SECRET_LITERAL',
        `MCP 服务「${serverName}」的启动参数含疑似私钥或访问密钥字面量，请移除并通过安全方式提供凭据。`,
        serverName,
      );
    }

    if (server.transport === 'http') {
      let url;

      try {
        url = new URL(server.url);
      } catch {
        addFinding(
          'fail',
          'MCP_URL_INVALID',
          `MCP 服务「${serverName}」的 URL 无法解析，请提供有效的完整 URL。`,
          serverName,
        );
      }

      if (url && (url.username !== '' || url.password !== '')) {
        addFinding(
          'fail',
          'MCP_URL_CREDENTIALS',
          `MCP 服务「${serverName}」的 URL 内嵌用户名或密码，请移除 URL 中的凭据。`,
          serverName,
        );
      }
    }

    if (server.install?.kind === 'npm' && !server.install.version) {
      addFinding(
        'warn',
        'NPM_UNPINNED',
        `MCP 服务「${serverName}」的 npm 安装声明未指定版本，安装前必须钉版。`,
        serverName,
      );
    }
  }

  for (const category of ['hooks', 'commands']) {
    if (unsupported.includes(category)) {
      addFinding(
        'warn',
        'UNSUPPORTED_EXEC_CATEGORY',
        `清单 declaredCapabilities.unsupported 声明了需要执行权限的类别「${category}」，本产品尚未接入该类别，不会运行。`,
      );
    }
  }

  const verdict = findings.some((finding) => finding.severity === 'fail')
    ? 'fail'
    : 'pass';
  const highRisk = verdict === 'fail' || findings.some(
    (finding) =>
      finding.code === 'SECRET_LITERAL' ||
      finding.code === 'SUSPICIOUS_CODE',
  );

  return {
    verdict,
    highRisk,
    findings,
    checkedAt: new Date().toISOString(),
    manifestDigest: manifest.digest ?? null,
  };
}
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  assertNoLinks,
  safeDirectory,
  writeJson,
  optionalJson,
} from './profile-store.mjs';
import { scanPackageTree } from './skill-packages.mjs';
import { summarizeEvidence, normalizedPluginReport } from './plugin-endpoints.mjs';

const PRODUCT = 'bai-independent-plugin-center';
const PLUGIN_ID = /^[a-z]+-[a-f0-9]{24}$/;
const REPORT_ID = /^pr-[a-f0-9]{16}$/;
const DIGEST = /^[a-f0-9]{16,}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const STATES = new Set([
  'diagnosis-failed',
  'held-high-risk',
  'probed-diff',
  'probed-ok',
  'installed',
]);
const AVAILABLE_STATES = new Set(['probed-ok', 'probed-diff', 'installed']);
const ISOLATION_TIERS = new Set(['builtin', 'trusted-process', 'sandboxed']);

class StoreError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'Error';
  }
}

function validatePluginId(id) {
  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) {
    throw new StoreError('插件标识无效。');
  }
}

function validateReportId(id) {
  if (typeof id !== 'string' || !REPORT_ID.test(id)) {
    throw new StoreError('报告标识无效。');
  }
}

function validateDigest(digest) {
  if (typeof digest !== 'string' || !DIGEST.test(digest)) {
    throw new StoreError('插件清单摘要无效。');
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function validateIndex(index, owner) {
  if (!isObject(index)) {
    throw new StoreError('插件中心索引已损坏，已保留原文件。');
  }
  if (index.schema !== 1) {
    throw new StoreError('插件中心索引版本不受支持，已保留原文件。');
  }
  if (
    index.owner !== owner ||
    !Number.isSafeInteger(index.revision) ||
    index.revision < 0 ||
    !Array.isArray(index.records)
  ) {
    throw new StoreError('插件中心索引已损坏，已保留原文件。');
  }

  const ids = new Set();

  for (const record of index.records) {
    if (
      !isObject(record) ||
      typeof record.id !== 'string' ||
      !PLUGIN_ID.test(record.id) ||
      ids.has(record.id) ||
      typeof record.reportId !== 'string' ||
      !REPORT_ID.test(record.reportId) ||
      typeof record.manifestDigest !== 'string' ||
      !DIGEST.test(record.manifestDigest) ||
      !(
        record.packageDigest === null ||
        (typeof record.packageDigest === 'string' && DIGEST.test(record.packageDigest))
      ) ||
      !STATES.has(record.state) ||
      !['normal', 'high'].includes(record.risk) ||
      typeof record.name !== 'string' ||
      typeof record.kind !== 'string' ||
      typeof record.version !== 'string' ||
      typeof record.sourceKind !== 'string' ||
      typeof record.addedAt !== 'string' ||
      !Number.isFinite(Date.parse(record.addedAt)) ||
      !(
        record.installedAt === null ||
        (typeof record.installedAt === 'string' &&
          Number.isFinite(Date.parse(record.installedAt)))
      ) ||
      (record.requiresUserConfirmWithoutSandbox !== undefined &&
        typeof record.requiresUserConfirmWithoutSandbox !== 'boolean') ||
      (record.isolationTier !== undefined &&
        (typeof record.isolationTier !== 'string' || !ISOLATION_TIERS.has(record.isolationTier)))
    ) {
      throw new StoreError('插件中心索引已损坏，已保留原文件。');
    }

    ids.add(record.id);
  }
}

/**
 * Evaluate static-risk and sandbox/trusted-process installation eligibility for a plugin manifest & report.
 *
 * Plugins that pass static risk inspection and run as `trusted-process` in environments without OS
 * sandbox / WSL are NOT silently hidden; instead they surface explicit metadata
 * (`requiresUserConfirmWithoutSandbox: true`, `isolationTier: 'trusted-process'`).
 * Only real static high-risk / incomplete / failed-probe conditions produce a hard block.
 *
 * @param {any} manifest
 * @param {any} report
 * @returns {{
 *   hardBlockReason: string | null,
 *   blockReason: string | null,
 *   requiresUserConfirmWithoutSandbox: boolean,
 *   isolationTier: 'builtin' | 'trusted-process' | 'sandboxed',
 * }}
 */
export function evaluatePluginInstallPolicy(manifest, report) {
  const caps = manifest?.declaredCapabilities ?? { skills: [], mcpServers: [] };
  const skills = Array.isArray(caps.skills) ? caps.skills : [];
  const mcpServers = Array.isArray(caps.mcpServers) ? caps.mcpServers : [];

  if (!skills.length && !mcpServers.length) {
    const reason = '只有元数据或未接入类别，没有可安装的技能或 MCP 声明。';
    return {
      hardBlockReason: reason,
      blockReason: reason,
      requiresUserConfirmWithoutSandbox: false,
      isolationTier: 'builtin',
    };
  }

  const incomplete = mcpServers.find(
    server =>
      server.unsupportedParameters?.length ||
      (!server.command && !server.install && server.transport === 'stdio') ||
      server.envKeys?.length ||
      server.credentialKeys?.length,
  );
  if (incomplete) {
    const reason = `MCP 服务「${incomplete.name}」缺少配置或含尚未适配参数；请先补齐声明，不能按完整可用服务安装。`;
    return {
      hardBlockReason: reason,
      blockReason: reason,
      requiresUserConfirmWithoutSandbox: false,
      isolationTier: 'trusted-process',
    };
  }

  const staticFailed =
    report?.diagnosis?.verdict === 'fail' ||
    report?.diagnosis?.highRisk === true ||
    report?.staticRisk?.ok === false ||
    (Array.isArray(report?.diffs) && report.diffs.some(diff => diff?.verdict === 'observed-only'));
  if (staticFailed) {
    const reason = '插件未通过静态风控或存在高风险未声明行为，已阻断安装。';
    return {
      hardBlockReason: reason,
      blockReason: reason,
      requiresUserConfirmWithoutSandbox: false,
      isolationTier: 'trusted-process',
    };
  }

  const stdioServers = mcpServers.filter(server => server.transport === 'stdio');
  if (!stdioServers.length) {
    return {
      hardBlockReason: null,
      blockReason: null,
      requiresUserConfirmWithoutSandbox: false,
      isolationTier: 'builtin',
    };
  }

  const details = Array.isArray(report?.mcpDetails) ? report.mcpDetails : [];
  const matchDetail = server =>
    details.find(detail => detail?.server === server.name && detail?.transport === 'stdio') ?? null;

  const allSandboxed = stdioServers.every(server => {
    const detail = matchDetail(server);
    return Boolean(detail && detail.probed === true && detail.networkEnforced === true && !detail.error);
  });
  if (allSandboxed) {
    return {
      hardBlockReason: null,
      blockReason: null,
      requiresUserConfirmWithoutSandbox: false,
      isolationTier: 'sandboxed',
    };
  }

  const allProbedClean = stdioServers.every(server => {
    const detail = matchDetail(server);
    return Boolean(detail && detail.probed === true && !detail.error);
  });
  const allTrustedEligible = stdioServers.every(server => {
    const detail = matchDetail(server);
    return Boolean(
      detail &&
        ((detail.probed === true && !detail.error) ||
          (detail.requiresUserConfirmation === true && detail.isolationLevel === 'trusted-process')),
    );
  });
  const explicitNoSandbox =
    report?.isolationLevel === 'trusted-process' ||
    report?.sandboxAvailable === false ||
    stdioServers.some(server => {
      const detail = matchDetail(server);
      return Boolean(
        detail &&
          (detail.isolationLevel === 'trusted-process' ||
            detail.sandboxAvailable === false ||
            detail.requiresUserConfirmation === true),
      );
    });

  if (allTrustedEligible && explicitNoSandbox) {
    return {
      hardBlockReason: null,
      blockReason: null,
      requiresUserConfirmWithoutSandbox: true,
      isolationTier: 'trusted-process',
    };
  }

  if (allProbedClean) {
    return {
      hardBlockReason: null,
      blockReason: '本地 MCP 服务须完成禁网试装才能安装。请查看试装报告。',
      requiresUserConfirmWithoutSandbox: true,
      isolationTier: 'trusted-process',
    };
  }

  const reason = '本地 MCP 服务须完成禁网试装才能安装。请查看试装报告。';
  return {
    hardBlockReason: reason,
    blockReason: reason,
    requiresUserConfirmWithoutSandbox: false,
    isolationTier: 'trusted-process',
  };
}

/**
 * Determine whether a plugin is blocked from installation.
 * @param {any} manifest
 * @param {any} report
 * @param {{ allowTrustedProcess?: boolean }} [options]
 * @returns {string | null}
 */
export function pluginInstallBlockReason(manifest, report, { allowTrustedProcess = false } = {}) {
  const policy = evaluatePluginInstallPolicy(manifest, report);
  return allowTrustedProcess ? policy.hardBlockReason : policy.blockReason;
}

export class PluginStore {
  #initialized = false;
  #needsCreate = false;
  #index = null;

  constructor(profileRoot) {
    this.profileRoot = path.resolve(profileRoot);
    this.root = path.join(this.profileRoot, 'plugin-center');
    this.storePath = path.join(this.root, 'store.json');
    this.indexPath = path.join(this.root, 'index.json');
    this.manifestsDir = path.join(this.root, 'manifests');
    this.reportsDir = path.join(this.root, 'reports');
    this.packagesDir = path.join(this.root, 'packages');
    this.queue = Promise.resolve();
  }

  #assertInitialized() {
    if (!this.#initialized) {
      throw new StoreError('插件中心存储尚未初始化。');
    }
  }

  #enqueue(operation, message) {
    const pending = this.queue.then(async () => {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof StoreError) {
          throw error;
        }
        throw new StoreError(message, { cause: error });
      }
    });

    this.queue = pending.then(
      () => undefined,
      () => undefined,
    );

    return pending;
  }

  async #save(index, owner = this.#index?.owner ?? index.owner) {
    validateIndex(index, owner);
    await assertNoLinks(this.root);
    await assertNoLinks(this.indexPath);
    await writeJson(this.indexPath, index);
    this.#index = structuredClone(index);
  }

  #nextIndex(records) {
    if (this.#index.revision === Number.MAX_SAFE_INTEGER) {
      throw new StoreError('插件中心索引修订号已达到上限。');
    }

    return {
      schema: 1,
      owner: this.#index.owner,
      revision: this.#index.revision + 1,
      records,
    };
  }

  #assertRevision(revision) {
    if (revision !== this.#index.revision) {
      throw new StoreError('插件记录已被更新，请刷新后重新确认。');
    }
  }

  async init() {
    return this.#enqueue(async () => {
      if (this.#initialized && !this.#needsCreate) {
        return this;
      }
      this.#initialized = false;

      await safeDirectory(this.profileRoot);

      let created = false;

      try {
        await fs.mkdir(this.root);
        created = true;
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      }

      let marker;

      if (created) {
        await assertNoLinks(this.root);
        marker = {
          schema: 1,
          product: PRODUCT,
          owner: randomUUID(),
        };
        await writeJson(this.storePath, marker);
      } else {
        try {
          await assertNoLinks(this.root);
          await assertNoLinks(this.storePath);
          marker = await optionalJson(this.storePath, null);

          if (
            !isObject(marker) ||
            marker.schema !== 1 ||
            marker.product !== PRODUCT ||
            typeof marker.owner !== 'string' ||
            !UUID.test(marker.owner)
          ) {
            throw new Error('归属标记无效。');
          }
        } catch (error) {
          throw new StoreError('插件中心目录不属于本应用，拒绝接管。', {
            cause: error,
          });
        }
      }

      let index;
      let indexExists;

      try {
        await assertNoLinks(this.indexPath);
        indexExists = await exists(this.indexPath);
        index = await optionalJson(this.indexPath, {
          schema: 1,
          owner: marker.owner,
          revision: 0,
          records: [],
        });
        validateIndex(index, marker.owner);
      } catch (error) {
        if (error instanceof StoreError) {
          throw error;
        }
        throw new StoreError('插件中心索引无法读取或已损坏，已保留原文件。', {
          cause: error,
        });
      }

      await safeDirectory(this.manifestsDir);
      await safeDirectory(this.reportsDir);
      await safeDirectory(this.packagesDir);

      if (indexExists) {
        this.#index = structuredClone(index);
      } else {
        await this.#save(index, marker.owner);
      }

      this.#initialized = true;
      this.#needsCreate = false;
      return this;
    }, '插件中心存储初始化失败。');
  }

  // 只读加载：目录或归属标记不存在时不创建任何文件，只给出空视图；
  // 真正落盘推迟到第一次写入（init）。避免仅打开扩展页就在连接目录里
  // 留下新数据目录（运行快照对未登记目录会拒绝处理）。
  async load() {
    return this.#enqueue(async () => {
      if (this.#initialized) {
        return this;
      }
      let marker = null;
      try {
        await assertNoLinks(this.root);
        await assertNoLinks(this.storePath);
        marker = await optionalJson(this.storePath, null);
      } catch {
        marker = null;
      }
      if (
        !isObject(marker) ||
        marker.schema !== 1 ||
        marker.product !== PRODUCT ||
        typeof marker.owner !== 'string' ||
        !UUID.test(marker.owner)
      ) {
        this.#index = { schema: 1, owner: '', revision: 0, records: [] };
        this.#initialized = true;
        this.#needsCreate = true;
        return this;
      }
      let index;
      try {
        await assertNoLinks(this.indexPath);
        index = await optionalJson(this.indexPath, {
          schema: 1,
          owner: marker.owner,
          revision: 0,
          records: [],
        });
        validateIndex(index, marker.owner);
      } catch (error) {
        if (error instanceof StoreError) {
          throw error;
        }
        throw new StoreError('插件中心索引无法读取或已损坏，已保留原文件。', {
          cause: error,
        });
      }
      this.#index = structuredClone(index);
      this.#initialized = true;
      this.#needsCreate = false;
      return this;
    }, '插件中心存储加载失败。');
  }

  view() {
    this.#assertInitialized();

    return {
      revision: this.#index.revision,
      records: structuredClone(this.#index.records),
    };
  }

  available() {
    this.#assertInitialized();
    return this.view().records.filter(
      record => AVAILABLE_STATES.has(record.state) && record.risk !== 'high' && !record.installBlockReason,
    );
  }

  async #sealPackage(sourceDir, manifest) {
    const destination = this.sealedDir({
      id: manifest.id,
      manifestDigest: manifest.digest,
    });
    const staging = path.join(this.packagesDir, `.stage-${randomUUID()}`);

    await assertNoLinks(this.packagesDir);

    try {
      const source = path.resolve(sourceDir);
      await assertNoLinks(source);
      await scanPackageTree(source);

      await fs.cp(source, staging, {
        recursive: true,
        dereference: false,
        force: false,
        errorOnExist: true,
      });

      const staged = await scanPackageTree(staging);

      if (
        manifest.packageDigest !== null &&
        staged.digest !== manifest.packageDigest
      ) {
        throw new StoreError('插件包摘要与清单不一致，拒绝封存。');
      }

      const validateDestination = async () => {
        await assertNoLinks(destination);
        const existing = await scanPackageTree(destination);

        if (existing.digest !== staged.digest) {
          throw new StoreError('已封存插件包摘要不一致，拒绝覆盖。');
        }
      };

      if (await exists(destination)) {
        await validateDestination();
      } else {
        try {
          await fs.rename(staging, destination);
        } catch (error) {
          if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') {
            throw error;
          }
          await validateDestination();
        }
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  async addFromReport(input) {
    await this.init();
    this.#assertInitialized();

    let snapshot;

    try {
      snapshot = structuredClone(input);
    } catch (error) {
      throw new StoreError('插件清单或探测报告无法复制。', { cause: error });
    }

    return this.#enqueue(async () => {
      const { manifest, report, sourceDir = null } = snapshot ?? {};

      if (!isObject(manifest) || !isObject(report)) {
        throw new StoreError('插件清单或探测报告无效。');
      }

      validatePluginId(manifest.id);
      validateReportId(report.id);
      validateDigest(manifest.digest);

      if (
        !(
          manifest.packageDigest === null ||
          (typeof manifest.packageDigest === 'string' &&
            DIGEST.test(manifest.packageDigest))
        ) ||
        !['name', 'kind', 'version'].every(
          (key) => typeof manifest[key] === 'string',
        ) ||
        !isObject(manifest.source) ||
        typeof manifest.source.kind !== 'string'
      ) {
        throw new StoreError('插件清单内容无效。');
      }

      if (
        !isObject(report.diagnosis) ||
        typeof report.diagnosis.verdict !== 'string' ||
        !Array.isArray(report.diffs) ||
        !report.diffs.every(isObject)
      ) {
        throw new StoreError('探测报告内容无效。');
      }

      if (sourceDir !== null && typeof sourceDir !== 'string') {
        throw new StoreError('插件包源目录无效。');
      }

      const highRisk =
        report.diagnosis.highRisk === true ||
        report.diffs.some((diff) => diff.verdict === 'observed-only');

      let state;

      if (report.diagnosis.verdict === 'fail') {
        state = 'diagnosis-failed';
      } else if (highRisk) {
        state = 'held-high-risk';
      } else if (
        report.diffs.some(diff => diff.verdict !== 'match') ||
        (Array.isArray(report.mcpDetails) &&
          report.mcpDetails.some(
            (detail) => detail?.probed === true && detail.networkEnforced === false,
          ))
      ) {
        state = 'probed-diff';
      } else {
        state = 'probed-ok';
      }

      const installPolicy = evaluatePluginInstallPolicy(manifest, report);

      const record = {
        id: manifest.id,
        reportId: report.id,
        name: manifest.name,
        kind: manifest.kind,
        version: manifest.version,
        state,
        installBlockReason: installPolicy.blockReason,
        requiresUserConfirmWithoutSandbox: installPolicy.requiresUserConfirmWithoutSandbox,
        isolationTier: installPolicy.isolationTier,
        // 逐项证据计数；旧报告没有 capabilities 时为 null，界面据此提示重新试装。
        evidence: Array.isArray(report.capabilities) ? summarizeEvidence(normalizedPluginReport(manifest,report).capabilities) : null,
        evidenceVersion: report.evidenceVersion === 2 ? 2 : 1,
        risk: highRisk ? 'high' : 'normal',
        manifestDigest: manifest.digest,
        packageDigest: manifest.packageDigest,
        sourceKind: manifest.source.kind,
        addedAt: new Date().toISOString(),
        installedAt: null,
      };

      const records = structuredClone(this.#index.records);
      const position = records.findIndex((entry) => entry.id === record.id);

      if (position === -1) {
        records.push(record);
      } else {
        records[position] = record;
      }

      const next = this.#nextIndex(records);
      const manifestPath = path.join(this.manifestsDir, `${manifest.id}.json`);
      const reportPath = path.join(this.reportsDir, `${report.id}.json`);

      await assertNoLinks(this.root);
      await assertNoLinks(manifestPath);
      await assertNoLinks(reportPath);
      await writeJson(manifestPath, manifest);
      await writeJson(reportPath, report);

      if (sourceDir !== null && sourceDir !== '') {
        await this.#sealPackage(sourceDir, manifest);
      }

      await this.#save(next);
      return this.view();
    }, '保存插件记录失败。');
  }

  async #readDocument(filePath, missingMessage, failureMessage) {
    try {
      await assertNoLinks(this.root);
      await assertNoLinks(filePath);

      if (!(await exists(filePath))) {
        throw new StoreError(missingMessage);
      }

      return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (error) {
      if (error instanceof StoreError) {
        throw error;
      }
      if (error.code === 'ENOENT') {
        throw new StoreError(missingMessage, { cause: error });
      }
      throw new StoreError(failureMessage, { cause: error });
    }
  }

  async getManifest(id) {
    this.#assertInitialized();
    validatePluginId(id);

    return this.#readDocument(
      path.join(this.manifestsDir, `${id}.json`),
      '插件清单不存在。',
      '插件清单无法读取或已损坏。',
    );
  }

  async getReport(id) {
    this.#assertInitialized();
    validateReportId(id);

    const report = await this.#readDocument(
      path.join(this.reportsDir, `${id}.json`),
      '探测报告不存在。',
      '探测报告无法读取或已损坏。',
    );
    const record=this.#index.records.find(record=>record.reportId===id);
    if(!record)return {...report,capabilities:null,evidenceReevaluated:false};
    const manifest=await this.getManifest(record.id);
    if(manifest.digest!==report.manifestDigest)throw new StoreError('报告与组件清单不一致，不能借用证据。');
    const { kind, locator } = manifest.source;
    return { ...normalizedPluginReport(manifest,report), analysisSource:{ kind, locator } };
  }

  sealedDir(record) {
    this.#assertInitialized();
    validatePluginId(record?.id);
    validateDigest(record?.manifestDigest);

    return path.join(
      this.packagesDir,
      `${record.id}-${record.manifestDigest.slice(0, 16)}`,
    );
  }

  async markInstalled({ id, revision } = {}) {
    await this.init();
    this.#assertInitialized();
    validatePluginId(id);

    return this.#enqueue(async () => {
      this.#assertRevision(revision);

      const records = structuredClone(this.#index.records);
      const record = records.find((entry) => entry.id === id);

      if (!record) {
        throw new StoreError('插件记录不存在。');
      }

      record.state = 'installed';
      record.installedAt = new Date().toISOString();

      await this.#save(this.#nextIndex(records));
      return this.view();
    }, '更新插件安装状态失败。');
  }

  async remove({ id, revision } = {}) {
    await this.init();
    this.#assertInitialized();
    validatePluginId(id);

    return this.#enqueue(async () => {
      this.#assertRevision(revision);

      const record = this.#index.records.find((entry) => entry.id === id);

      if (!record) {
        throw new StoreError('插件记录不存在。');
      }

      validateReportId(record.reportId);

      const next = this.#nextIndex(
        this.#index.records.filter((entry) => entry.id !== id),
      );
      const manifestPath = path.join(this.manifestsDir, `${id}.json`);
      const reportPath = path.join(this.reportsDir, `${record.reportId}.json`);
      const packagePath = this.sealedDir(record);

      await assertNoLinks(this.root);
      await assertNoLinks(manifestPath);
      await assertNoLinks(reportPath);
      await assertNoLinks(packagePath);

      await fs.rm(manifestPath, { force: true });
      await fs.rm(reportPath, { force: true });
      await fs.rm(packagePath, { recursive: true, force: true });

      await this.#save(next);
      return this.view();
    }, '删除插件记录失败。');
  }
}

export default PluginStore;

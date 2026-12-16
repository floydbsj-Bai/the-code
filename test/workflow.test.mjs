import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterConversations, knowledgeSyncAction, planSettingsSubmit, settingsOtherChanges, submitSettingsSave, projectFocusAfterResume, projectFocusAfterRepoint } from '../ui/workflow.mjs';
test('收口附带修复 规则表单切换项目后按身份同步（纯函数决策）', () => {
  const A = 'proj-a', B = 'proj-b';
  // 干净切换 → 自动按新项目回填
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/a', currentProjectId: B, currentWorkspace: '/b' }), 'reload');
  // 脏切换 → 保留旧内容并提示，不自动覆盖草稿
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/a', currentProjectId: B, currentWorkspace: '/b', dirty: true }), 'conflict');
  // 同项目重新指向（路径变、身份不变）→ 只更新路径标签，脏表单也一样
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/a', currentProjectId: A, currentWorkspace: '/a2' }), 'relabel');
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/a', currentProjectId: A, currentWorkspace: '/a2', dirty: true }), 'relabel');
  // 无变化
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/a', currentProjectId: A, currentWorkspace: '/a' }), 'none');
  assert.equal(knowledgeSyncAction(), 'none');
  // 两边都无项目身份时回退按路径判断
  assert.equal(knowledgeSyncAction({ loadedWorkspace: '/a', currentWorkspace: '/a' }), 'none');
  assert.equal(knowledgeSyncAction({ loadedWorkspace: '/a', currentWorkspace: '/b' }), 'reload');
  assert.equal(knowledgeSyncAction({ loadedWorkspace: '/a', currentWorkspace: '/b', dirty: true }), 'conflict');
  // 不同项目先后占用同一路径：身份不同，绝不能按路径判为同一项目
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/same', currentProjectId: B, currentWorkspace: '/same' }), 'reload');
  assert.equal(knowledgeSyncAction({ loadedProjectId: A, loadedWorkspace: '/same', currentProjectId: B, currentWorkspace: '/same', dirty: true }), 'conflict');
});
test('收口2 项目控件真实接通切换与重新指向', () => {
  const store = readFileSync(fileURLToPath(new URL('../ui-src/store/app-store.js', import.meta.url)), 'utf8');
  const settingsPage = readFileSync(fileURLToPath(new URL('../ui-src/pages/SettingsPage.jsx', import.meta.url)), 'utf8');
  const combined = store + '\n' + settingsPage;
  for (const method of ['projectSwitch', 'projectRepoint']) {
    assert.ok(combined.includes(`action('${method}'`), `missing action: ${method}`);
  }
});
// —— B3：设置提交处理器的宿主语义级测试 ——
// fake action 复刻宿主两条关键语义：configure 对工作目录做 realpath
// （目录不存在即抛错，fake 返回 undefined 等价于 UI 的 action 失败）；
// configure 按路径匹配已登记项目并沿用其 ID；projectRepoint 只改挂载、
// 不碰旧路径。
function fakeSettingsHost({ saved, projects, failConfigure = false }) {
  const calls = [];
  const state = { saved: structuredClone(saved), projects: structuredClone(projects) };
  const action = async (method, params) => {
    calls.push(method);
    try {
      if (method === 'configure') {
        await fs.realpath(params.workspacePath);
        if (failConfigure) throw new Error('injected configure failure');
        state.saved = { ...params };
        return { state: true };
      }
      if (method === 'projectRepoint') {
        await fs.realpath(params.path);
        const project = state.projects.find(item => item.id === params.projectId);
        if (!project) throw new Error('project missing');
        project.path = await fs.realpath(params.path);
        return { state: true };
      }
      throw new Error('unexpected method ' + method);
    } catch {
      return undefined;
    }
  };
  return { action, calls, state };
}

async function b3Scenario(t, { savedPreferences = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'b3-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const oldDir = path.join(root, 'old');
  const newDir = path.join(root, 'new');
  const otherDir = path.join(root, 'other');
  for (const dir of [oldDir, newDir, otherDir]) await fs.mkdir(dir);
  const realOld = await fs.realpath(oldDir);
  const realNew = await fs.realpath(newDir);
  const realOther = await fs.realpath(otherDir);
  const projectA = { id: 'proj-a', path: realOld };
  const saved = {
    baseUrl: 'https://relay.example', model: 'fixture-model', workspacePath: realOld,
    executionMode: 'guarded', rememberKey: true, ...savedPreferences,
  };
  const savedPrefs = {
    contextWindow: saved.contextWindow ?? null,
    autoCompactTokenLimit: saved.autoCompactTokenLimit ?? null,
  };
  const formBase = {
    baseUrl: saved.baseUrl, model: saved.model, apiKey: '', executionMode: 'guarded',
    rememberKey: true, contextWindow: savedPrefs.contextWindow,
    autoCompactTokenLimit: savedPrefs.autoCompactTokenLimit,
  };
  const planFor = (workspacePath, projects) => planSettingsSubmit({
    profileId: 'profile-1', saved, currentProject: projectA, projects, workspacePath,
  });
  const changesFor = form => settingsOtherChanges({
    form,
    saved: { baseUrl: saved.baseUrl, model: saved.model, executionMode: saved.executionMode, rememberKey: saved.rememberKey },
    savedPreferences: savedPrefs,
  });
  return { root, oldDir, newDir, otherDir, realOld, realNew, realOther, projectA, saved, formBase, planFor, changesFor };
}

test('B3 分支1 仅改目录＋旧目录缺失：只 repoint、项目 ID 不变', async t => {
  const s = await b3Scenario(t);
  await fs.rm(s.oldDir, { recursive: true, force: true });
  const host = fakeSettingsHost({ saved: s.saved, projects: [s.projectA] });
  const configureParams = { ...s.formBase, workspacePath: s.realNew };
  delete configureParams.contextWindow; delete configureParams.autoCompactTokenLimit;
  const plan = s.planFor(s.realNew, [s.projectA]);
  assert.equal(plan.shouldRepoint, true);
  assert.equal(s.changesFor({ ...s.formBase }), false);
  const outcome = await submitSettingsSave({
    action: host.action, configureParams, currentProject: s.projectA,
    shouldRepoint: plan.shouldRepoint, hasOtherChanges: false,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(host.calls, ['projectRepoint']);
  assert.equal(host.state.projects[0].id, 'proj-a');
  assert.equal(host.state.projects[0].path, s.realNew);
});

test('新建连接保存不同模型和目录时，只写新连接，不重新指向当前项目', async t => {
  const s = await b3Scenario(t);
  const host = fakeSettingsHost({ saved: s.saved, projects: [s.projectA] });
  const form = { ...s.formBase, model: 'separate-model', workspacePath: s.realNew };
  const plan = planSettingsSubmit({ profileId: 'profile-1', saved: s.saved, currentProject: s.projectA,
    projects: [s.projectA], workspacePath: form.workspacePath, newConnection: true });
  const outcome = await submitSettingsSave({ action: host.action, configureParams: form, currentProject: s.projectA,
    shouldRepoint: plan.shouldRepoint, hasOtherChanges: true });
  assert.equal(outcome.stage, 'configure');
  assert.deepEqual(host.calls, ['configure']);
  assert.equal(host.state.projects[0].path, s.realOld);
  assert.equal(host.state.saved.workspacePath, s.realNew);
});

test('B3 分支2 旧目录缺失＋已有未改的上下文覆盖值：不算变化、只 repoint（Codex 复现）', async t => {
  const s = await b3Scenario(t, { savedPreferences: { contextWindow: 4096 } });
  await fs.rm(s.oldDir, { recursive: true, force: true });
  const host = fakeSettingsHost({ saved: s.saved, projects: [s.projectA] });
  const configureParams = { ...s.formBase, workspacePath: s.realNew };
  const plan = s.planFor(s.realNew, [s.projectA]);
  assert.equal(plan.shouldRepoint, true);
  // 表单带着已保存的 contextWindow=4096 提交——旧判定把它算成变化，
  // 先 configure(旧目录) 直接 ENOENT 失败；新判定按实际差异：无变化。
  assert.equal(s.changesFor({ ...s.formBase }), false);
  const outcome = await submitSettingsSave({
    action: host.action, configureParams, currentProject: s.projectA,
    shouldRepoint: plan.shouldRepoint, hasOtherChanges: false,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(host.calls, ['projectRepoint']);
  assert.equal(host.state.projects[0].path, s.realNew);
});

test('B3 分支3 旧目录缺失＋同时改权限：先 repoint、再以新目录 configure 成功', async t => {
  const s = await b3Scenario(t);
  await fs.rm(s.oldDir, { recursive: true, force: true });
  const host = fakeSettingsHost({ saved: s.saved, projects: [s.projectA] });
  const form = { ...s.formBase, executionMode: 'host' };
  const configureParams = { ...form, workspacePath: s.realNew };
  delete configureParams.contextWindow; delete configureParams.autoCompactTokenLimit;
  const plan = s.planFor(s.realNew, [s.projectA]);
  assert.equal(plan.shouldRepoint, true);
  assert.equal(s.changesFor(form), true);
  const outcome = await submitSettingsSave({
    action: host.action, configureParams, currentProject: s.projectA,
    shouldRepoint: plan.shouldRepoint, hasOtherChanges: true,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(host.calls, ['projectRepoint', 'configure']);
  assert.equal(host.state.saved.workspacePath, s.realNew, 'configure 必须用新目录、不得触碰已消失的旧目录');
  assert.equal(host.state.saved.executionMode, 'host');
  assert.equal(host.state.projects[0].id, 'proj-a', '项目 ID 不变');
  assert.equal(host.state.projects[0].path, s.realNew);
});

test('B3 分支4 目标目录已登记为其他项目：不 repoint、单 configure', async t => {
  const s = await b3Scenario(t);
  const projectB = { id: 'proj-b', path: s.realOther };
  const projects = [s.projectA, projectB];
  const host = fakeSettingsHost({ saved: s.saved, projects });
  const configureParams = { ...s.formBase, workspacePath: s.realOther };
  const plan = s.planFor(s.realOther, projects);
  assert.equal(plan.targetIsAnotherProject, true);
  assert.equal(plan.shouldRepoint, false);
  const outcome = await submitSettingsSave({
    action: host.action, configureParams, currentProject: s.projectA,
    shouldRepoint: plan.shouldRepoint, hasOtherChanges: s.changesFor({ ...s.formBase }),
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(host.calls, ['configure']);
  assert.equal(host.state.projects[0].path, s.realOld, '当前项目挂载不得被改动');
});

test('B3 分支5 原子性：repoint 失败绝不 configure；configure 失败不回滚目录恢复', async t => {
  const s = await b3Scenario(t);
  await fs.rm(s.oldDir, { recursive: true, force: true });
  // (a) 新目录也不存在 → repoint 失败 → configure 零调用、保存值不变
  const hostA = fakeSettingsHost({ saved: s.saved, projects: [s.projectA] });
  const missing = path.join(s.root, 'missing');
  const outcomeA = await submitSettingsSave({
    action: hostA.action,
    configureParams: { ...s.formBase, workspacePath: missing },
    currentProject: s.projectA, shouldRepoint: true, hasOtherChanges: true,
  });
  assert.equal(outcomeA.ok, false);
  assert.equal(outcomeA.stage, 'repoint');
  assert.deepEqual(hostA.calls, ['projectRepoint']);
  assert.equal(hostA.state.saved.workspacePath, s.realOld);
  // (b) repoint 成功但 configure 失败 → 明示 repointed=true，已保存设置不变
  const hostB = fakeSettingsHost({ saved: s.saved, projects: [s.projectA], failConfigure: true });
  const form = { ...s.formBase, executionMode: 'host' };
  const outcomeB = await submitSettingsSave({
    action: hostB.action,
    configureParams: { ...form, workspacePath: s.realNew },
    currentProject: s.projectA, shouldRepoint: true, hasOtherChanges: true,
  });
  assert.equal(outcomeB.ok, false);
  assert.equal(outcomeB.stage, 'configure');
  assert.equal(outcomeB.repointed, true);
  assert.deepEqual(hostB.calls, ['projectRepoint', 'configure']);
  assert.equal(hostB.state.projects[0].path, s.realNew, '目录恢复保留（不回滚到已消失的旧目录）');
  assert.equal(hostB.state.saved.workspacePath, s.realOld, '设置未被半保存');
});

test('B3 接线：设置提交处理器经 workflow 纯函数编排、无旧失败顺序残留', () => {
  const settingsPage = readFileSync(fileURLToPath(new URL('../ui-src/pages/SettingsPage.jsx', import.meta.url)), 'utf8');
  for (const symbol of ['planSettingsSubmit', 'settingsOtherChanges', 'submitSettingsSave']) {
    assert.ok(settingsPage.includes(symbol), `missing workflow import/use: ${symbol}`);
  }
  const start = settingsPage.indexOf('const handleSettingsSubmit = async event => {');
  const end = settingsPage.indexOf('const handleSwitchProfile = async () => {', start);
  assert.ok(start >= 0 && end > start, '应找到 handleSettingsSubmit 处理器');
  const handler = settingsPage.slice(start, end);
  assert.match(handler, /submitSettingsSave\(\{/);
  // round5c：失败改为块状——repointed 的部分成功先补显示同步再 return，
  // 失败仍在读取成功结果之前整体退出（B3 判定与执行顺序不变）。
  assert.match(handler, /if \(!outcome\.ok\) \{\s*if \(outcome\.repointed\) \{/);
  assert.match(handler, /return;\s*\}\s*const result = outcome\.result;/);
  assert.ok(!handler.includes('workspacePath: state.settings.workspacePath') && !handler.includes('workspacePath: curState.settings.workspacePath'),
    '不得再出现先以旧目录 configure 的失败路径');
  assert.ok(!handler.includes('Object.keys(optionalPreferences).length > 0'),
    '不得再把已保存未改的偏好算成变化');
});
test('收口4 专用重新指向成功后刷新设置字段与控件', () => {
  const settingsPage = readFileSync(fileURLToPath(new URL('../ui-src/pages/SettingsPage.jsx', import.meta.url)), 'utf8');
  const buttonStart = settingsPage.indexOf('const handleRepointProject = async () => {');
  const repointIndex = settingsPage.indexOf("action('projectRepoint'", buttonStart);
  const buttonEnd = settingsPage.indexOf('const handleForgetKey = () => {', repointIndex);
  assert.ok(buttonStart >= 0 && repointIndex > buttonStart && buttonEnd > repointIndex);
  assert.match(settingsPage.slice(repointIndex, buttonEnd), /if \(result\) \{[\s\S]*?ui\.projectFocus = projectFocusAfterRepoint\([\s\S]*?loadSettingsFields\([^)]*\);\s*renderControls\(\);/);
});
test('B1 残留 纯函数：恢复后显示项目以恢复结果为准，覆盖侧栏留下的过期焦点', () => {
  const A = 'D:/candidate/round3-projectA-renamed', B = 'D:/candidate/round3-projectB-moved';
  // Codex 复现前置：侧栏选过 B（projectFocus=B）后直接恢复 A 的会话。
  // 恢复成功后按 app.mjs 的同步方式写入焦点，显示层取值必须为 A。
  const ui = { projectFocus: B };
  const settings = { workspacePath: A };
  ui.projectFocus = projectFocusAfterResume({
    resumedProjectPath: A, workspacePath: settings.workspacePath });
  assert.equal(ui.projectFocus, A);
  // displayProjectPath 的取值链（app.mjs 第 93 行，文本由接线测试锁定）：
  // 焦点非空时即为显示项目，与宿主 currentProject/执行目录同为 A。
  assert.equal(ui.projectFocus ?? settings.workspacePath, A);
  // 恢复结果缺 currentProject 时回退最新执行目录，仍不得停留在 B。
  assert.equal(projectFocusAfterResume({
    resumedProjectPath: undefined, workspacePath: A }), A);
  assert.equal(projectFocusAfterResume({
    resumedProjectPath: null, workspacePath: A }), A);
  // 两者都缺失时清空焦点：显示回退到未选择，而不是继续显示过期的 B。
  assert.equal(projectFocusAfterResume({
    resumedProjectPath: undefined, workspacePath: undefined }), null);
  assert.equal(projectFocusAfterResume({
    resumedProjectPath: null, workspacePath: null }), null);
});
test('B1 同机制补充 纯函数：路径跟随只在焦点恰指旧路径时生效', () => {
  const A = 'D:/candidate/projectA', B = 'D:/candidate/projectB', A2 = 'D:/candidate/projectA-moved';
  // 焦点恰指被重新指向的旧路径 → 跟随到新路径。
  assert.equal(projectFocusAfterRepoint({ focusPath: A, oldPath: A, newPath: A2 }), A2);
  // 焦点在浏览其他项目 → 与本次改动无关，原样保留。
  assert.equal(projectFocusAfterRepoint({ focusPath: B, oldPath: A, newPath: A2 }), B);
  // 没有焦点 → 保持没有焦点（显示层回退工作区）。
  assert.equal(projectFocusAfterRepoint({ focusPath: null, oldPath: A, newPath: A2 }), null);
  // 移除登记：焦点恰指被移除项目 → 落到调用方给的当前项目路径；新落点缺失则清空。
  assert.equal(projectFocusAfterRepoint({ focusPath: A, oldPath: A, newPath: B }), B);
  assert.equal(projectFocusAfterRepoint({ focusPath: A, oldPath: A, newPath: null }), null);
  // 旧路径未知 → 不动焦点。
  assert.equal(projectFocusAfterRepoint({ focusPath: B, oldPath: null, newPath: A2 }), B);
});
test('project filtering disambiguates same-name folders and never merges connection identity', () => {
  const rows = [{ title: '任务', model: 'A', host: 'one.example', workspacePath: 'C:/a/project', profileId: 'one' },
    { title: '任务', model: 'B', host: 'two.example', workspacePath: 'D:/b/project', profileId: 'two' }];
  assert.deepEqual(filterConversations(rows, 'C:/a/project').map(x => x.profileId), ['one']);
  assert.deepEqual(filterConversations(rows, '', 'TWO.EXAMPLE').map(x => x.profileId), ['two']);
  assert.equal(filterConversations(rows, '', 'missing').length, 0);
});
test('B1 收口 round5c 接线：resumeReading 赋值后当场重绘再进对话页（快照时序）', () => {
  const store = readFileSync(fileURLToPath(new URL('../ui-src/store/app-store.js', import.meta.url)), 'utf8');
  // Codex 第五验时序：最后一次宿主快照在 resume 返回前到达、其后无额外
  // 事件时，旧代码只赋值不重绘，chip 停在旧项目。新接线必须保证赋值后、
  // 进入对话页前有一次覆盖 chip 的全量重绘，且发生在成功分支内。
  const functionMatch = store.match(/export async function resumeReading\(record\) \{([\s\S]*?)\n\}/);
  assert.ok(functionMatch, '应找到 resumeReading 函数');
  const successMatch = functionMatch[1].match(/if \(result\) \{([\s\S]*?)\n  \}/);
  assert.ok(successMatch, '应找到恢复成功分支');
  const successBody = successMatch[1];
  const focusAt = successBody.indexOf('ui.projectFocus = projectFocusAfterResume({');
  const renderAt = successBody.indexOf('render(state);', focusAt);
  const goAt = successBody.indexOf("go('conversation')");
  assert.ok(focusAt >= 0, '成功分支应同步浏览焦点');
  assert.ok(renderAt > focusAt, '同步焦点后应显式重绘');
  assert.ok(goAt > renderAt, '重绘应发生在进入对话页之前');
  // 恢复结果的取值来源不许变（与 B1 残留接线测试锁定的是同一同步点）。
  assert.match(successBody, /resumedProjectPath: result\.currentProject\?\.path \?\? state\?\.currentProject\?\.path/);
  assert.match(successBody, /workspacePath: state\?\.settings\?\.workspacePath/);
});
test('B1 收口 round5c 部分成功：repoint 成功＋configure 被拒时按提交后快照同步焦点', async () => {
  const oldPath = '/projects/old';
  const newPath = '/projects/new';
  const currentProject = { id: 'project-1', path: oldPath };
  const configureParams = { workspacePath: newPath };
  // 模拟 app.mjs 的模块级 state：projectRepoint 的 action 成功返回前，
  // 其快照已经 render/subscribe 写入 state——提交后 state 即真实宿主状态。
  let state = { currentProject, settings: { workspacePath: oldPath } };
  const calls = [];
  const outcome = await submitSettingsSave({
    action: async method => {
      calls.push(method);
      if (method === 'projectRepoint') {
        const snapshot = { currentProject: { ...currentProject, path: newPath }, settings: { workspacePath: newPath } };
        state = snapshot;
        return snapshot;
      }
      if (method === 'configure') return null;
      assert.fail(`意外的 action：${method}`);
    },
    configureParams,
    currentProject,
    shouldRepoint: true,
    hasOtherChanges: true,
  });
  assert.deepEqual(calls, ['projectRepoint', 'configure']);
  assert.deepEqual(outcome, { ok: false, stage: 'configure', repointed: true });
  // 按 app.mjs 失败块的同步方式写入焦点：仅 repointed 时读提交后快照。
  let focus = oldPath;
  const synchronizeFailedSave = saveOutcome => {
    if (!saveOutcome.ok) {
      if (saveOutcome.repointed) {
        focus = projectFocusAfterResume({
          resumedProjectPath: state?.currentProject?.path,
          workspacePath: state?.settings?.workspacePath,
        });
      }
      return;
    }
  };
  synchronizeFailedSave(outcome);
  assert.equal(focus, newPath, '部分成功后焦点必须跟到新目录、不得停在旧路径');
  // repoint 本身失败：configure 零调用、outcome.repointed=false、焦点不动。
  const failedRepointCalls = [];
  const failedRepointOutcome = await submitSettingsSave({
    action: async method => { failedRepointCalls.push(method); return null; },
    configureParams,
    currentProject,
    shouldRepoint: true,
    hasOtherChanges: true,
  });
  assert.deepEqual(failedRepointCalls, ['projectRepoint']);
  assert.deepEqual(failedRepointOutcome, { ok: false, stage: 'repoint', repointed: false });
  focus = oldPath;
  synchronizeFailedSave(failedRepointOutcome);
  assert.equal(focus, oldPath, 'repoint 失败时宿主路径未变、焦点不得同步');
  // 接线：失败块位于读取成功结果之前，同步与重绘同在 repointed 条件内、
  // 其后仍直接 return，且失败块不清草稿、不刷新字段。
  const settingsPage = readFileSync(fileURLToPath(new URL('../ui-src/pages/SettingsPage.jsx', import.meta.url)), 'utf8');
  const handlerStart = settingsPage.indexOf('const handleSettingsSubmit = async event => {');
  const handlerEnd = settingsPage.indexOf('const handleSwitchProfile = async () => {', handlerStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, '应找到 handleSettingsSubmit 提交处理器');
  const handler = settingsPage.slice(handlerStart, handlerEnd);
  const submitAt = handler.indexOf('const outcome = await submitSettingsSave({');
  const failureAt = handler.indexOf('if (!outcome.ok)', submitAt);
  const resultAt = handler.indexOf('const result = outcome.result;', submitAt);
  assert.ok(submitAt >= 0 && failureAt > submitAt && resultAt > failureAt, '失败块须在编排调用之后、读取成功结果之前');
  const failureSection = handler.slice(failureAt, resultAt);
  assert.match(failureSection, /if \(!outcome\.ok\) \{\s*if \(outcome\.repointed\) \{[\s\S]*?ui\.projectFocus = projectFocusAfterResume\(\{\s*resumedProjectPath: getState\(\)\?\.currentProject\?\.path,\s*workspacePath: getState\(\)\?\.settings\?\.workspacePath,?\s*\}\);\s*render\(getState\(\)\);\s*\}[\s\S]*?\breturn;\s*\}\s*$/);
  assert.doesNotMatch(failureSection, /clearFormDraft\s*\(|loadSettingsFields\s*\(/, '失败块不得清草稿或重新加载设置字段');
});

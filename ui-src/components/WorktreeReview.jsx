import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { copyText } from '@ui/messages.mjs';
import { Icon } from './Icons.jsx';
import { action, busySignal, controlPendingSignal, getBridge, openProjectInApp, refreshGitMeta, toast } from '../store/app-store.js';
import {
  canJoin, conflictActions, conflictSides, reviewRequest, reviewScope, reviewTasks, sameReview, taskCount,
} from '../lib/worktree-review.js';

function Selection({ scope, ids, select, busy }) {
  const selected = ids.map(id => scope.options.find(p => p.id === id)).filter(Boolean);
  return (
    <div class="wt-list" role="group" aria-label="参与审阅的任务">
      {scope.options.map(p => {
        const checked = ids.includes(p.id);
        const trial = p.worktree.trial;
        const note = trial ? trial.sources.map(item => scope.label(item.projectId)).join('、')
          : p.worktree.targetBranch.slice(11) + (scope.current?.id === p.id ? ' · 当前任务' : '');
        return (
          <label class="wt-option" key={p.id}>
            <input type="checkbox" checked={checked} disabled={busy || (!checked && !canJoin(selected, p))}
              onChange={() => select(checked ? ids.filter(id => id !== p.id) : [...ids, p.id])} />
            <span class="wt-item">
              <strong title={p.path}>{scope.label(p.id)}</strong>
              <span>{note}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

export function buildConflictCards(review, label) {
  const sides = conflictSides(review, label);
  const actions = conflictActions(review);
  const choices = Array.isArray(review?.choices) ? review.choices : [];
  const leftChoice = choices.find(item => item.side === 'left') ?? null;
  const rightChoice = choices.find(item => item.side === 'right') ?? null;

  return [
    {
      id: 'left',
      title: '保留我当前的改动',
      detail: leftChoice
        ? (actions?.left
          ? `冲突处采用「${actions.left}」（${sides.left}），其他不冲突的改动一起保留`
          : `冲突处以「${sides.left}」为准，其他不冲突的改动一起保留`)
        : '当前文件冲突较复杂，建议先用「逐项对比合并」核对差异',
      choice: leftChoice,
      disabled: !leftChoice,
    },
    {
      id: 'right',
      title: '用这次的新结果',
      detail: rightChoice
        ? (actions?.right
          ? `冲突处采用「${actions.right}」（${sides.right}），其他不冲突的改动一起保留`
          : `冲突处采用「${sides.right}」的新结果，其他不冲突的改动一起保留`)
        : '当前文件冲突较复杂，建议先用「逐项对比合并」核对差异',
      choice: rightChoice,
      disabled: !rightChoice,
    },
    {
      id: 'compare',
      title: '逐项对比合并',
      detail: '自动展开下方差异对照区，逐个文件核对两处改动后再决定采用哪一方或在工作区合并',
      choice: null,
      disabled: false,
    },
  ];
}

export function Conflicts({ review, label, mode, onSelectCard, busy }) {
  const cards = buildConflictCards(review, label);
  return (
    <div class="wt-list wt-conflict-cards" role="radiogroup" aria-label="冲突处理方案">
      {cards.map(card => {
        const checked = mode === card.id;
        return (
          <label
            class={`wt-option wt-conflict-card${checked ? ' is-selected' : ''}${card.disabled ? ' is-disabled' : ''}`}
            key={card.id}
            data-conflict-card={card.id}
            onClick={() => {
              if (!busy && !card.disabled && checked && card.id === 'compare') {
                onSelectCard(card);
              }
            }}
          >
            <input
              type="radio"
              name="worktree-resolution"
              checked={checked}
              disabled={busy || card.disabled}
              onChange={() => onSelectCard(card)}
            />
            <span class="wt-item">
              <strong>{card.title}</strong>
              <span>{card.detail}</span>
            </span>
          </label>
        );
      })}
      {!review.choices.length ? (
        <p class="wt-conflict-fallback">
          当前改动无法自动一键选边。请在下方逐个文件对比差异，或在独立工作区合并提交后再重新检查；原任务和主项目都已完整保留。
        </p>
      ) : null}
    </div>
  );
}

function ShortcutOptions({ pair, label, choice, choose, busy }) {
  return (
    <div class="wt-list" role="radiogroup" aria-label="快捷键分配">
      {pair.map((item, i) => {
        const other = pair[1 - i];
        return (
          <label class="wt-option" key={item.projectId}>
            <input type="radio" name="worktree-shortcut" checked={item.projectId === choice?.projectId}
              disabled={busy} onChange={() => choose(item)} />
            <span class="wt-item">
              <strong>{label(item.projectId)}</strong>
              <span>{label(other.projectId)}沿用 {other.previous}</span>
            </span>
            <kbd>{item.key}</kbd>
          </label>
        );
      })}
    </div>
  );
}

function TaskList({ rows, verified, failed, copy, preference }) {
  const state = verified ? '通过' : failed ? '需复测' : '未验证';
  return (
    <div class="wt-list">
      {rows.map(row => (
        <div class="wt-task" key={row.id}>
          <div class="wt-item">
            <strong>{row.title}</strong>
            {row.key ? <span>快捷键 {row.key}</span> : row.files
              ? <span>{row.files.length ? `改动了 ${row.files.length} 个文件` : '没有额外文件改动'}</span>
              : copy && !verified && !preference && <span>已纳入验证副本</span>}
          </div>
          {!preference && <span class={verified ? 'wt-passed' : 'wt-state'}>
            {verified && <Icon id="i-check" />}
            {state}
          </span>}
        </div>
      ))}
      {preference && (
        <div class="wt-item">
          <strong>冲突处采用「{preference}」的版本</strong>
          <span>{verified ? '你已确认这个方案通过测试。' : '另一种改法仍保留在原工作区。'}</span>
        </div>
      )}
    </div>
  );
}

export function CodeDetails({
  review,
  label,
  load,
  busy,
  Diff,
  open: controlledOpen,
  onToggleOpen,
  forceOpen = false,
}) {
  const { conflict, files, conflictFiles, selectedFile, diff, conflictDiff, truncated, unavailable } = review;
  const paths = conflict ? conflictFiles : files;
  const sides = conflict ? conflictSides(review, label) : null;
  const isControlled = typeof controlledOpen === 'boolean';
  const [uncontrolledOpen, setUncontrolledOpen] = useState(Boolean(forceOpen));
  const open = isControlled ? controlledOpen : uncontrolledOpen;

  useEffect(() => {
    if (!isControlled && forceOpen) setUncontrolledOpen(true);
  }, [isControlled, forceOpen]);

  const toggleOpen = () => {
    const next = !open;
    if (!isControlled) setUncontrolledOpen(next);
    onToggleOpen?.(next);
  };

  const handlePillKeyDown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0 || !buttons.length) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <div class="wt-code">
      <button type="button" class="wt-link" aria-expanded={String(open)} aria-controls="wt-code-content"
        onClick={toggleOpen}>
        {open ? '收起代码改动' : '查看代码改动'}<Icon id="i-chevron" />
      </button>
      {open && (
        <div id="wt-code-content">
          <p>{conflict ? `− ${sides.left}　＋ ${sides.right}` : `合并到 ${review.targetBranch} · ${review.commitCount} 个提交 · ${files.length} 个文件`}</p>
          {paths.length > 0 && (
            <div class="wt-file-pills" role="group" aria-label="查看文件差异" onKeyDown={handlePillKeyDown}>
              {!conflict && (
                <button
                  type="button"
                  class={`wt-file-pill${!selectedFile ? ' is-active' : ''}`}
                  aria-pressed={String(!selectedFile)}
                  disabled={busy}
                  onClick={() => load(undefined)}
                >
                  全部改动
                </button>
              )}
              {paths.map(file => {
                const active = conflict ? (selectedFile ?? paths[0]) === file : selectedFile === file;
                return (
                  <button
                    key={file}
                    type="button"
                    class={`wt-file-pill${active ? ' is-active' : ''}`}
                    aria-pressed={String(active)}
                    title={file}
                    disabled={busy}
                    onClick={() => load(file)}
                  >
                    <span class="wt-file-pill-name">{file}</span>
                  </button>
                );
              })}
            </div>
          )}
          {truncated && <p role="status">内容较长，只显示了部分差异。请分文件查看，或打开工作区核对原文。</p>}
          {unavailable ? <p role="status">{unavailable}</p>
            : <Diff diffText={conflict ? conflictDiff : diff} cacheKey={JSON.stringify([review.head, review.tips, selectedFile])} />}
        </div>
      )}
    </div>
  );
}

export function WorktreeReview({ state, root, Diff, invokePreviewMerge, children }) {
  const scope = reviewScope(root, state?.projects, state?.threads);
  if (!scope.options.length) return children;
  return (
    <ReviewPanel
      key={JSON.stringify([state?.profileId, state?.activeThread, root])}
      scope={scope}
      root={root}
      Diff={Diff}
      invokePreviewMerge={invokePreviewMerge}
    >
      {children}
    </ReviewPanel>
  );
}

function ReviewPanel({ scope, root, Diff, invokePreviewMerge, children }) {
  const [step, setStep] = useState('idle');
  const [ids, setIds] = useState([]);
  const [review, setReview] = useState(null);
  const [choice, setChoice] = useState(null);
  const [conflictMode, setConflictMode] = useState('left');
  const [codeOpen, setCodeOpen] = useState(false);
  const [verdict, setVerdict] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [result, setResult] = useState(null);
  const mounted = useRef(true);
  const heading = useRef(null);
  const writing = busySignal.value || controlPendingSignal.value;
  const locked = Boolean(busy) || writing;
  const current = scope.current;
  const validIds = ids.filter(id => scope.options.some(p => p.id === id));
  const missing = validIds.length !== ids.length;
  const { copy, rows, bindings, preference } = review ? reviewTasks(review, scope) : { rows: [] };
  const verified = verdict === 'passed';
  const failed = verdict === 'failed';
  const skip = verdict === 'skip';

  useLayoutEffect(() => () => { mounted.current = false; }, []);
  useLayoutEffect(() => {
    if (step === 'idle') return;
    heading.current?.focus({ preventScroll: true });
    if (heading.current) heading.current.parentElement.scrollTop = 0;
  }, [step, review?.head, review?.tree, verdict]);

  function reset(next = 'idle') {
    setStep(next);
    setIds(current ? [current.id] : []);
    setReview(null);
    setVerdict('');
    setChoice(null);
    setConflictMode('left');
    setCodeOpen(false);
    setError('');
  }

  async function run(label, work) {
    if (busy) return;
    setBusy(label);
    setError('');
    try { await work(); }
    catch (e) {
      if (!mounted.current) return;
      setError(e.message || '操作没有完成，请重新审阅。');
      setVerdict('');
      setReview(null);
      setCodeOpen(false);
      setStep(step === 'remove' ? 'remove' : 'choose');
    } finally {
      if (mounted.current) setBusy('');
    }
  }

  async function read(projectIds, { file, confirm, previous } = {}) {
    // Match ordinary diff reads. Opening a review should not reserve a
    // writer, switch the active conversation or disable its composer.
    const fetchPreview = invokePreviewMerge ?? (params => getBridge().invoke('worktreePreviewMerge', params));
    const next = await fetchPreview({ projectIds, file });
    if (!mounted.current) return;
    const retained = sameReview(previous, next);
    if (!retained) {
      const initialChoice = next.choices?.[0] ?? next.shortcuts?.[0] ?? null;
      const nextMode = next.conflict ? (next.choices?.[0]?.side ?? 'compare') : 'left';
      setChoice(initialChoice);
      setConflictMode(nextMode);
      setCodeOpen(Boolean(next.conflict && nextMode === 'compare'));
      setVerdict('');
      if (previous) setError('改动已更新，已清除上次的确认。请核对这一版。');
    } else if (confirm) setVerdict('passed');
    setIds(projectIds);
    setReview(next);
    setStep('preview');
  }

  function start() {
    reset('choose');
    if (current?.worktree.trial || scope.options.length === 1) {
      const selected = [current?.id ?? scope.options[0].id];
      setIds(selected);
      void run('正在检查改动', () => read(selected));
    }
  }

  async function write(method, params) {
    let reason = '';
    const value = await action(method, params, { onError: message => { reason = message; } });
    if (!value) throw new Error(reason || '操作未完成，请稍后重试。');
    return value;
  }

  async function prepare(plan = choice) {
    const params = reviewRequest(review, plan);
    const trial = await write('worktreePrepareMerge', params);
    if (!mounted.current) return;
    setIds([trial.id]);
    await read([trial.id]);
  }

  async function merge() {
    if (review.conflict || review.shortcuts || !(verified || skip)) return;
    const applied = await write('worktreeMerge', reviewRequest(review));
    if (!mounted.current) return;
    setResult(applied);
    setStep('done');
    void refreshGitMeta(root);
  }

  if (step === 'idle') return (
    <>
      <div class="right-toolbar worktree-toolbar">
        <span class="truncate right-toolbar-path" title={current?.worktree.branch ?? scope.main}>
          {current?.worktree.trial ? '验证副本' : current ? '独立工作区' : '独立工作区 · ' + scope.options.length}
        </span>
        <div class="right-toolbar-actions">
          <button type="button" class="right-tool-btn" onClick={start}>审阅合并</button>
          {current && <button type="button" class="right-tool-btn" onClick={() => reset('remove')}>移除工作树</button>}
        </div>
      </div>
      {children}
    </>
  );

  const preview = step === 'preview' && review;
  const empty = preview && !review.commitCount;
  const conflict = preview && review.conflict;
  const shortcuts = preview && review.shortcuts;
  const count = taskCount(rows.length);
  const target = preview && `${scope.destination} · ${review.targetBranch}`;
  let title, description, primary, submit, disabled = locked;
  if (step === 'remove') {
    title = '移除这个独立工作区？';
    description = `将移除「${current?.name}」的工作目录。未提交或未合并的改动会阻止移除，主项目保持原样。`;
    primary = '确认移除';
    submit = () => run('正在移除', async () => {
      await write('worktreeRemove', { projectId: current.id });
      toast('已移除工作树');
      if (mounted.current) reset();
    });
  } else if (step === 'done') {
    title = result.changed ? '已合并到主项目' : '主项目已包含这些改动';
    description = `${scope.destination} · ${result.targetBranch}。原工作区已保留。`;
    primary = '完成';
    submit = () => reset();
  } else if (!preview) {
    title = '选择要一起审阅的任务';
    description = `合并到「${scope.destination}」。只检查选中的任务。${scope.options.some(p => p.worktree.trial) ? '验证副本请单独选。' : ''}`;
    primary = '检查改动';
    disabled = Boolean(busy) || !validIds.length;
    submit = () => run('正在检查改动', () => read(validIds));
  } else if (empty) {
    title = '没有待合并的改动';
    description = `「${target}」已包含这些提交。`;
    primary = '完成';
    submit = () => reset();
  } else if (conflict) {
    const file = review.conflictFiles[0] || '同一位置';
    const comparing = conflictMode === 'compare';
    title = conflictActions(review) ? '这里要用哪种操作？' :
      review.conflictFiles.length > 1 ? `${review.conflictFiles.length} 个文件有冲突` : `双方都改到了 ${file}`;
    description = comparing
      ? (codeOpen
        ? '已展开下方差异对照区，可点击文件胶囊逐个核对后再选择方案。'
        : '差异对照区已收起，点击「逐项对比合并」卡片或下方「查看代码改动」可再次展开核对。')
      : conflictActions(review) ? '两个任务改了同一处。选一个方案，先在副本里试用。'
        : choice ? '同一处有两种改法，选一种先在副本里试，或选「逐项对比合并」逐文件核对。' : '这些改动暂时无法自动合并。';
    primary = choice && !comparing ? '按此方案创建副本' : '重新检查';
    submit = choice && !comparing ? () => run('正在创建副本', prepare) : () => run('正在检查改动', () => read(ids));
  } else if (shortcuts) {
    title = `两项改动都用了 ${shortcuts[0].key}`;
    description = `如果两个功能会同时响应，想把 ${shortcuts[0].key} 留给哪一个？`;
    primary = '按此方案创建副本';
    submit = () => run('正在创建副本', prepare);
  } else if (verified || skip) {
    title = skip ? '还没验证功能，仍要合并吗？' : preference ? '这个方案可以合并'
      : count + (rows.length > 1 ? '可以一起合并' : '可以合并');
    description = skip ? '目前只检查了代码冲突。合并会直接更新主项目。'
      : '你已确认这一版在副本中测试通过，主项目还没改。';
    primary = '合并到主项目';
    submit = () => run('正在合并', merge);
  } else if (copy) {
    title = failed ? '请先修复验证副本' : '验证副本已就绪';
    description = failed ? '原任务和主项目都没改。修复并提交后，再重新检查。'
      : '请在副本中一起测试这些改动。创建副本不会自动运行测试。';
    primary = failed ? '重新检查' : '我已验证通过';
    submit = () => run('正在核对版本', () => read(ids, failed ? {} : { confirm: true, previous: review }));
  } else {
    title = count + (rows.length > 1 ? '可以一起验证' : '可以验证');
    description = '代码没有合并冲突。功能还没测试，主项目还没改。';
    primary = '创建验证副本';
    submit = () => run('正在创建副本', prepare);
  }

  return (
    <section class="wt-panel" aria-label="合并审阅" aria-busy={String(Boolean(busy))}>
      <div class="wt-scroll">
        <h3 tabIndex={-1} ref={heading}>{title}</h3>
        <p class="wt-description">{description}</p>
        {preview && !empty && (
          <div class="wt-reassurance" role="note">
            <span class="wt-reassurance-dot" aria-hidden="true" />
            <span>应用前会自动为当前项目留一份安全恢复点，原任务分支保持不动。</span>
          </div>
        )}
        {step === 'choose' && <Selection scope={scope} ids={validIds} select={setIds} busy={Boolean(busy)} />}
        {preview && !empty && (
          <>
            {shortcuts ? (
              <ShortcutOptions pair={shortcuts} label={scope.label} choice={choice} choose={setChoice} busy={Boolean(busy)} />
            ) : conflict ? (
              <Conflicts
                review={review}
                label={scope.label}
                mode={conflictMode}
                onSelectCard={card => {
                  setConflictMode(card.id);
                  setChoice(card.choice ?? null);
                  if (card.id === 'compare') setCodeOpen(true);
                }}
                busy={Boolean(busy)}
              />
            ) : <TaskList rows={rows} verified={verified} failed={failed} copy={copy} preference={preference} />}
            <div class="wt-info">
              {conflict && choice && conflictMode !== 'compare' && <p>只在新副本里尝试，两份原改动都会保留。</p>}
              {conflict && conflictMode === 'compare' && <p>核对完下方各文件差异后，可直接点选上方方案，或在独立工作区合并后点击「重新检查」。</p>}
              {shortcuts && (
                <>
                  <p>只调整副本里的快捷键，原任务都保留。</p>
                  <button type="button" class="wt-link wt-muted" disabled={locked}
                    onClick={() => void run('正在创建副本', () => prepare(null))}>保持原分配，先在副本里试用</button>
                </>
              )}
              {bindings && <p>已核对副本中的两项快捷键，按键不同。</p>}
              {!conflict && !shortcuts && <p>合并到「{target}」</p>}
              {copy && !verified && !skip && (
                <div class="wt-tools">
                  <button type="button" class="wt-link" title={copy.path} onClick={() => void openProjectInApp('explorer', copy.path)}>打开副本目录</button>
                  <button type="button" class="wt-link" onClick={() => void copyText(copy.path).then(() => toast('已复制验证副本路径')).catch(() => toast('复制失败'))}>复制路径</button>
                  {!failed && <button type="button" class="wt-link" disabled={locked} onClick={() => setVerdict('failed')}>测试没通过</button>}
                </div>
              )}
              {!conflict && !shortcuts && !verified && !failed && !skip && (
                <button type="button" class="wt-link wt-muted" disabled={locked} onClick={() => setVerdict('skip')}>暂不验证，直接合并…</button>
              )}
              {skip && <button type="button" class="wt-link" disabled={locked} onClick={() => setVerdict('')}>返回验证</button>}
            </div>
            <CodeDetails
              key={JSON.stringify(reviewRequest(review))}
              review={review}
              label={scope.label}
              busy={Boolean(busy)}
              Diff={Diff}
              open={codeOpen}
              onToggleOpen={setCodeOpen}
              load={file => void run('正在读取差异', () => read(ids, { file, previous: review }))}
            />
          </>
        )}
        {step === 'done' && result.previousHead && (
          <p class="mono">{result.previousHead.slice(0, 8)} → {result.head.slice(0, 8)}</p>
        )}
        {preview && scope.options.length > 1 && (
          <button type="button" class="wt-link wt-muted" disabled={Boolean(busy)} onClick={() => reset('choose')}>重新选择任务</button>
        )}
        {error && <p class="wt-error" role="alert">{error}</p>}
        {missing && preview && <p class="wt-error" role="alert">工作区已改变，请重新选择任务。</p>}
      </div>
      <div class="wt-footer">
        {step !== 'done' && <button type="button" class="wt-link wt-muted" disabled={Boolean(busy)}
          onClick={() => reset()}>{step === 'remove' ? '取消' : '暂时保留'}</button>}
        <button type="button" class="wt-primary" disabled={disabled || Boolean(missing && preview)} onClick={() => void submit()}>
          {busy || primary}
        </button>
      </div>
    </section>
  );
}

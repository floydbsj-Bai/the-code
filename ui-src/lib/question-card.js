// Shared by the conversation and the offline trial. All model strings are text,
// never markup. A recommendation changes only the label, never the draft.
function element(doc, tag, cls, text) {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  if (tag === 'button') el.type = 'button';
  return el;
}

export function optionTitle(option) {
  return option.displayLabel ?? option.label;
}

export function choiceButton(doc, option) {
  const button = element(doc, 'button', 'question-choice');
  const label = element(doc, 'span', 'question-choice-name', optionTitle(option));
  if (option.recommended) label.append(element(doc, 'span', 'question-recommended', '（推荐）'));
  button.append(label);
  if (option.description) button.append(element(doc, 'span', 'question-description', option.description));
  return button;
}

export function answerText(questions, answers) {
  return questions.map((q, i) => {
    const a = answers[i];
    const selected = a.selected?.map(n => optionTitle(q.options[n])).join('、');
    return (q.header || q.question) + ' · ' + (a.other || selected) + (a.note ? '，' + a.note : '');
  }).join('\n');
}

// One instance per request, retained across streaming updates and tab changes.
// The caller owns delivery and retires the card when the engine retires the request.
export function createQuestionCard(doc, questions, { submit, initial, cancel, onLateError } = {}) {
  const create = (tag, cls, text) => element(doc, tag, cls, text);
  const root = create('section', 'question-card');
  root.setAttribute('aria-label', '待回答的问题');
  const control = (key, text) => {
    const el = create('button', 'question-' + key, text);
    el.dataset.ui = key;
    return el;
  };
  const group = questions.length > 1;
  const fields = questions.map((q, i) => ({
    selected: [...(initial?.[i]?.selected ?? [])],
    text: initial?.[i]?.note ?? initial?.[i]?.other ?? '',
    name: q.header || '问题 ' + (i + 1),
  }));
  const filled = d => d.selected.length > 0 || !!d.text.trim();
  const composeInitially = !!initial || group || questions[0].multiSelect || !questions[0].options.length;
  let index = 0, compose = composeInitially, paused = false, busy = false, enabled = true, retired = false;
  let picks = [];
  const panel = create('div', 'question-panel');
  const steps = create('div', 'question-steps');
  steps.hidden = !group;
  steps.setAttribute('role', 'group');
  steps.setAttribute('aria-label', '切换问题');
  const title = create('p', 'question-title');
  title.setAttribute('aria-live', 'polite');
  const top = create('div', 'question-top');
  const expand = control('expand', '补充或自填');
  const later = control('later', '稍后回答');
  top.append(title, expand, later);
  const choices = create('div', 'question-choices');
  choices.setAttribute('role', 'group');
  const entry = create('div', 'question-entry');
  const input = create('textarea', 'question-text');
  input.rows = 1;
  input.maxLength = 8192;
  input.setAttribute('autocomplete', 'off');
  const send = control('send', '发送');
  const clear = control('clear', '取消选择');
  const back = control('back', cancel ? '取消修改' : '收起输入');
  const write = create('div', 'question-write');
  write.append(input, send);
  const extras = create('div', 'question-extras');
  extras.append(clear, back);
  entry.append(write, extras);
  const failure = create('p', 'question-error');
  failure.setAttribute('role', 'alert');
  const resume = control('resume');
  panel.append(steps, top, choices, entry);
  root.append(panel, resume, failure);
  const focus = el => el?.focus({ preventScroll: true });
  const live = () => enabled && !busy && !retired;
  const tabs = fields.map((f, i) => {
    const button = control('step', f.name);
    button.onclick = () => { if (live() && !paused && i !== index) show(i); };
    steps.append(button);
    return button;
  });

  function update() {
    const q = questions[index], current = fields[index];
    const selected = current.selected.length > 0;
    const missing = fields.findIndex(f => !filled(f));
    const answered = fields.filter(filled).length;
    panel.hidden = paused;
    resume.hidden = !paused;
    resume.textContent = '继续回答 · ' + (group ? '已答 ' + answered + ' / ' + fields.length : current.name);
    expand.hidden = compose || !(q.allowNote || q.allowOther);
    entry.hidden = !compose;
    panel.classList.toggle('question-expanded', compose);
    for (const [i, tab] of tabs.entries()) {
      tab.textContent = fields[i].name + (filled(fields[i]) ? ' · 已答' : '');
      tab.setAttribute('aria-pressed', String(i === index));
    }
    for (const [i, button] of picks.entries()) {
      if (compose) button.setAttribute('aria-pressed', String(current.selected.includes(i)));
      else button.removeAttribute('aria-pressed');
    }
    input.hidden = selected ? !q.allowNote : !q.allowOther;
    input.placeholder = selected ? '补充条件（可选）' : q.options.length ? '自己写，或选完再补充' : '自己回答';
    input.setAttribute('aria-label', current.name + (selected ? '的补充条件' : '的自填答案'));
    clear.hidden = !selected;
    back.hidden = !cancel && (composeInitially || filled(current));
    extras.hidden = clear.hidden && back.hidden;
    send.textContent = busy ? '正在发送' : missing !== -1 && group
      ? (filled(current) && missing < index ? '返回第 ' + (missing + 1) + ' 题' : '下一题')
      : cancel ? '保存' : group ? '提交 ' + fields.length + ' 项' : '发送';
    for (const button of root.querySelectorAll('button')) button.disabled = !live();
    input.disabled = !live();
    send.disabled = !live() || !filled(current);
    root.setAttribute('aria-busy', String(busy));
  }

  function show(i) {
    index = i;
    const q = questions[i];
    title.textContent = q.question;
    choices.setAttribute('aria-label', q.question);
    choices.classList.toggle('question-list', q.options.length > 2);
    choices.hidden = !q.options.length;
    picks = q.options.map((option, position) => {
      const button = choiceButton(doc, option);
      button.onclick = e => {
        if (!live() || paused || index !== i || e.detail > 1) return;
        const current = fields[i];
        if (q.multiSelect) {
          current.selected = current.selected.includes(position)
            ? current.selected.filter(n => n !== position) : [...current.selected, position];
        } else current.selected = [position];
        failure.textContent = '';
        if (!compose) void advance();
        else update();
      };
      return button;
    });
    choices.replaceChildren(...picks);
    input.value = fields[i].text;
    update();
  }

  async function advance() {
    if (!live() || paused || !filled(fields[index])) return;
    const missing = fields.findIndex(f => !filled(f));
    if (missing !== -1) {
      show(missing);
      focus(picks[0] ?? input);
      return;
    }
    const answers = fields.map(({ selected, text }, i) => {
      const id = questions[i].id;
      const note = text.trim();
      return selected.length ? { id, selected: [...selected], ...(note ? { note } : {}) } : { id, other: note };
    });
    busy = true;
    failure.textContent = '';
    update();
    try {
      await submit(answers);
      // A successful submission stays locked until the host removes the request.
    } catch (error) {
      const message = error?.message || '没能发送回答。';
      if (retired) { onLateError?.(message); return; }
      busy = false;
      failure.textContent = message;
      update();
    }
  }

  function pause() {
    if (!live() || paused) return;
    paused = true;
    update();
    focus(resume);
  }
  later.onclick = pause;
  resume.onclick = () => {
    if (!live() || !paused) return;
    paused = false;
    update();
    focus(compose && !input.hidden ? input : picks[0]);
  };
  expand.onclick = () => {
    if (!live() || paused) return;
    compose = true;
    update();
    focus(input);
  };
  clear.onclick = () => {
    if (!live() || paused) return;
    fields[index].selected = [];
    failure.textContent = '';
    update();
    focus(input.hidden ? picks[0] : input);
  };
  back.onclick = () => {
    if (!live() || paused) return;
    if (cancel) { cancel(); return; }
    compose = false;
    update();
    focus(expand);
  };
  input.oninput = () => {
    if (!live() || paused) return;
    fields[index].text = input.value;
    failure.textContent = '';
    update();
  };
  send.onclick = () => { void advance(); };
  root.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229 || paused) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (!e.repeat) pause();
    } else if (e.key === 'Enter' && (e.repeat || (e.target === input && !e.shiftKey))) {
      e.preventDefault(); e.stopPropagation();
      if (!e.repeat) void advance();
    }
  });
  show(0);
  return {
    root,
    enable(value) { if (enabled !== value) { enabled = value; update(); } },
    retire() { retired = true; root.remove(); },
  };
}

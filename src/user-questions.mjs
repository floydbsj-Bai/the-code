// Plain question data only. No transport handles, approval actions or executable previews.
// Responses reference offered options by position, never by client-supplied labels.
const validText = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const unique = values => new Set(values).size === values.length;
const exactKeys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));

function check(ok, message = '问题格式不完整，无法显示。') {
  if (!ok) throw new Error(message);
}

export function readQuestions(format, input) {
  const codex = format === 'codex';
  check(codex || format === 'claude' || format === 'qoder', '不支持这种提问格式。');
  check(Array.isArray(input) && input.length > 0 && input.length <= (codex ? 3 : 4));
  const questions = Array.from(input, (q, i) => {
    check(object(q) && validText(q.question, 4096));
    check(q.isSecret == null || q.isSecret === false, '不在普通问题中接收私密信息。');
    check(q.header == null || typeof q.header === 'string' && q.header.length <= 128);
    const id = codex ? q.id : 'q' + (i + 1);
    check(validText(id, 256));
    check(q.multiSelect == null || typeof q.multiSelect === 'boolean');
    check(q.isOther == null || typeof q.isOther === 'boolean');
    check(!codex || !q.multiSelect);
    const offered = q.options ?? [];
    check(Array.isArray(offered) && offered.length <= (codex ? 12 : 4) && (codex || offered.length >= 2));
    const options = Array.from(offered, option => {
      check(object(option) && validText(option.label, 512));
      const { label, description = '', preview } = option;
      check(typeof description === 'string' && description.length <= 4096);
      check(preview == null || typeof preview === 'string' && preview.length <= 16384);
      // Codex puts "(Recommended)" in the actual wire label. Keep that label
      // verbatim, including whitespace, so the reply matches the offered choice.
      const marker = /(?:\s*[(（]\s*(?:recommended|推荐)\s*[)）])+\s*$/iu;
      const title = label.replace(marker, '').trim();
      const recommended = !!title && (title !== label.trim() || option.recommended === true);
      return Object.freeze({
        label, description, ...(preview ? { preview } : {}),
        ...(recommended ? { recommended: true, displayLabel: title } : {}),
      });
    });
    check(unique(options.map(o => o.label.trim())), '选项重名，无法区分答案。');
    check(unique(options.map(o => (o.displayLabel ?? o.label).trim())), '可见选项重名，无法区分答案。');
    return Object.freeze({
      id, header: q.header ?? '', question: q.question, options: Object.freeze(options),
      multiSelect: q.multiSelect === true,
      allowOther: !codex || !options.length || q.isOther === true,
      allowNote: codex && options.length > 0,
    });
  });
  // AskUserQuestion indexes the result by the entire question, not its short header.
  check(unique(questions.map(q => codex ? q.id : q.question)), '问题标识重复，无法区分答案。');
  return Object.freeze(questions);
}

function answerFor(question, answer) {
  check(exactKeys(answer, ['id', 'selected', 'other', 'note']), '请核对本题的答案。');
  const { selected = [], other = '', note = '' } = answer;
  check(Array.isArray(selected) && selected.length <= question.options.length && unique(selected), '选项无效或重复。');
  check(typeof other === 'string' && typeof note === 'string' && other.length <= 8192 && note.length <= 8192, '补充或自填内容不符合要求。');
  if (!selected.length) {
    check(question.allowOther && other.trim() && !note.trim(), '请回答本题。');
    return { labels: [], other: other.trim() };
  }
  check(!other.trim(), '请在选择现有选项和自行回答之间选一种。');
  check(!note.trim() || question.allowNote, '此接口不支持随选项附加说明，请改为自填答案。');
  check(question.multiSelect || selected.length === 1, '这道题只能选一项。');
  const labels = Array.from(selected, index => {
    check(Number.isSafeInteger(index) && index >= 0 && index < question.options.length, '请选择本题提供的选项。');
    return question.options[index].label;
  });
  return { labels, note: note.trim() };
}

// Encode only complete, deliberately supplied answers. Neither a highlight nor
// an omitted question can become the recommended option by default.
export function encodeAnswers(format, questions, answers) {
  check(Array.isArray(answers) && answers.length === questions.length && answers.every(object), '还有问题没有回答。');
  const byId = new Map(Array.from(answers, a => [a?.id, a]));
  check(byId.size === questions.length, '每道题只能提交一次。');
  const pairs = questions.map(question => {
    const answer = byId.get(question.id);
    check(answer, '这次回答与待答问题不匹配。');
    const { labels, other, note } = answerFor(question, answer);
    if (format === 'codex') {
      // Match the Codex terminal's wire format for free text and attached notes.
      if (other && question.options.length) labels.push('None of the above');
      if (other || note) labels.push('user_note: ' + (other || note));
      return [question.id, { answers: labels }];
    }
    check(format === 'claude' || format === 'qoder', '不支持这种回答格式。');
    check(!note, '此接口不支持随选项附加说明。');
    if (format === 'qoder' && question.multiSelect) {
      check(!labels.some(label => label.includes(', ')), '选项中含多选分隔符，请直接填写答案。');
    }
    const value = other || (format === 'claude' && question.multiSelect ? labels : labels.join(', '));
    return [question.question, value];
  });
  return { answers: Object.fromEntries(pairs) };
}

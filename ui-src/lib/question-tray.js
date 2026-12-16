import { createQuestionCard, answerText } from './question-card.js';

// The transcript shows a local receipt. Never insert it into the model's history,
// autosaved composer text, or activity stream as a second user turn.
export function mountQuestionTray(container, { invoke, getState, accept, report }) {
  const cards = new Map();
  const receipts = [];
  let currentProfile, visible = false, online = false;
  let serial = 0;

  function create(request, profileId) {
    const { token, turnId, threadId, questions } = request;
    const card = createQuestionCard(container.ownerDocument, questions, {
      onLateError: report,
      async submit(answers) {
        const before = getState();
        if (!visible || !online || before?.profileId !== profileId || before.activeThread !== threadId ||
            before.activeTurn !== turnId || !before.userQuestions?.some(q => q.token === token)) {
          throw Error('问题已失效或会话已切换。');
        }
        const last = before.items.at(-1);
        // No shared busy lock. An outstanding request can itself be holding a turn open.
        const next = await invoke('answerQuestions', { token, threadId, answers });
        if (!next?.product) throw Error('回答是否送达尚未确认，请核对当前会话。');
        if (currentProfile === profileId && getState()?.profileId === profileId) {
          receipts.push({
            threadId, after: last && [last.turnId, last.id],
            item: { turnId, id: 'question-reply-' + ++serial, type: 'questionReply', role: 'user',
              text: answerText(questions, answers) },
          });
          if (receipts.length > 48) receipts.shift();
          accept(next);
        }
      },
    });
    return { ...card, threadId, turnId };
  }

  function update(state, options) {
    visible = options.visible;
    online = options.online;
    const reset = state?.profileId !== currentProfile || state?.phase === 'disconnected';
    if (reset) receipts.length = 0;
    currentProfile = state?.profileId;
    const requests = state?.userQuestions ?? [];
    const pending = new Set(requests.map(r => r.token));
    for (const [token, card] of cards) {
      const running = state?.runningThreads?.find(r => r.threadId === card.threadId && r.turnId === card.turnId);
      // A rejected interrupt may restore the very same request. Keep its draft.
      const retained = running && (running.stopping || (card.threadId === state.activeThread
        ? pending.has(token) : state.questionThreads?.includes(card.threadId)));
      if (reset || !retained) {
        card.retire();
        cards.delete(token);
      } else if (!visible || !pending.has(token)) {
        card.enable(false);
        card.root.remove();
      }
    }
    if (visible) for (const request of requests) {
      let card = cards.get(request.token);
      if (!card) {
        card = create(request, currentProfile);
        cards.set(request.token, card);
      }
      card.enable(online && !state.activeTurnStopping);
      if (card.root.parentNode !== container) container.append(card.root);
    }
    container.hidden = !visible || !container.childElementCount;
  }

  function transcript(state) {
    if (state.profileId !== currentProfile || state.phase === 'disconnected') return state.items;
    const replies = receipts.filter(r => r.threadId === state.activeThread);
    if (!replies.length) return state.items;
    const items = [...state.items];
    // Newer receipts sharing one anchor go in last.
    for (const { item, after } of replies.reverse()) {
      const i = after ? items.findIndex(row => row.turnId === after[0] && row.id === after[1]) : -1;
      if (i !== -1) items.splice(i + 1, 0, item);
      else if (state.activeTurn === item.turnId) items.push(item);
    }
    return items;
  }

  return { update, transcript, dispose() {
    visible = false;
    currentProfile = undefined;
    for (const card of cards.values()) card.retire();
    cards.clear();
    receipts.length = 0;
  } };
}

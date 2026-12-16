import { FrozenIcon } from '../components/Icons.jsx';
import { go, pageSignal } from '../store/app-store.js';

// 最左窄轨第 2 枚入口：自主助手 Bot（规划中占位页，后续对接开源 OpenClaw 类本地常驻自主助手）
export function BotPage() {
  const page = pageSignal.value;

  return (
    <section
      id="bot-page"
      class="page-panel bot-placeholder-page"
      aria-labelledby="bot-page-title"
      hidden={page !== 'bot'}
    >
      <div class="bot-placeholder-inner page-enter">
        <div class="bot-placeholder-tile" aria-hidden="true">
          <FrozenIcon name="bot" size={24} />
        </div>

        <h1 id="bot-page-title" class="bot-placeholder-title" tabIndex={-1}>
          自主助手 Bot（规划中）
        </h1>

        <p class="bot-placeholder-desc">
          后续对接开源 OpenClaw 类本地常驻自主助手，支持手机远程下发任务、定时巡检与长期记忆自主执行。
        </p>

        <button
          id="bot-back-conversation"
          type="button"
          class="bot-placeholder-btn"
          onClick={() => go('conversation')}
        >
          返回会话
        </button>
      </div>
    </section>
  );
}

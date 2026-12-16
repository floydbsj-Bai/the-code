/**
 * Zero-maintenance collapsible project continuation header strip.
 * Shows concise branch, latest commit summary, and STATE.md next-step snippet
 * at the top of a conversation, rendering nothing when empty or dismissed.
 * @module ui-src/components/ProjectResumeHeader
 */

import { useEffect, useState } from 'preact/hooks';

/**
 * @typedef {object} ProjectResumeCommit
 * @property {string} [hash] Short commit hash.
 * @property {string} [subject] Commit subject line.
 * @property {string} [relativeTime] Optional relative time label.
 */

/**
 * @typedef {object} ProjectResumeSummaryInput
 * @property {ProjectResumeSummaryInput | null} [summary] Optional wrapped signal state `{ projectId, loading, summary, error }`.
 * @property {string} [branch] Current git branch name.
 * @property {string} [gitBranch] Alias for branch name.
 * @property {string | ProjectResumeCommit | null} [latestCommit] Short latest commit summary or structured commit object.
 * @property {string} [commitSummary] Alias for latest commit summary.
 * @property {string} [lastCommit] Alias for latest commit summary.
 * @property {string} [nextStep] Primary next step snippet from STATE.md.
 * @property {string} [stateSnippet] Alias for STATE.md snippet.
 * @property {string[]} [nextSteps] Optional list of next steps from STATE.md.
 * @property {string} [projectName] Optional display project name.
 * @property {string} [updatedAt] Optional timestamp string.
 */

/**
 * @typedef {object} NormalizedProjectResumeSummary
 * @property {string} key Stable identity key for reset-on-change tracking.
 * @property {string} branch Trimmed branch name.
 * @property {string} commit Single-line latest commit summary.
 * @property {string} nextStep Single-line primary next step.
 * @property {string[]} extraSteps Additional next-step lines for expanded view.
 * @property {string} projectName Optional project name.
 */

/**
 * @typedef {object} ProjectResumeHeaderProps
 * @property {ProjectResumeSummaryInput | null | undefined} [summary] Project continuation context.
 * @property {boolean} [dismissed=false] Externally controlled dismissed state.
 * @property {() => void} [onDismiss] Optional callback when user dismisses the strip.
 * @property {boolean} [defaultExpanded=false] Initial expanded state.
 * @property {string} [id='project-resume-header'] DOM id attribute.
 */

/**
 * Collapse whitespace and newlines into a calm single-line snippet.
 * @param {unknown} value
 * @returns {string}
 */
function cleanLine(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Format a string or structured commit object into a concise single-line summary.
 * @param {string | ProjectResumeCommit | null | undefined} value
 * @returns {string}
 */
function formatCommitSummary(value) {
  if (typeof value === 'string') return cleanLine(value);
  if (!value || typeof value !== 'object') return '';
  const hash = cleanLine(value.hash ?? '');
  const subject = cleanLine(value.subject ?? value.message ?? '');
  const relTime = cleanLine(value.relativeTime ?? '');
  const parts = [hash, subject].filter(Boolean);
  const head = parts.join(' ');
  return relTime && head ? `${head}（${relTime}）` : (head || relTime);
}

/**
 * Normalize loose project resume summary inputs into a concise display model.
 * Accepts either a direct ProjectResumeSummary or a wrapped signal state `{ summary }`.
 * Returns null when no branch, commit, or next-step content exists.
 * @param {ProjectResumeSummaryInput | null | undefined} input
 * @returns {NormalizedProjectResumeSummary | null}
 */
export function normalizeProjectResumeSummary(input) {
  if (!input || typeof input !== 'object') return null;
  const summary = ('summary' in input && input.summary && typeof input.summary === 'object')
    ? input.summary
    : input;
  if (!summary || typeof summary !== 'object') return null;

  const branch = cleanLine(summary.branch ?? summary.gitBranch ?? '');
  const commit = formatCommitSummary(summary.latestCommit)
    || cleanLine(summary.commitSummary ?? summary.lastCommit ?? '');
  const rawSteps = Array.isArray(summary.nextSteps)
    ? summary.nextSteps.map(cleanLine).filter(Boolean)
    : [];
  const nextStep = cleanLine(summary.nextStep ?? summary.stateSnippet ?? '') || rawSteps[0] || '';
  const extraSteps = rawSteps.filter(step => step !== nextStep);
  const projectName = cleanLine(summary.projectName ?? '');

  if (!branch && !commit && !nextStep) return null;

  return {
    key: `${projectName}|${branch}|${commit}|${nextStep}`,
    branch,
    commit,
    nextStep,
    extraSteps,
    projectName,
  };
}

/**
 * Render a minimal collapsible single-row project continuation header strip.
 * @param {ProjectResumeHeaderProps} props
 * @returns {import('preact').VNode | null}
 */
export function ProjectResumeHeader({
  summary = null,
  dismissed = false,
  onDismiss,
  defaultExpanded = false,
  id = 'project-resume-header',
} = {}) {
  const info = normalizeProjectResumeSummary(summary);
  const [expanded, setExpanded] = useState(Boolean(defaultExpanded));
  const [localDismissed, setLocalDismissed] = useState(false);

  useEffect(() => {
    setLocalDismissed(false);
  }, [info?.key]);

  if (dismissed || localDismissed || !info) return null;

  const hasDetails = Boolean(info.commit || info.nextStep || info.extraSteps.length);

  const handleDismiss = () => {
    setLocalDismissed(true);
    onDismiss?.();
  };

  return (
    <div class="project-resume-wrap">
      <aside
        id={id}
        class="project-resume-header"
        aria-label="项目续接摘要"
        data-expanded={expanded ? 'true' : 'false'}
      >
        <div class="project-resume-row">
          <button
            type="button"
            class="project-resume-toggle"
            aria-expanded={String(expanded)}
            onClick={() => { if (hasDetails) setExpanded(prev => !prev); }}
          >
            {info.branch ? (
              <span class="project-resume-branch mono" title={`分支：${info.branch}`}>
                {info.branch}
              </span>
            ) : null}
            {info.commit ? (
              <span class="project-resume-commit truncate" title={info.commit}>
                {info.commit}
              </span>
            ) : null}
            {info.commit && info.nextStep ? (
              <span class="project-resume-sep" aria-hidden="true">·</span>
            ) : null}
            {info.nextStep ? (
              <span class="project-resume-next truncate" title={info.nextStep}>
                下一步：{info.nextStep}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            class="project-resume-dismiss"
            data-resume-action="dismiss"
            aria-label="隐藏项目续接摘要"
            title="隐藏"
            onClick={handleDismiss}
          >
            ×
          </button>
        </div>

        {expanded && hasDetails ? (
          <div class="project-resume-details">
            {info.branch ? (
              <div class="project-resume-detail-row">
                <span class="project-resume-detail-label">当前分支</span>
                <span class="project-resume-detail-value mono">{info.branch}</span>
              </div>
            ) : null}
            {info.commit ? (
              <div class="project-resume-detail-row">
                <span class="project-resume-detail-label">最近提交</span>
                <span class="project-resume-detail-value">{info.commit}</span>
              </div>
            ) : null}
            {info.nextStep ? (
              <div class="project-resume-detail-row">
                <span class="project-resume-detail-label">下一步</span>
                <span class="project-resume-detail-value">{info.nextStep}</span>
              </div>
            ) : null}
            {info.extraSteps.map((step, idx) => (
              <div class="project-resume-detail-row" key={`${idx}-${step}`}>
                <span class="project-resume-detail-label">待办</span>
                <span class="project-resume-detail-value">{step}</span>
              </div>
            ))}
          </div>
        ) : null}
      </aside>
    </div>
  );
}

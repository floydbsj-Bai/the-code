/**
 * Single deterministic finite state machine rules for The Code V3 daemon.
 *
 * Replaces scattered boolean flags, global single-slot `pendingSubmission`,
 * pseudo `'starting'` turn IDs, and the buggy `'waiting'` followup store.
 */

export const ENGINE_STATES = Object.freeze(['cold', 'starting', 'ready', 'draining', 'stopping', 'stopped', 'error']);
export const SESSION_STATES = Object.freeze(['idle', 'starting', 'running', 'waiting_approval', 'waiting_input', 'stopping', 'error']);
export const TURN_STATES = Object.freeze(['starting', 'running', 'waiting_approval', 'waiting_input', 'stopping', 'completed', 'failed', 'interrupted', 'cancelled']);
export const JOB_STATES = Object.freeze(['queued', 'held', 'dispatched', 'completed', 'failed', 'cancelled']);

export const TERMINAL_TURN_STATES = Object.freeze(new Set(['completed', 'failed', 'interrupted', 'cancelled']));
export const TERMINAL_JOB_STATES = Object.freeze(new Set(['completed', 'failed', 'cancelled']));
export const ACTIVE_SESSION_STATES = Object.freeze(new Set(['starting', 'running', 'waiting_approval', 'waiting_input', 'stopping']));

const ENGINE_TRANSITIONS = Object.freeze({
  cold: new Set(['starting', 'stopped']),
  starting: new Set(['ready', 'draining', 'stopping', 'stopped', 'error']),
  ready: new Set(['draining', 'stopping', 'stopped', 'error']),
  draining: new Set(['stopping', 'stopped', 'error']),
  stopping: new Set(['stopped', 'error']),
  stopped: new Set(['cold', 'starting']),
  error: new Set(['cold', 'starting', 'stopping', 'stopped']),
});

const SESSION_TRANSITIONS = Object.freeze({
  idle: new Set(['starting', 'error']),
  starting: new Set(['running', 'waiting_approval', 'waiting_input', 'stopping', 'idle', 'error']),
  running: new Set(['waiting_approval', 'waiting_input', 'stopping', 'idle', 'error']),
  waiting_approval: new Set(['running', 'waiting_input', 'stopping', 'idle', 'error']),
  waiting_input: new Set(['running', 'waiting_approval', 'stopping', 'idle', 'error']),
  stopping: new Set(['idle', 'error']),
  error: new Set(['idle', 'starting']),
});

const TURN_TRANSITIONS = Object.freeze({
  starting: new Set(['running', 'waiting_approval', 'waiting_input', 'stopping', 'completed', 'failed', 'interrupted', 'cancelled']),
  running: new Set(['waiting_approval', 'waiting_input', 'stopping', 'completed', 'failed', 'interrupted', 'cancelled']),
  waiting_approval: new Set(['running', 'waiting_input', 'stopping', 'completed', 'failed', 'interrupted', 'cancelled']),
  waiting_input: new Set(['running', 'waiting_approval', 'stopping', 'completed', 'failed', 'interrupted', 'cancelled']),
  stopping: new Set(['interrupted', 'cancelled', 'completed', 'failed']),
  completed: new Set(),
  failed: new Set(),
  interrupted: new Set(),
  cancelled: new Set(),
});

const JOB_TRANSITIONS = Object.freeze({
  queued: new Set(['held', 'dispatched', 'cancelled']),
  held: new Set(['queued', 'dispatched', 'cancelled']),
  dispatched: new Set(['completed', 'failed', 'cancelled']),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
});

/**
 * Validate and perform a state transition on any of the 4 V3 state machines.
 * @param {'engine' | 'session' | 'turn' | 'job'} domain
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
export function transitionState(domain, from, to) {
  if (from === to) return to;
  const table = {
    engine: ENGINE_TRANSITIONS,
    session: SESSION_TRANSITIONS,
    turn: TURN_TRANSITIONS,
    job: JOB_TRANSITIONS,
  }[domain];
  if (!table) throw new Error(`未知状态机领域：${domain}`);
  const allowed = table[from];
  if (!allowed || !allowed.has(to)) {
    throw new Error(`非法状态流转（${domain}）：${from} -> ${to}`);
  }
  return to;
}

/**
 * Guard against late resurrection: once a turn enters `'stopping'` or has `cancelRequested=true`,
 * it may ONLY move to a terminal state (`interrupted`/`cancelled`/`completed`/`failed`),
 * never back to `'running'`.
 * @param {{ status: string, cancelRequested: boolean }} turn
 * @param {string} nextStatus
 * @returns {string}
 */
export function transitionTurnSafe(turn, nextStatus) {
  if (TERMINAL_TURN_STATES.has(turn.status)) {
    return turn.status;
  }
  if (turn.cancelRequested && !TERMINAL_TURN_STATES.has(nextStatus) && nextStatus !== 'stopping') {
    // Late engine `turn/started` or delta must NEVER resurrect a stopping turn!
    return turn.status;
  }
  return transitionState('turn', turn.status, nextStatus);
}

/**
 * Determine whether a session is busy with an active turn.
 * @param {string} sessionStatus
 * @returns {boolean}
 */
export function isSessionBusy(sessionStatus) {
  return ACTIVE_SESSION_STATES.has(sessionStatus);
}

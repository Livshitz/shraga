import { spawn } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, resolve, isAbsolute } from 'node:path';
import { DATA_DIR } from '../paths.ts';
import { capShellPrefix } from '../compute-cap.ts';
import { streamChat, type PermissionHandler } from '../claude.ts';
import { fromInternal } from '../security/principal.ts';
import { getMcpConfig } from '../mcp.ts';
import { appendMessage, isShuttingDown, markInterrupted, createScheduledSession, updateScheduledSessionStatus, setRunStatus, registerLivePartial, unregisterLivePartial, writePartial, clearPartial, acquireSessionLock, releaseSessionLock, type ConvBlock } from '../sessions.ts';
import type { Schedule, ScheduleRunSummary } from './types.ts';
import { updateRunLockPid, clearRunningMarker, jobExitFile, loadSchedules } from './storage.ts';
import { readOutcome, clearOutcome, pendingDeadline, outcomePrompt, MAX_PENDING_MS } from './outcome.ts';
import { addUnread } from '../unread.ts';
import { splitDirectiveGroups } from '../directives.ts';

/** The prompt a `prompt` task runs, from wherever it is stored. Its leading `[…]` directive is the
 *  task's runtime selection — there is no separate stored pin.
 *  With a `promptFile`, `prompt` is a PREFIX rather than dead text: the directive has to live
 *  somewhere the editor can rewrite, and that must not be someone's workspace file. */
function taskPromptText(task: { prompt?: string; promptFile?: string }): string {
  if (!task.promptFile) return task.prompt ?? '';
  const body = readFileSync(resolvePromptFile(task.promptFile), 'utf-8').trim();
  return task.prompt ? `${task.prompt.trim()} ${body}` : body;
}

export interface RunContext {
  sessionId: string;
  abortController: AbortController;
}

function emitAbortMessage(sessionId: string, onEvent: (ev: object) => void): void {
  appendMessage(sessionId, {
    id: crypto.randomUUID(),
    role: 'assistant',
    blocks: [{ type: 'text', text: '⛔ Run aborted by user.' }],
  });
  onEvent({ type: 'session_messages_changed', sessionId });
}

/**
 * Execute one fire of a schedule. Creates a real session, streams the agent,
 * persists conversation blocks to JSONL, returns a run summary.
 *
 * For bash tasks: synthesizes an agent prompt and auto-approves ONLY the exact
 * Bash invocation matching `task.command`. Other tools fall through to deny —
 * the model can't silently expand scope.
 */
export interface ResumeOptions {
  /** Existing scheduler session to resume in-place (no new session is created). */
  sessionId: string;
  /** Prompt to feed the agent to continue (e.g. "continue from where you left off"). */
  prompt: string;
  /** How many step-limit continuations already ran in this window (auto-continue bookkeeping). */
  continuation?: number;
}

/** A scheduled run that exhausts its step budget mid-work is continued in place, this many times,
 *  instead of being recorded as done. Each continuation is a fresh turn with its own budget and
 *  deadline, so the worst case stays bounded. */
export const MAX_STEP_CONTINUATIONS = 3;
const CONTINUE_PROMPT = 'You hit the step limit for one turn. Continue exactly where you left off and finish the run; do not redo finished steps.';

/** The event that fired an `event`-trigger schedule. Injected into the run so the
 *  agent (prompt task) or the spawned process (job task) can see what happened. */
export interface EventContext {
  source: string;
  payload: unknown;
}

/** Render an event as a prompt block (prompt tasks). Payload is capped so a large
 *  webhook body can't blow the context window. */
/**
 * Resolve a schedule's `promptFile` independently of process.cwd().
 *
 * Reading it CWD-relative only worked when the server happened to be launched from the app root;
 * a deployment with a different WorkingDirectory made every relative promptFile throw ENOENT and
 * silently kill the run. Anchors, in order:
 *   1. dirname(DATA_DIR) — the app root. Values written by this app are app-root-relative and
 *      ALREADY include the data dir (e.g. "data/workspace/x.md"). Same convention as job cwd.
 *   2. DATA_DIR — the intuitive data-dir-relative form (e.g. "workspace/x.md").
 * Absolute paths pass through. If neither exists, return the app-root path so the ENOENT names it.
 */
export function resolvePromptFile(p: string): string {
  if (isAbsolute(p)) return p;
  const rootAnchored = resolve(dirname(DATA_DIR), p);
  if (existsSync(rootAnchored)) return rootAnchored;
  const dataAnchored = resolve(DATA_DIR, p);
  return existsSync(dataAnchored) ? dataAnchored : rootAnchored;
}

/**
 * Bounded retry for transient engine failures on a prompt run.
 *
 * A cold-open race in the engine (observed: `database is locked` from @cursor/sdk, and an
 * unreachable ANTHROPIC_BASE_URL) can kill a run in ~600ms having produced NOTHING — no first
 * token, no tool call, no side effect. One blip then costs the whole day's run. The race window is
 * milliseconds, so these delays are deliberately short: this is a blip retry, not an outage retry.
 * Each delay is jittered (×0.5–1.5) so concurrent schedules don't retry in lockstep.
 */
const RETRY_BACKOFF_MS = [500, 2_000];
const MAX_ATTEMPTS = RETRY_BACKOFF_MS.length + 1;

/** Resolves after `ms`, or immediately on abort — a cancelled run must not sit out its backoff
 *  holding the session lock and the running marker. */
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

/** Hard ceiling on one scheduled run's agent turn (all retry attempts together). Generous on purpose:
 *  it exists to end a run that went silent, not to police slow ones. `SCHEDULER_MAX_TURN_MS` overrides. */
export const DEFAULT_MAX_TURN_MS = 3 * 60 * 60_000;
const maxTurnMs = (): number => Number(process.env.SCHEDULER_MAX_TURN_MS) || DEFAULT_MAX_TURN_MS;

/** How often a `pending` run is re-checked while it waits for its terminal declaration. `SCHEDULER_OUTCOME_POLL_MS` overrides. */
const outcomePollMs = (): number => Number(process.env.SCHEDULER_OUTCOME_POLL_MS) || 10_000;

/**
 * Resolve what the run itself declared, once its turn has ended.
 *
 * Returns null when the run declared nothing — that is the legacy path and stays exactly as it was
 * (turn returned ⇒ ok). A `pending` declaration keeps the run open until a terminal one lands; each
 * fresh `pending` extends the wait (leg 2 re-declaring after leg 1 finished), bounded absolutely by
 * MAX_PENDING_MS from the first one so an agent cannot extend forever. Silence past the deadline is
 * a FAILURE — that is the whole point: a run that never came back must alert, not read as success.
 */
/**
 * The schedule's CURRENT next fire time, read live from disk each time it is needed.
 *
 * Deliberately not the caller's snapshot: `fireDue()` starts the run in its first loop and only
 * advances `nextRun` in its second, and `startRun` deep-copies the schedule BEFORE that advance —
 * so the snapshot this run was handed still carries the window it is running FOR (already in the
 * past), which would make the ceiling below `Infinity` and inert. The engine persists the advanced
 * value (`saveSchedules` at the end of `fireDue`), so disk is the source of truth here. Reading it
 * per poll also picks up an edit made while the run waits.
 */
function liveNextWindow(scheduleId: string): number | undefined {
  try { return loadSchedules().find((s) => s.id === scheduleId)?.nextRun; }
  catch { return undefined; }
}

async function resolveDeclaredOutcome(
  sessionId: string,
  ac: AbortController,
  /** Schedule whose next window caps the wait — looked up live, never from the run's snapshot. */
  scheduleId: string,
): Promise<{ status: Exclude<ScheduleRunSummary['status'], 'running'>; error?: string } | null> {
  let declared = readOutcome(sessionId);
  if (!declared) return null;
  // Waiting happens INSIDE the run promise, and engine.startRun only does `state.running.delete()`
  // when that promise settles — so a pending run keeps its schedule marked running, and the next
  // fire of the same schedule is QUEUED behind it rather than run on time. Verified in
  // engine.ts (`state.running.delete` sits in `.finally`, and `fire()` queues when `state.running`
  // has the id). For a 3×-daily schedule a multi-hour pending wait would therefore eat the next
  // slot. So the wait ends at the next window at the latest: the run is then recorded as failed
  // (the notifier fires) and the new window starts clean and on time.
  const windowStop = (): number => {
    const next = liveNextWindow(scheduleId);
    return next && next > Date.now() ? next - 60_000 : Infinity;
  };
  const absoluteStop = Date.now() + MAX_PENDING_MS;
  // Each distinct declaration is resolved once, when first seen: a re-declared `pending` extends
  // the wait, but re-reading the same one must not keep moving its deadline.
  let seen = '';
  let declaredDeadline = 0;
  while (declared?.status === 'pending' && !ac.signal.aborted) {
    const key = JSON.stringify(declared);
    if (key !== seen) {
      seen = key;
      const r = pendingDeadline(declared, Date.now());
      declaredDeadline = r.deadline;
      if (r.pastDeadline) console.warn(`[scheduler] ${sessionId} declared pending with a deadline already in the past (${String(declared.deadline)}); using the default window instead`);
    }
    const stop = windowStop();
    const deadline = Math.min(declaredDeadline, absoluteStop, stop);
    if (Date.now() >= deadline) {
      const why = deadline === stop ? 'its next scheduled window arrived first' : `deadline ${new Date(deadline).toISOString()}`;
      return { status: 'error', error: `Run declared itself still in flight and never reported a terminal outcome (${why}).` };
    }
    await sleep(Math.min(outcomePollMs(), deadline - Date.now()), ac.signal);
    declared = readOutcome(sessionId);
  }
  if (ac.signal.aborted) return { status: 'aborted' };
  if (!declared) return { status: 'error', error: 'Run outcome declaration disappeared before it reported a terminal state.' };
  return declared.status === 'error'
    ? { status: 'error', error: declared.error ? `Run reported failure: ${declared.error}` : 'Run reported failure with no detail.' }
    : { status: 'ok' };
}

function formatEventBlock(e: EventContext): string {
  let body: string;
  try { body = JSON.stringify(e.payload, null, 2); } catch { body = String(e.payload); }
  if (body.length > 8000) body = `${body.slice(0, 8000)}\n…(truncated)`;
  return `An external event triggered this automation.\nSource: ${e.source}\nEvent data:\n\`\`\`json\n${body}\n\`\`\``;
}

/** Prefix of every session id a scheduled run mints — the marker that a session belongs to the scheduler. */
export const SCHEDULED_SESSION_PREFIX = 'sched-';
export const isScheduledSession = (sessionId: string): boolean => sessionId.startsWith(SCHEDULED_SESSION_PREFIX);

export async function runSchedule(
  schedule: Schedule,
  onEvent: (ev: object) => void,
  registerRun: (sid: string, ac: AbortController) => void,
  override?: string,
  resume?: ResumeOptions,
  eventCtx?: EventContext,
): Promise<ScheduleRunSummary> {
  const now = Date.now();
  // Resume reuses the interrupted run's session (same convo) instead of spawning a new one.
  const sessionId = resume ? resume.sessionId : `${SCHEDULED_SESSION_PREFIX}${schedule.id}-${now}`;
  const abortController = new AbortController();
  registerRun(sessionId, abortController);

  const title = `⏰ ${schedule.name}`;
  // On resume the session already exists in the store — don't recreate it.
  if (!resume) createScheduledSession(sessionId, schedule.id, title, schedule.createdBy, schedule.scope);
  acquireSessionLock(sessionId, 'scheduler', abortController);
  setRunStatus(sessionId, 'running', 'scheduler');
  onEvent({ type: 'session_busy', sessionId, busy: true });
  // The run lock (running marker) is acquired by the engine BEFORE this point — see
  // engine.startRun. Writing it here too would let a direct runSchedule() call bypass the lock.

  const task = schedule.task;
  if (task.kind === 'job') {
    return await runJobSchedule(schedule, sessionId, abortController, onEvent, eventCtx, !!resume).finally(() => {
      if (releaseSessionLock(sessionId, abortController)) {
        setRunStatus(sessionId, 'idle');
        onEvent({ type: 'session_busy', sessionId, busy: false });
      }
    });
  }

  let prompt: string;
  if (resume) {
    // The original task prompt is already in the conversation from the interrupted run — but a
    // resume prompt is a fresh "continue where you left off" string, not the saved original, so the
    // task's own leading `[engine:…,model:…]` directive has to be carried onto it. Without that the
    // resumed turn runs on the global default: a different engine, and a different vendor's bill.
    prompt = resume.prompt;
    const groups = task.kind === 'prompt' ? splitDirectiveGroups(taskPromptText(task), { strict: true }).groups : [];
    const raw = groups.filter(Boolean).join(',');
    if (raw) prompt = `[${raw}] ${prompt}`;
  } else if (task.kind === 'bash') {
    const cmd = override || task.command;
    prompt = `Run exactly this bash command and report the result concisely:\n\n\`\`\`bash\n${cmd}\n\`\`\``;
  } else {
    let base = taskPromptText(task);
    if (override) base = `${base}\n\n---\nAdditional instructions for this run:\n${override}`;
    if (eventCtx) base = `${base}\n\n---\n${formatEventBlock(eventCtx)}`;
    prompt = base;
  }
  // Tell the run how to report its own truthful outcome (scheduler/outcome.ts). Prompt tasks only:
  // a `bash` task's permission handler allows nothing but the task's own command, so such a run
  // could not write the file even if it wanted to — its exit code is already the truth there.
  if ((task.kind ?? 'prompt') === 'prompt') {
    // Cleared on RESUME too: a resume reuses the interrupted run's session id, so a declaration left
    // by the attempt that crashed would be adopted as this attempt's verdict. The contract is
    // re-stated for the same reason — the resumed turn must be able to declare for itself.
    clearOutcome(sessionId);
    prompt = `${prompt}\n\n---\n${outcomePrompt(sessionId)}`;
  }

  // Save the synthesized user prompt to the conversation (skip on resume — task prompt already persisted).
  if (!resume) {
    appendMessage(sessionId, {
      id: crypto.randomUUID(),
      role: 'user',
      blocks: [{ type: 'text', text: prompt }],
      channel: 'scheduler',
    });
  }

  // Scoped permission handler for bash runs
  const allowedCmd = task.kind === 'bash' ? (override || task.command) : null;
  const onPermissionRequest: PermissionHandler | undefined = task.kind === 'bash'
    ? async (_id, tool, input) => {
        if (tool === 'Bash' && typeof (input as any).command === 'string' && (input as any).command === allowedCmd) {
          return { allow: true };
        }
        return { allow: false };
      }
    : async () => ({ allow: true }); // prompt tasks: fully trusted scheduled run

  const mcpServers = getMcpConfig(schedule.createdBy.uid);

  let assistantText = '';
  // Thinking is real, billed model output but lands in no block (we don't persist it), so it needs
  // its own flag to suppress retry — see the side-effect boundary below.
  let producedThinking = false;
  const assistantBlocks: ConvBlock[] = [];
  const collectPartialBlocks = () => [
    ...assistantBlocks,
    ...(assistantText ? [{ type: 'text' as const, text: assistantText }] : []),
  ];
  registerLivePartial(sessionId, collectPartialBlocks);
  const partialInterval = setInterval(() => {
    const blocks = collectPartialBlocks();
    if (blocks.length) writePartial(sessionId, blocks);
  }, 5_000);
  const flush = () => {
    clearInterval(partialInterval);
    unregisterLivePartial(sessionId);
    clearPartial(sessionId);
    if (assistantText) assistantBlocks.push({ type: 'text', text: assistantText });
    if (assistantBlocks.length === 0) return;
    appendMessage(sessionId, { id: crypto.randomUUID(), role: 'assistant', blocks: assistantBlocks });
  };

  let status: ScheduleRunSummary['status'] = 'ok';
  let error: string | undefined;
  let sideEffectFree = false;
  let lastStopReason: string | undefined;

  // A `bash` task is not exec'd — it's handed to the agent as a prompt, so the command's exit code
  // reaches nobody: the agent reports the failure in prose, its own turn succeeds, the run is stored
  // `ok`, and the failure notifier never fires. Track the tool_result of the task's OWN Bash call and
  // fail the run with it, so a broken scheduled script alerts like a `job` does.
  // Correlation is by toolUseId, decided at tool_result time: `tool_use` is yielded at
  // content_block_start, when the input is still EMPTY (it streams in afterwards as `tool_use_input`),
  // so matching the command there matches nothing.
  const toolUses = new Map<string, { tool: string; input: unknown }>();
  let bashFailure: string | undefined;

  onEvent({ type: 'schedule:run_started', scheduleId: schedule.id, sessionId, at: now });

  // Watchdog for the turn itself. The `pending` outcome wait is bounded (outcome.ts), but the turn
  // was not: a stream that went silent held the run "running" indefinitely (4.5h on 2026-11-16).
  const turnLimitMs = maxTurnMs();
  let turnTimedOut = false;
  const turnDeadline = setTimeout(() => {
    turnTimedOut = true;
    console.error(`[scheduler] ${schedule.id} exceeded its turn deadline (${turnLimitMs}ms) — aborting ${sessionId}`);
    abortController.abort(new Error('scheduled run turn deadline exceeded'));
  }, turnLimitMs);

  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      status = 'ok';
      error = undefined;
      bashFailure = undefined;
      toolUses.clear();
      try {
        for await (const ev of streamChat({
          // No human at run time: the creator's identity, marked internal (re-resolved per run).
          principal: fromInternal({ uid: schedule.createdBy.uid, email: schedule.createdBy.email, lane: 'scheduler' }),
          prompt,
          sessionId,
          uid: schedule.createdBy.uid,
          userEmail: schedule.createdBy.email,
          userName: schedule.createdBy.email.split('@')[0],
          mcpServers,
          abortController,
          onPermissionRequest,
          foregroundBashCommand: allowedCmd ?? undefined,
          scheduled: true,
        })) {
          onEvent({ type: 'session_stream', sessionId, event: ev });
          if (ev.type === 'text_delta') {
            assistantText += ev.text;
          } else if (ev.type === 'tool_use') {
            if (assistantText) { assistantBlocks.push({ type: 'text', text: assistantText }); assistantText = ''; }
            assistantBlocks.push({ type: 'tool_use', tool: ev.tool, toolUseId: ev.toolUseId, input: ev.input });
            toolUses.set(ev.toolUseId, { tool: ev.tool, input: ev.input });
          } else if (ev.type === 'tool_use_input') {
            // The tool's real input arrives here, after the block opened — keep both the persisted
            // block and the correlation map in sync, else the transcript shows an empty `{}` call.
            const entry = toolUses.get(ev.toolUseId);
            if (entry) entry.input = ev.input;
            const block = assistantBlocks.find((b) => b.type === 'tool_use' && b.toolUseId === ev.toolUseId) as any;
            if (block) block.input = ev.input;
          } else if (ev.type === 'thinking_delta') {
            producedThinking = true;
          } else if (ev.type === 'tool_result') {
            assistantBlocks.push({ type: 'tool_result', toolUseId: ev.toolUseId, output: ev.output });
            const use = toolUses.get(ev.toolUseId);
            // LAST result wins, failures and successes alike. A latched first failure survived the
            // agent's own successful retry of the same command, so a run that ended green was
            // reported as a failed schedule and paged a human about a healthy check.
            if (allowedCmd && use?.tool === 'Bash' && (use.input as any)?.command === allowedCmd) {
              bashFailure = ev.isError ? ev.output : undefined;
            }
          } else if (ev.type === 'done') {
            lastStopReason = ev.stopReason;
            break;
          } else if (ev.type === 'error') {
            status = abortController.signal.aborted ? 'aborted' : 'error';
            error = ev.message;
            break;
          }
        }
      } catch (err: any) {
        if (abortController.signal.aborted) {
          status = 'aborted';
        } else {
          status = 'error';
          error = err?.message ?? String(err);
        }
      }

      // The agent turn can succeed while the command it was asked to run failed — that's the run failing.
      if (status === 'ok' && bashFailure) {
        status = 'error';
        error = `Scheduled command failed:\n${bashFailure.slice(0, 4000)}`;
      }

      if (status !== 'error') break;

      // The side-effect boundary. This is NOT an exact `ttft=-1` test — the engine emits events we
      // don't track (model_resolved, stats) — it is the weaker but sufficient guarantee we actually
      // need: if all three are empty, no side effect can have occurred, so re-running can't
      // double-apply one (a posted DM, a written file). That holds because `tool_use` is yielded at
      // content_block_start, BEFORE the tool executes — any tool that ran is always preceded by a
      // `tool_use` already in `assistantBlocks`. `assistantText`/`producedThinking` additionally
      // stop us re-billing a long model call that genuinely started producing before dying.
      // Deliberately NOT counted: `model_resolved` and `stats` fire at spawn/on a timer before any
      // generation — counting them would disable retry for the exact incident this exists for.
      // `tool_use_input`, `tool_result_image`, `permission_request` and `question_request` need no
      // separate flag: each is necessarily preceded by the `tool_use` that already set the boundary.
      const producedOutput = assistantBlocks.length > 0 || assistantText.length > 0 || producedThinking;
      // Carry the boundary out to the summary. The in-process ladder is tuned for a flaky engine
      // (sub-second backoff); an outage measured in hours outlives it, and the engine needs to know
      // whether the window is still safely replayable once this run gives up.
      sideEffectFree = !producedOutput;
      if (producedOutput || abortController.signal.aborted || attempt >= MAX_ATTEMPTS) {
        // Nobody watches stderr on a scheduled run — record the failure in the transcript.
        if (assistantText) { assistantBlocks.push({ type: 'text', text: assistantText }); assistantText = ''; }
        assistantBlocks.push({ type: 'error', text: error ?? 'Unknown error' });
        console.error(`[scheduler] run error for ${schedule.id} (attempt ${attempt}/${MAX_ATTEMPTS}):`, error);
        break;
      }

      // Retries stay visible: a silent one would hide that the upstream engine is flaky.
      const delay = Math.round(RETRY_BACKOFF_MS[attempt - 1]! * (0.5 + Math.random()));
      console.warn(`[scheduler] attempt ${attempt}/${MAX_ATTEMPTS} for ${schedule.id} failed before any output, retrying in ${delay}ms:`, error);
      appendMessage(sessionId, {
        id: crypto.randomUUID(),
        role: 'assistant',
        blocks: [{ type: 'text', text: `⚠️ Attempt ${attempt}/${MAX_ATTEMPTS} failed before producing any output — retrying in ${delay}ms.\n\n\`${error}\`` }],
      });
      onEvent({ type: 'session_messages_changed', sessionId });
      await sleep(delay, abortController.signal);
      // Cancelling during the backoff is a user cancel, not a failure — don't spawn attempt N+1.
      if (abortController.signal.aborted) { status = 'aborted'; error = undefined; break; }
    }
    // A deadline abort is a failure that must alert, not a user cancel.
    if (turnTimedOut) {
      status = 'error';
      error = `Run exceeded its ${Math.round(turnLimitMs / 60_000)}-minute turn deadline and was stopped.`;
      assistantBlocks.push({ type: 'error', text: error });
    }
  } finally {
    clearTimeout(turnDeadline);
    flush();
    // Run reached a terminal state in-process — drop the running marker (a crash leaves it
    // behind on purpose; catch-up's isProcessAlive guard then handles the dead pid).
    clearRunningMarker(schedule.id);
    if (status === 'aborted') emitAbortMessage(sessionId, onEvent);
    if (releaseSessionLock(sessionId, abortController)) {
      setRunStatus(sessionId, 'idle');
      onEvent({ type: 'session_busy', sessionId, busy: false });
    }
    updateScheduledSessionStatus(sessionId, status);
  }

  // Out of steps mid-work, with no verdict declared: continue in place instead of recording a
  // half-done run as `ok` (or letting the model give up). Same session, same window.
  const continuation = resume?.continuation ?? 0;
  if (status === 'ok' && lastStopReason === 'max_turns_reached' && (task.kind ?? 'prompt') === 'prompt'
      && !readOutcome(sessionId) && continuation < MAX_STEP_CONTINUATIONS) {
    console.warn(`[scheduler] ${schedule.id} hit the step limit — continuing in place (${continuation + 1}/${MAX_STEP_CONTINUATIONS})`);
    appendMessage(sessionId, { id: crypto.randomUUID(), role: 'user', blocks: [{ type: 'text', text: CONTINUE_PROMPT }], channel: 'scheduler' });
    const next = await runSchedule(schedule, onEvent, registerRun, undefined, { sessionId, prompt: CONTINUE_PROMPT, continuation: continuation + 1 }, eventCtx);
    return { ...next, at: now };
  }

  // The run's OWN verdict beats "the turn returned" — see scheduler/outcome.ts. Deliberately after
  // the finally: the session lock is released by now, so a run that declared `pending` can be closed
  // by a later turn in this session (a background job's wake, a follow-up message) while we wait.
  if (status === 'ok' && (task.kind ?? 'prompt') === 'prompt') {
    const declared = await resolveDeclaredOutcome(sessionId, abortController, schedule.id);
    if (declared) {
      status = declared.status;
      error = declared.error;
      updateScheduledSessionStatus(sessionId, status);
      if (status !== 'ok') {
        appendMessage(sessionId, {
          id: crypto.randomUUID(),
          role: 'assistant',
          blocks: [{ type: 'error', text: error ?? `Run reported status ${status}` }],
        });
        onEvent({ type: 'session_messages_changed', sessionId });
      }
    }
    clearOutcome(sessionId);
  }

  const preview = assistantText.slice(0, 120) || (status === 'ok' ? 'Schedule completed' : `Schedule ${status}`);
  addUnread(schedule.createdBy.uid, sessionId, preview, 'schedule', schedule.name);

  const summary: ScheduleRunSummary = { at: now, sessionId, status, error, sideEffectFree: status === 'error' ? sideEffectFree : undefined };
  onEvent({ type: 'schedule:run_finished', scheduleId: schedule.id, sessionId, summary });
  return summary;
}

async function runJobSchedule(
  schedule: Schedule,
  sessionId: string,
  abortController: AbortController,
  onEvent: (ev: object) => void,
  eventCtx?: EventContext,
  resumed = false,
): Promise<ScheduleRunSummary> {
  const now = Date.now();
  const task = schedule.task;
  if (task.kind !== 'job') throw new Error(`Expected job task for schedule ${schedule.id}`);
  const command = task.command;
  appendMessage(sessionId, {
    id: crypto.randomUUID(),
    role: 'user',
    blocks: [{ type: 'text', text: `${resumed ? 'Run again, because a restart cut it off' : 'Run'}: \`${task.command}\`` }],
  });
  onEvent({ type: 'schedule:run_started', scheduleId: schedule.id, sessionId, at: now });

  let output = '';
  const prefix = `\`$ ${command}\`\n\n\`\`\`\n`;
  const collectPartial = () => [{ type: 'text' as const, text: `⏳ Running…\n\n${prefix}${output}\`\`\`` }];
  registerLivePartial(sessionId, collectPartial);
  const partialInterval = setInterval(() => {
    if (output) {
      writePartial(sessionId, collectPartial());
      onEvent({ type: 'session_messages_changed', sessionId });
    }
  }, 2_000);

  let status: ScheduleRunSummary['status'] = 'ok';
  let error: string | undefined;
  // Event-fired jobs see the payload as SHRAGA_EVENT (JSON) — isolated to this spawn, never the
  // command string. Also written as the legacy UNCLAW_EVENT for jobs already reading that name.
  // SHRAGA_RESUMED: a restart cut off this very run, so a script that must not do something twice can check first.
  const extraEnv = eventCtx || resumed
    ? { ...(eventCtx && { SHRAGA_EVENT: JSON.stringify(eventCtx), UNCLAW_EVENT: JSON.stringify(eventCtx) }), ...(resumed && { SHRAGA_RESUMED: '1' }) }
    : undefined;
  try {
    await runCommandWithMarker(command, abortController, schedule.id, (chunk) => { output += chunk; }, extraEnv, task.memoryMax);
    appendMessage(sessionId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      blocks: [{ type: 'text', text: `✅ Job completed successfully.\n\n${prefix}${output.trim() || '(no output)'}\n\`\`\`` }],
    });
  } catch (err: any) {
    // A job killed by a SIGNAL was INTERRUPTED, not failed — the usual cause is systemd stopping the
    // service (a deploy/restart), which SIGTERMs the whole cgroup including in-flight job children.
    // Reporting that as `error` fires the failure notifier with an alert nobody can act on, whose
    // "error" is just the job's own progress output (the process never got to throw anything).
    // `aborted` is the existing status for "ended without failing" and the notifier ignores it.
    const killed = typeof err?.signal === 'string';
    // By our own shutdown: then it is not over but interrupted, and recovery starts it again (turn-cutoff.ts).
    if (killed && isShuttingDown() && !abortController.signal.aborted) {
      markInterrupted(sessionId);
      await new Promise<never>(() => {});
    }
    status = abortController.signal.aborted || killed ? 'aborted' : 'error';
    error = err?.message ?? String(err);
    appendMessage(sessionId, {
      id: crypto.randomUUID(),
      role: 'assistant',
      blocks: [{ type: 'text', text: `${killed ? '⏹️ Job interrupted' : '❌ Job failed'}.\n\n${prefix}${error}\n\`\`\`` }],
    });
    console[killed ? 'warn' : 'error'](`[scheduler] job run ${killed ? 'interrupted' : 'error'} for ${schedule.id}:`, error);
  } finally {
    clearInterval(partialInterval);
    unregisterLivePartial(sessionId);
    clearPartial(sessionId);
    clearRunningMarker(schedule.id);
    if (status === 'aborted') emitAbortMessage(sessionId, onEvent);
    updateScheduledSessionStatus(sessionId, status);
    onEvent({ type: 'session_messages_changed', sessionId });
  }

  const jobPreview = status === 'ok' ? 'Job completed successfully' : `Job ${status}`;
  addUnread(schedule.createdBy.uid, sessionId, jobPreview, 'schedule', schedule.name);

  const summary: ScheduleRunSummary = { at: now, sessionId, status, error };
  onEvent({ type: 'schedule:run_finished', scheduleId: schedule.id, sessionId, summary });
  return summary;
}


function runCommandWithMarker(command: string, abortController: AbortController, scheduleId: string, onChunk?: (chunk: string) => void, extraEnv?: Record<string, string>, memoryMax?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // In a subshell, so that an `exit` in the command does not skip the line that records it.
    const exitFile = jobExitFile(scheduleId);
    mkdirSync(dirname(exitFile), { recursive: true });
    rmSync(exitFile, { force: true });
    const child = spawn(`${capShellPrefix(memoryMax)}(\n${command}\n)\ncode=$?; echo $code > '${exitFile}'; exit $code`, {
      // Anchor job cwd to the dir CONTAINING the data dir, not the server's launch dir. Builtin +
      // user job commands are cwd-relative (`bun run data/scripts/X.ts`), so they must resolve
      // against DATA_DIR regardless of where/how the server was started. `process.cwd()` only worked
      // by coincidence when the process was launched from dirname(DATA_DIR); a deploy that sets a
      // different WorkingDirectory (e.g. running the app against a data dir at a different mount, like /some/data-dir) then
      // silently broke every data/ path. dirname(DATA_DIR) makes it launch-dir-independent.
      cwd: dirname(DATA_DIR),
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // a process group of its own, so that stopping it reaches the command and not only the shell around it
    });

    // Re-point the held lock at the child: the job outlives nothing here, but if the server dies
    // the child may still be alive, and a live pid must keep the schedule locked.
    if (child.pid) updateRunLockPid(scheduleId, child.pid);

    let output = '';
    const handleData = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      onChunk?.(text);
    };
    child.stdout?.on('data', handleData);
    child.stderr?.on('data', handleData);

    abortController.signal.addEventListener('abort', () => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* it has just ended */ } }, { once: true });
    child.on('error', reject);
    child.on('close', (code, ownSignal) => {
      const trimmed = output.trim();
      // The shell reports a command that a signal ended as 128 + its number.
      const signal = ownSignal ?? Object.entries(constants.signals).find(([, n]) => code === 128 + n)?.[0];
      if (code === 0) return resolve(trimmed);
      // Always state HOW it ended. The old form used the command's own output as the message whenever
      // it had produced any, so a killed job reported its progress logs as "the error" and the actual
      // cause (exit code / signal) was lost — the failure was captured, but not why.
      const how = signal ? `killed by ${signal}` : `exit code ${code}`;
      const err: NodeJS.ErrnoException & { signal?: string } = new Error(
        trimmed ? `Command ${how}. Output:\n${trimmed}` : `Command ${how}`,
      );
      // Carried so callers can tell an interrupted run (deploy/restart) from a real failure.
      if (signal) err.signal = signal;
      reject(err);
    });
  });
}

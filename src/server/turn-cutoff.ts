// What a restart does to a running turn: nothing that looks like an ending.
//
// A turn that the shutdown stops has not failed and has not finished. Its CLI may die of the same signal and report an error
// ("Claude API error: api_error_status=?" went to a team that way, and the run was stored as over). So from the start of the
// shutdown an error is not passed on: the turn is `interrupted`. Its consumer hears that once, may leave a word, and then
// nothing more: no "done", no "failed", no cleanup. What is on disk is then what a crash would have left, and the one
// recovery path takes it from there.
import { isShuttingDown, markInterrupted } from './sessions.ts';

export type InterruptedEvent = { type: 'interrupted' };

/** Said to the model that goes on after a restart. The last step may have worked without its result being seen. */
export const RESUME_PROMPT = [
  'Your previous response was cut off by a server restart. What you had written is preserved above. Continue from where you left off.',
  'The step you were on, and any you do not see a result for, may have worked all the same. So before you repeat one that changes something or reaches someone (a message, a post, a booking, a payment, a written row, a started job), look in the system itself whether it is already there. What is there is done: never do it twice.',
].join(' ');

/** Where a person reads the reply as it is written. */
export const INTERRUPTED_NOTICE = '\n\n_I am being restarted for an update. I will go on with this in a moment._';

const cutters = new Set<() => void>();

/** The time given to running turns is over: stop them where they are. Returns how many there were. */
export function cutRunningTurns(): number {
  const n = cutters.size;
  for (const cut of [...cutters]) cut();
  return n;
}

const CUT = Symbol('cut');
const never = new Promise<never>(() => {});

/** Before work that is on disk begins: once the shutdown has, it stays where it is for the next process. A turn begun now would
 *  be cut at once, and in a conversation whose last turn was just cut it would write over what is kept of that one. */
export const notWhileStopping = async (): Promise<void> => { if (isShuttingDown()) await never; };

export async function* survivesRestart<E extends { type: string }>(turn: AsyncGenerator<E>, sessionId?: string): AsyncGenerator<E | InterruptedEvent> {
  let cutNow!: () => void;
  const cut = new Promise<typeof CUT>((r) => { cutNow = () => r(CUT); });
  cutters.add(cutNow);
  let interrupted = false;
  try {
    while (true) {
      let next: IteratorResult<E> | typeof CUT;
      try { next = await Promise.race([turn.next(), cut]); }
      catch (e) { if (!isShuttingDown()) throw e; next = CUT; }
      if (next !== CUT && !(isShuttingDown() && !next.done && next.value.type === 'error')) {
        if (next.done) return;
        yield next.value;
        continue;
      }
      interrupted = true;
      if (sessionId) markInterrupted(sessionId);
      console.log(`[stream] ${sessionId ?? 'a turn'} interrupted by the shutdown`);
      yield { type: 'interrupted' };
      await never; // a consumer that asks for more waits for the end of the process
    }
  } finally {
    cutters.delete(cutNow);
    // Not for an interrupted one: that would wait for a CLI that is still busy.
    if (!interrupted) await turn.return(undefined);
  }
}

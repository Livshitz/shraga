import { existsSync, readFileSync } from 'node:fs';
import { createArtifact, updateArtifact, findByFilePath } from './artifacts.service.ts';

const PREFIX = '[artifacts:handler]';
const ARTIFACT_META_RE = /<!--\s*artifact:\s*(\{[^}]+\})\s*-->/;

export interface ArtifactMeta {
  title?: string;
  dimensions?: [number, number];
  id?: string;
  /** Who may use the page's data: 'signed-in' (default) = Shraga users only; 'public' = anyone, incl. anonymous. */
  access?: 'signed-in' | 'public';
  /** Public pages: what an anonymous visitor may read — 'own' (default: only their own response) or 'all'. */
  publicRead?: 'own' | 'all';
  /** Public pages: let anonymous visitors edit shared values too (an open team board). Default false. */
  publicWrite?: boolean;
  /** Serve the page sandboxed (opaque origin: its code can't reach the Shraga app's login on this domain).
   *  Opt-in: it breaks pages that need the real origin (Google sign-in, localStorage). */
  sandbox?: boolean;
}

export function parseMeta(html: string): ArtifactMeta | null {
  const match = html.match(ARTIFACT_META_RE);
  if (!match) return null;
  try { return JSON.parse(match[1]); }
  catch (err) { console.error(PREFIX, 'failed to parse artifact meta:', err); return null; }
}

/** What the host decides about the pages it registers. */
export interface RegisterOptions {
  /** See Artifact.confined. A page that was confined once stays so, also when a later turn registers it without this. */
  confined?: boolean;
}

function emitEvent(sessionId: string, a: { id: string; title: string; dimensions: [number, number]; version: number }) {
  return { type: 'artifact', id: a.id, sessionId, title: a.title, dimensions: a.dimensions, version: a.version };
}

/**
 * Intercepts Write and Edit tool calls to detect artifact creation/updates.
 * - Write: full content available in input, parsed directly
 * - Edit: file already modified on disk by SDK; re-read to detect artifact + refresh
 */
export function handleArtifactToolUse(sessionId: string, tool: string, input: unknown, options: RegisterOptions = {}): object | null {
  if (tool === 'Write') return handleWrite(sessionId, input, options);
  if (tool === 'Edit') return handleEdit(sessionId, input, options);
  return null;
}

/**
 * Stream tap — the ONE place turn streams register artifacts (WS, API/MCP, background-job/poll
 * wakes). Write carries the full content in its input, so it registers on the input. Edit only
 * changes the file when the tool RUNS, so it is handled on its tool_result: re-reading the file at
 * input time served the page one edit behind.
 */
export function createArtifactTap(sessionId: string, emit: (ev: object) => void, options: RegisterOptions = {}): (ev: any) => void {
  const calls = new Map<string, { tool: string; input: unknown }>();
  const run = (tool: string, input: unknown) => { const out = handleArtifactToolUse(sessionId, tool, input, options); if (out) emit(out); };
  return (ev: any) => {
    if (ev?.type === 'tool_use' || ev?.type === 'tool_use_input') {
      const tool = ev.type === 'tool_use' ? ev.tool : calls.get(ev.toolUseId)?.tool;
      if (tool === 'Write' || tool === 'Edit') calls.set(ev.toolUseId, { tool, input: ev.input });
    } else if (ev?.type === 'tool_result') {
      // Once per call, with the final input, after the file is on disk.
      const c = calls.get(ev.toolUseId);
      calls.delete(ev.toolUseId);
      if (c) run(c.tool, c.input);
    }
  };
}

function handleWrite(sessionId: string, input: unknown, { confined }: RegisterOptions): object | null {
  const inp = input as { file_path?: string; content?: string };
  if (!inp.file_path || !inp.content) return null;

  const meta = parseMeta(inp.content);
  if (!meta) return null;

  const title = meta.title || 'Untitled';
  const dimensions = meta.dimensions || [1080, 1080];

  // Same artifact when the meta names its id, or the same file is rewritten — never a duplicate.
  const targetId = meta.id ?? findByFilePath(sessionId, inp.file_path)?.id;
  if (targetId) {
    const updated = updateArtifact(sessionId, targetId, { html: inp.content, title, dimensions, confined });
    if (updated) return emitEvent(sessionId, updated);
  }

  const artifact = createArtifact(sessionId, { title, html: inp.content, dimensions, filePath: inp.file_path, confined });
  return artifact && emitEvent(sessionId, artifact);
}

function handleEdit(sessionId: string, input: unknown, { confined }: RegisterOptions): object | null {
  const inp = input as { file_path?: string };
  if (!inp.file_path) return null;

  // Check if this file path belongs to a known artifact
  const existing = findByFilePath(sessionId, inp.file_path);
  if (!existing) {
    // Could be an Edit on a file that happens to have artifact meta (rare)
    // We'd need the file to already exist on disk — SDK applies the edit before we see it
    if (!existsSync(inp.file_path)) return null;
    try {
      const html = readFileSync(inp.file_path, 'utf-8');
      const meta = parseMeta(html);
      if (!meta) return null;
      const artifact = createArtifact(sessionId, {
        title: meta.title || 'Untitled',
        html,
        dimensions: meta.dimensions || [1080, 1080],
        filePath: inp.file_path,
        confined,
      });
      return artifact && emitEvent(sessionId, artifact);
    } catch { return null; }
  }

  // Known artifact — re-read from disk to get updated content
  if (!existsSync(inp.file_path)) return null;
  try {
    const html = readFileSync(inp.file_path, 'utf-8');
    const meta = parseMeta(html);
    const updated = updateArtifact(sessionId, existing.id, {
      html,
      title: meta?.title || existing.title,
      dimensions: meta?.dimensions || existing.dimensions,
      confined,
    });
    if (updated) return emitEvent(sessionId, updated);
  } catch (err) {
    console.error(PREFIX, 'failed to re-read edited artifact:', err);
  }
  return null;
}

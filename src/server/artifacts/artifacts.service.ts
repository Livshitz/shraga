import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from '../paths.ts';
import type { Artifact, ArtifactIndex } from './artifacts.types.ts';

const PREFIX = '[artifacts]';

/** Both ids come from the address of a request and become a folder and a file. So each must be one plain name: with a slash, a dot
 *  at either end or an encoded character it would be another spelling of a page (one that no index knows), or lead out of the
 *  folder. */
const isName = (id: string): boolean => /^[^./\\%\s\p{C}](?:[^/\\%\p{C}]*[^./\\%\s\p{C}])?$/u.test(id);

/** A file of a conversation. Every path here is made by this one; null = the ids are none, so there is nothing. */
function fileOf(sessionId: string, name: string): string | null {
  return isName(sessionId) && isName(name) ? path.join(dataPath('sessions', sessionId, 'artifacts'), name) : null;
}

const indexPath = (sessionId: string) => fileOf(sessionId, '_index.json');
const htmlPath = (sessionId: string, id: string) => (isName(id) ? fileOf(sessionId, `${id}.html`) : null);

function loadIndex(sessionId: string): ArtifactIndex {
  const p = indexPath(sessionId);
  if (!p || !existsSync(p)) return { artifacts: [] };
  try { return JSON.parse(readFileSync(p, 'utf-8')); }
  catch (err) { console.error(PREFIX, `index of ${sessionId} is unreadable:`, (err as Error).message); return { artifacts: [] }; }
}

function saveIndex(sessionId: string, index: ArtifactIndex): void {
  const p = indexPath(sessionId)!;
  mkdirSync(path.dirname(p), { recursive: true });
  // Whole or not at all: a half-written index would lose which pages are confined.
  writeFileSync(`${p}.new`, JSON.stringify(index, null, 2));
  renameSync(`${p}.new`, p);
}

function generateId(): string {
  return `art_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createArtifact(sessionId: string, opts: { title: string; html: string; dimensions?: [number, number]; filePath?: string; confined?: boolean }): Artifact | null {
  const id = generateId(), file = htmlPath(sessionId, id);
  if (!file) { console.error(PREFIX, `"${opts.title}" was not kept: ${JSON.stringify(sessionId)} cannot be the name of a folder`); return null; }
  const now = Date.now();
  const artifact: Artifact = {
    id,
    sessionId,
    title: opts.title,
    dimensions: opts.dimensions ?? [1080, 1080],
    version: 1,
    createdAt: now,
    updatedAt: now,
    filePath: opts.filePath,
    ...(opts.confined ? { confined: true as const } : {}),
  };

  const index = loadIndex(sessionId);
  index.artifacts.push(artifact);
  saveIndex(sessionId, index); // before the page itself: it is never there without its limits
  writeFileSync(file, opts.html, 'utf-8');

  console.log(PREFIX, `created ${id} "${opts.title}" [${artifact.dimensions.join('x')}]`);
  return artifact;
}

export function updateArtifact(sessionId: string, id: string, opts: { html?: string; title?: string; dimensions?: [number, number]; confined?: boolean }): Artifact | null {
  const index = loadIndex(sessionId);
  const artifact = index.artifacts.find(a => a.id === id);
  if (!artifact) return null;

  if (opts.confined) artifact.confined = true; // never the other way
  if (opts.title) artifact.title = opts.title;
  if (opts.dimensions) artifact.dimensions = opts.dimensions;
  artifact.version++;
  artifact.updatedAt = Date.now();

  saveIndex(sessionId, index);
  if (opts.html) writeFileSync(htmlPath(sessionId, id)!, opts.html, 'utf-8');
  console.log(PREFIX, `updated ${id} v${artifact.version}`);
  return artifact;
}

export function getArtifact(sessionId: string, id: string): { meta: Artifact; html: string } | null {
  const index = loadIndex(sessionId);
  const meta = index.artifacts.find(a => a.id === id);
  if (!meta) return null;
  const html = getArtifactHtml(sessionId, id);
  return html === null ? null : { meta, html };
}

export function listArtifacts(sessionId: string): Artifact[] {
  return loadIndex(sessionId).artifacts;
}

export function findByFilePath(sessionId: string, filePath: string): Artifact | null {
  return loadIndex(sessionId).artifacts.find(a => a.filePath === filePath) ?? null;
}

/** Only a page that the index lists without that limit is free of it. One that it does not know (the index was lost, or damaged
 *  and written anew) may have had it. */
export function isConfined(sessionId: string, id: string): boolean {
  const known = loadIndex(sessionId).artifacts.find(a => a.id === id);
  return !known || known.confined === true;
}

export function getArtifactHtml(sessionId: string, id: string): string | null {
  const hp = htmlPath(sessionId, id);
  return hp && existsSync(hp) ? readFileSync(hp, 'utf-8') : null;
}

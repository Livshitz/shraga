import type { McpConfig } from '../mcp.ts';
import type { WsEvent, AttachmentMeta, PermissionHandler, QuestionHandler, ToolGate } from '../claude.ts';
import type { ConvMessage } from '../sessions.ts';
import type { Directives } from '../directives.ts';
import type { AgentSettings } from '../shraga-config.ts';
import type { TurnGuard } from '../security/enforce.ts';

export interface EngineStreamOpts {
  /** The user's effective prompt (after directive stripping, slash command expansion, skill/workspace mentions) */
  prompt: string;
  /** Raw conversation history from JSONL (engine formats as needed) */
  conversation: ConvMessage[];
  /** Contextual blocks to prepend (user block, skills, workspace tree, etc.) */
  contextBlock: string;
  /** The same context split into named sections (in contextBlock order), so an engine that keeps
   *  state across turns can send only what changed. Joined with '\n' they equal contextBlock. */
  contextSections?: Record<string, string>;

  attachments?: AttachmentMeta[];
  images?: string[];
  sessionId: string;
  uid: string;
  userEmail?: string;
  userName?: string;
  mcpServers?: McpConfig;
  abortController?: AbortController;
  /** See StreamChatOpts.beforeTool. Only handed to an engine that says `asksBeforeTool`. */
  beforeTool?: ToolGate;
  /** See StreamChatOpts.backgroundJobs. */
  backgroundJobs?: boolean;
  onPermissionRequest?: PermissionHandler;
  onDestructiveApproval?: PermissionHandler;
  onUserQuestion?: QuestionHandler;
  /** The single command this turn was spawned to run in the foreground (a `bash` schedule).
   *  Exempted from the long-running-script background guard — see server/hooks.ts. */
  foregroundBashCommand?: string;
  /** No human attached (scheduled/event run): the turn's end is the run's end. See server/hooks.ts. */
  headless?: boolean;
  /** Opaque per-send hints bag, forwarded verbatim from the client. The core interprets no key of it;
   *  an add-on engine reads its own keys (e.g. a duplex engine's `voice` marker). */
  turnHints?: Record<string, unknown>;
  /** True when the conversation was truncated (user replayed/edited a message) — engines with cached state should reset. */
  conversationReset?: boolean;
  context?: Record<string, string>;
  /** SECURITY_ENFORCE only: the turn's security context. The engine derives tools/MCP/env from its effective
   *  profile and gates every tool call through it. Absent (flag off) ⇒ today's behavior, untouched. */
  security?: TurnGuard;

  directives: Directives;
  config: AgentSettings;
}

export interface AgentEngine {
  readonly name: string;
  /** True if the engine applies `EngineStreamOpts.security` (profile tools/MCP/env + per-call gate). Under
   *  SECURITY_ENFORCE an engine without it may only run turns whose effective profile is unrestricted. */
  readonly enforcesProfile?: boolean;
  /** True if the engine awaits `EngineStreamOpts.beforeTool` before every tool call. */
  readonly asksBeforeTool?: boolean;
  stream(opts: EngineStreamOpts): AsyncGenerator<WsEvent>;
  /** Return model options for the UI picker (only called when engine is available) */
  getModels(): EngineModel[];
  init?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface EngineModel {
  value: string;
  label: string;
  provider?: string;
}

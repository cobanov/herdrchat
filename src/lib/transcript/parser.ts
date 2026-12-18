import type { ChatMessage, MessageRole, MessageSegment } from './message';
import { acpEntry, isAcpUpdate } from './acp';
import { agyEntry, isAgyStep } from './agy';
import { codexEntry } from './codex';
import { claudeCommandOutput, claudeShell, claudeUserText, isClaudeHarnessLine, isClaudeTypedLine } from './harness';
import { splitImages } from './images';
import { parseHandback, parseTaskNotices } from '../subagents/taskNotice';
import { ompEntry } from './omp';
import type { SessionMeta } from './sessionMeta';

/**
 * Turns agent transcript JSONL (one JSON object per line) into chat bubbles.
 * Claude Code writes turns to
 * `~/.claude/projects/<escaped-cwd>/<sessionId>.jsonl`; Pi and OMP write an
 * append-only journal whose entries are read in chronological file order.
 *
 * Behaviour ported from the original SwiftUI implementation (see git history
 * before the Expo rewrite).
 */

/** Parse a whole transcript file's contents. */
export function parseTranscript(contents: string, agentLabel: string | null = null): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const line of contents.split('\n')) {
    if (line.length === 0) continue;
    const message = parseTranscriptLine(line, agentLabel);
    if (message !== null) messages.push(message);
  }
  return messages;
}

/**
 * Everything one transcript line has to say: the bubble, if it is one, and the
 * header metadata, if it carries any. Either half can be null — most lines are
 * one or the other, never both.
 */
export interface TranscriptEntry {
  message: ChatMessage | null;
  meta: SessionMeta | null;
}

/**
 * Parse a line ONCE and return both of the things callers want from it.
 *
 * The tail is the only reader that sees every line as it lands, so it is the
 * cheapest possible place to learn the current model and context size — the
 * alternative was re-reading the end of the file on a timer to find out
 * something that had already streamed past. Doing it in one pass matters
 * because the live tail runs this on every appended line.
 */
export function parseTranscriptEntry(
  line: string,
  agentLabel: string | null = null
): TranscriptEntry {
  const raw = parseJson(line);
  if (raw === null) return EMPTY_ENTRY;
  if (isCodex(raw)) return codexEntry(raw, fallbackId(line), agentLabel);
  if (isOmp(raw)) return ompEntry(raw, fallbackId(line), agentLabel);
  if (isAcpUpdate(raw)) return acpEntry(raw, fallbackId(line), agentLabel);
  if (isAgyStep(raw)) return agyEntry(raw, agentLabel);
  return { message: messageFrom(raw, line, agentLabel), meta: metaFrom(raw) };
}

/**
 * Parse a single JSONL line. Returns null for non-conversational entries (mode,
 * permission-mode, hook system output, snapshots, most attachments), for user
 * turns the harness wrote rather than the user (see `harness.ts`), and for
 * turns that carry no segments. And for anything unparseable, since a
 * transcript being tailed can hand us a truncated line at any moment.
 */
export function parseTranscriptLine(
  line: string,
  agentLabel: string | null = null
): ChatMessage | null {
  return parseTranscriptEntry(line, agentLabel).message;
}

/**
 * Model and context size for a single assistant line, for the chat header.
 *
 * `contextTokens` is the size of the request's prompt (new input plus both cache
 * tiers) — i.e. how full the context window is right now. Null for non-assistant
 * lines or lines without usage.
 */
export function assistantMeta(line: string): SessionMeta | null {
  const raw = parseJson(line);
  if (raw === null) return null;
  if (isCodex(raw)) return codexEntry(raw, '', null).meta;
  if (isAcpUpdate(raw)) return acpEntry(raw, '', null).meta;
  if (isAgyStep(raw)) return agyEntry(raw, null).meta;
  return isOmp(raw) ? ompEntry(raw, '', null).meta : metaFrom(raw);
}

function isCodex(raw: Record<string, unknown>): boolean {
  return raw.type === 'response_item' || raw.type === 'event_msg' || raw.type === 'turn_context';
}

function isOmp(raw: Record<string, unknown>): boolean {
  return raw.type === 'message' ||
    raw.type === 'model_change' ||
    raw.type === 'thinking_level_change' ||
    raw.type === 'branch_summary' ||
    raw.type === 'compaction' ||
    raw.type === 'reset_boundary';
}

/**
 * The project folder Claude Code files a cwd's transcripts under, e.g.
 * `/Users/x/Documents/obsidian/07_homelab` → `-Users-x-Documents-obsidian-07-homelab`.
 *
 * A port of Claude Code's own function (2.1.280), not an approximation of it:
 *
 *     k  = e => e.replace(/[^a-zA-Z0-9]/g, "-")
 *     kT = e => { n = k(e); return n.length <= 200 ? n
 *                   : `${n.slice(0, 200)}-${Math.abs(hash(e)).toString(36)}` }
 *
 * Two details the earlier approximation missed, and each left a thread waiting
 * forever on a file under a different name (#89):
 * - the replace works on UTF-16 units, so an emoji (two units) is two hyphens;
 * - past 200 characters the name is cut and a hash of the whole path appended.
 *
 * The output stays within `[A-Za-z0-9-]`, which keeps it shell-safe when
 * interpolated, so callers may skip quoting it.
 */
export function projectDirName(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= PROJECT_DIR_MAX) return name;
  return `${name.slice(0, PROJECT_DIR_MAX)}-${Math.abs(claudeHash(cwd)).toString(36)}`;
}

/** Where Claude Code starts cutting a project folder name. */
const PROJECT_DIR_MAX = 200;

/** Claude Code's string hash: Java's `hashCode` over UTF-16 units, in 32 bits. */
function claudeHash(text: string): number {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
  }
  return hash;
}

// MARK: - Internals

const EMPTY_ENTRY: TranscriptEntry = { message: null, meta: null };

/** The model id Claude writes on API-error and rate-limit lines. */
const SYNTHETIC_MODEL = '<synthetic>';

/** How much of a tool's input the chip may carry. A chip shows one line anyway. */
const TOOL_INPUT_PREVIEW_CHARS = 2_000;

/**
 * How much of a tool's result is kept. The thread shows a few lines of it
 * under an opened call; the rest (a whole file read, a test log) stays on
 * the host rather than in every cached row.
 */
const TOOL_RESULT_PREVIEW_CHARS = 4_000;

function capped(text: string): string {
  return text.length <= TOOL_RESULT_PREVIEW_CHARS ? text : `${text.slice(0, TOOL_RESULT_PREVIEW_CHARS)}…`;
}

function messageFrom(
  raw: Record<string, unknown>,
  line: string,
  agentLabel: string | null
): ChatMessage | null {
  if (raw.type === 'attachment') {
    return queuedHandback(raw, line, agentLabel) ?? queuedPrompt(raw, line, agentLabel) ?? queuedNotice(raw, line, agentLabel);
  }
  // /recap and /cd can print on a standalone system line. The typed
  // command is already in the preceding user turn.
  if (raw.type === 'system' && raw.subtype === 'local_command') {
    return commandNote(raw, raw.content, line, agentLabel);
  }
  const role = roleOf(raw.type);
  if (role === null) return null;
  const message = asRecord(raw.message);
  if (role === 'user' && isClaudeHarnessLine(raw)) {
    // Before the harness rule hides it: a background task's end is the
    // harness's turn, and the only sign that a background subagent or
    // workflow finished. So is a background subagent's report, which arrives
    // as the agent's own turn. Only on a harness line: a person who pastes a
    // whole <task-notification> into a message sent a message, and read as a
    // notice its bubble vanished, its echo never confirmed, and the id it
    // quotes finished someone else's card.
    return noticeMessage(raw, message?.content, line, agentLabel) ??
      handbackMessage(raw, raw.origin, message?.content, line, agentLabel);
  }

  const note = role === 'user' ? commandNote(raw, message?.content, line, agentLabel) : null;
  if (note !== null) return note;
  const shell = role === 'user' ? shellSegments(message?.content) : null;
  if (shell !== null) {
    return {
      id: typeof raw.uuid === 'string' ? raw.uuid : fallbackId(line),
      role: 'user',
      segments: shell,
      timestamp: parseTimestamp(raw.timestamp),
      agentLabel,
      isSidechain: raw.isSidechain === true,
    };
  }
  const segments = segmentsFrom(message?.content, role, role === 'user' && isClaudeTypedLine(raw));
  if (segments.length === 0) return null;

  return {
    id: typeof raw.uuid === 'string' ? raw.uuid : fallbackId(line),
    role,
    segments,
    timestamp: parseTimestamp(raw.timestamp),
    agentLabel,
    isSidechain: raw.isSidechain === true,
  };
}

/** A slash command's printed result, whether the turn is a string or one text block. */
function commandNote(
  raw: Record<string, unknown>,
  content: unknown,
  line: string,
  agentLabel: string | null
): ChatMessage | null {
  const text = typeof content === 'string' ? content : singleText(content);
  const output = text === null ? null : claudeCommandOutput(text);
  if (output === null) return null;
  return {
    id: typeof raw.uuid === 'string' ? raw.uuid : fallbackId(line),
    role: 'system',
    segments: [{ kind: 'text', text: output }],
    timestamp: parseTimestamp(raw.timestamp),
    agentLabel,
    isSidechain: raw.isSidechain === true,
  };
}

/**
 * A shell-mode turn (`<bash-input>`, or the `<bash-stdout>`/`<bash-stderr>`
 * that follows it) as its own segments, whether the turn is a string or one
 * text block. Null for any other turn. The thread pairs the two turns.
 */
function shellSegments(content: unknown): MessageSegment[] | null {
  const text = typeof content === 'string' ? content : singleText(content);
  if (text === null) return null;
  const shell = claudeShell(text);
  if (shell === null) return null;
  return [
    ...(shell.command === null ? [] : [{ kind: 'shellInput' as const, command: shell.command }]),
    ...(shell.output === null ? [] : [{
      kind: 'shellOutput' as const,
      stdout: cappedShell(shell.output.stdout),
      stderr: cappedShell(shell.output.stderr),
    }]),
  ];
}

/** The text of a turn that is exactly one text block, or null. */
function singleText(content: unknown): string | null {
  if (!Array.isArray(content) || content.length !== 1) return null;
  const block = asRecord(content[0]);
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : null;
}

/**
 * How much of a shell command's output is kept. More than a tool's result,
 * since this is what the person asked to see, but a `cat` of a log still
 * stays on the host rather than in every cached row.
 */
const SHELL_OUTPUT_CHARS = 20_000;

/**
 * Said on its own line where a shell output was cut, in the block and in what
 * "Copy output" puts on the clipboard: a lone "…" let a cut log be pasted as
 * if it were whole.
 */
export const SHELL_OUTPUT_CUT = '[Output cut at 20,000 characters; the rest is on the host]';

function cappedShell(text: string): string {
  return text.length <= SHELL_OUTPUT_CHARS ? text : `${text.slice(0, SHELL_OUTPUT_CHARS)}\n${SHELL_OUTPUT_CUT}`;
}

/**
 * A prompt that arrived while Claude was busy. Claude records it only as an
 * attachment, never as a `user` line (60 of 60 in the sample had no user line),
 * so without this a message sent from the phone mid-turn never showed up and
 * its echo could never be matched (#77). `commandMode: "task-notification"`
 * attachments are the harness's own and stay hidden.
 */
function queuedPrompt(
  raw: Record<string, unknown>,
  line: string,
  agentLabel: string | null
): ChatMessage | null {
  const attachment = asRecord(raw.attachment);
  if (attachment?.type !== 'queued_command' || attachment.commandMode !== 'prompt') return null;
  const segments = segmentsFrom(attachment.prompt, 'user', isClaudeTypedLine({ origin: attachment.origin }));
  if (segments.length === 0) return null;
  return {
    id: typeof raw.uuid === 'string' ? raw.uuid : fallbackId(line),
    role: 'user',
    segments,
    timestamp: parseTimestamp(raw.timestamp ?? attachment.timestamp),
    agentLabel,
    isSidechain: raw.isSidechain === true,
  };
}

/**
 * A user turn that is a `<task-notification>`, as one message of `taskNotice`
 * segments: nothing a person reads, so it never becomes a bubble, but the
 * thread finishes the card of the call it names. Null for any other turn.
 */
function noticeMessage(
  raw: Record<string, unknown>,
  content: unknown,
  line: string,
  agentLabel: string | null
): ChatMessage | null {
  const notices = parseTaskNotices(contentText(content));
  if (notices.length === 0) return null;
  return {
    id: typeof raw.uuid === 'string' ? raw.uuid : fallbackId(line),
    role: 'user',
    segments: notices.map((notice) => ({
      kind: 'taskNotice' as const,
      notice: { ...notice, result: notice.result === null ? null : capped(notice.result) },
    })),
    timestamp: parseTimestamp(raw.timestamp),
    agentLabel,
    isSidechain: raw.isSidechain === true,
  };
}

/** A turn's text, whether it is a string or text blocks. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    const value = asRecord(block);
    return value?.type === 'text' && typeof value.text === 'string' ? value.text : '';
  }).join('\n');
}

/**
 * A user turn that is a background subagent's hand-back, as one `handback`
 * segment: never a bubble (it is the harness's turn, not yours), but the
 * report the agent's card folds open onto. Null for any other turn.
 */
function handbackMessage(
  raw: Record<string, unknown>,
  origin: unknown,
  content: unknown,
  line: string,
  agentLabel: string | null
): ChatMessage | null {
  const found = parseHandback(origin, contentText(content));
  if (found === null) return null;
  return {
    id: typeof raw.uuid === 'string' ? raw.uuid : fallbackId(line),
    role: 'user',
    segments: [{ kind: 'handback', agentId: found.agentId, report: capped(found.report) }],
    timestamp: parseTimestamp(raw.timestamp),
    agentLabel,
    isSidechain: raw.isSidechain === true,
  };
}

/** A hand-back that arrived while Claude was busy, recorded only as a queued attachment. */
function queuedHandback(raw: Record<string, unknown>, line: string, agentLabel: string | null): ChatMessage | null {
  const attachment = asRecord(raw.attachment);
  // The agent's own turn, never a prompt someone typed: that one says so in
  // its origin, and a pasted hand-back in it is only text.
  if (attachment?.type !== 'queued_command' || !isClaudeHarnessLine({ origin: attachment.origin })) return null;
  return handbackMessage({ ...raw, timestamp: raw.timestamp ?? attachment.timestamp }, attachment.origin, attachment.prompt, line, agentLabel);
}

/** A task notification that arrived while Claude was busy, recorded only as an attachment. */
function queuedNotice(raw: Record<string, unknown>, line: string, agentLabel: string | null): ChatMessage | null {
  const attachment = asRecord(raw.attachment);
  if (attachment?.type !== 'queued_command' || attachment.commandMode !== 'task-notification') return null;
  return noticeMessage({ ...raw, timestamp: raw.timestamp ?? attachment.timestamp }, attachment.prompt, line, agentLabel);
}

function metaFrom(raw: Record<string, unknown>): SessionMeta | null {
  if (raw.type !== 'assistant') return null;
  const message = asRecord(raw.message);
  if (message === null) return null;
  // Claude writes API errors, rate limits and "Login expired" as assistant
  // lines with model "<synthetic>" and all-zero usage. They are not the
  // session's model or context, and read as such they put "<synthetic>" and
  // "ctx 0" in the header (#80). The line itself still renders as a bubble.
  if (message.model === SYNTHETIC_MODEL || raw.isApiErrorMessage === true) return null;

  const usage = asRecord(message.usage);
  // Null, not 0, when the line carries no token counts at all. A `usage` block
  // with none of the three fields used to total 0, and the header merges with
  // `??`, so a real context size was overwritten by a zero the moment one such
  // line streamed in.
  const counts =
    usage === null
      ? []
      : [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]
          .filter((value): value is number => typeof value === 'number');
  const contextTokens =
    counts.length === 0 ? null : counts.reduce((total, value) => total + value, 0);
  const model = typeof message.model === 'string' ? message.model : null;
  // Claude writes the turn's effort beside the message (2.1.285: `effort`,
  // plus a `perTurnEffort` that is null unless set for one turn). Checked
  // like Codex's: a short lowercase word, never free text in the header.
  const effort = typeof raw.effort === 'string' && /^[a-z]{1,16}$/.test(raw.effort) ? raw.effort : null;

  if (model === null && contextTokens === null) return null;
  return { model, effort, contextTokens };
}

function roleOf(type: unknown): MessageRole | null {
  if (type === 'user') return 'user';
  if (type === 'assistant') return 'assistant';
  return null; // system/mode/attachment/etc. are not bubbles
}

/**
 * `content` is either a plain string (user turns) or an array of typed blocks
 * (assistant turns, tool results). A user turn's text goes through
 * `claudeUserText`, which unwraps pastes, turns slash and shell commands back
 * into what was typed, and drops harness elements.
 */
function segmentsFrom(content: unknown, role: MessageRole, typed = false): MessageSegment[] {
  if (typeof content === 'string') {
    if (role === 'user') return userTextSegments(content, typed);
    return content.trim().length === 0 ? [] : [{ kind: 'text', text: content }];
  }
  if (!Array.isArray(content)) return [];
  const segments: MessageSegment[] = [];
  let pictures = 0;
  for (const block of content) {
    const value = asRecord(block);
    if (role === 'user' && value?.type === 'text') {
      segments.push(...userTextSegments(typeof value.text === 'string' ? value.text : '', typed));
      continue;
    }
    if (role === 'user' && value?.type === 'image') {
      pictures += 1;
      continue;
    }
    const segment = segmentFrom(block, role);
    if (segment !== null) segments.push(segment);
  }
  // A picture pasted straight into the terminal has no source note: still a
  // picture, just one whose path is unknown.
  const named = segments.filter((segment) => segment.kind === 'image').length;
  for (let index = named; index < pictures; index += 1) segments.push({ kind: 'image', path: '' });
  return segments;
}

/** A user's text, harness removed, with the pictures it references as their own segments. */
function userTextSegments(raw: string, byPerson: boolean): MessageSegment[] {
  const text = claudeUserText(raw, byPerson);
  if (text === null) return [];
  const { text: typed, paths } = splitImages(text);
  return [
    ...(typed.length === 0 ? [] : [{ kind: 'text' as const, text: typed }]),
    ...paths.map((path) => ({ kind: 'image' as const, path })),
  ];
}

function segmentFrom(block: unknown, role: MessageRole): MessageSegment | null {
  const value = asRecord(block);
  if (value === null) return null;

  switch (value.type) {
    case 'text': {
      const raw = typeof value.text === 'string' ? value.text : '';
      const text = role === 'user' ? claudeUserText(raw) : raw;
      return text === null || text.length === 0 ? null : { kind: 'text', text };
    }
    case 'thinking': {
      const text = typeof value.thinking === 'string' ? value.thinking : '';
      return text.length === 0 ? null : { kind: 'thinking', text };
    }
    case 'tool_use':
      return {
        kind: 'toolUse',
        name: typeof value.name === 'string' ? value.name : 'tool',
        input: compactJson(value.input),
        ...(typeof value.id === 'string' ? { id: value.id } : {}),
      };
    case 'tool_result':
      return {
        kind: 'toolResult',
        text: capped(flattenContent(value.content)),
        ...(typeof value.tool_use_id === 'string' ? { toolUseId: value.tool_use_id } : {}),
        ...(value.is_error === true ? { isError: true } : {}),
      };
    default:
      return null;
  }
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      const value = asRecord(block);
      return value !== null && typeof value.text === 'string' ? value.text : null;
    })
    .filter((text): text is string => text !== null)
    .join('\n');
}

/**
 * A short single-line preview of a tool's input, for the tool chip.
 *
 * Capped, because "short" was only ever true of the tools that take short
 * arguments: a Write of a 200 KB file put the whole body here, and every one of
 * those went into SQLite and back out again on each thread open.
 */
function compactJson(value: unknown): string | null {
  const flat = flattenJson(value);
  if (flat === null || flat.length <= TOOL_INPUT_PREVIEW_CHARS) return flat;
  return `${flat.slice(0, TOOL_INPUT_PREVIEW_CHARS)}…`;
}

function flattenJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => flattenJson(item) ?? 'null').join(', ')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => `${key}: ${flattenJson(item) ?? 'null'}`
    );
    return `{${entries.join(', ')}}`;
  }
  return null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return asRecord(parsed);
  } catch {
    return null; // truncated tail line, or not JSON at all
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A stable id for a turn Claude wrote without a uuid. Derived from the line so
 * the same turn keeps the same id across a reload — a random id would make
 * dedupe fail and re-append history on every resume.
 */
function fallbackId(line: string): string {
  let hash = 5381;
  for (let index = 0; index < line.length; index += 1) {
    hash = ((hash * 33) ^ line.charCodeAt(index)) >>> 0;
  }
  return `line-${hash.toString(36)}`;
}

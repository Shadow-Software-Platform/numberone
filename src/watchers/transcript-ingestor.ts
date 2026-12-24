import fs from 'node:fs';
import path from 'node:path';
import { StreamStore } from '../core/stream-store.js';
import { StreamEvent } from '../core/types.js';
import { readTextFileSafe } from '../utils/fs-helpers.js';
import { isSensitiveSecretFile, redactSecrets } from '../utils/redactor.js';

export interface IngestTranscriptOptions {
  filePath: string;
  harness?: string;
  sessionId?: string;
  maxFileBytes?: number;
}

export interface IngestResult {
  filePath: string;
  detectedFormat: 'jsonl' | 'markdown';
  eventsIngested: StreamEvent[];
  thinkingCount: number;
  failedAttemptCount: number;
  lessonCount: number;
  decisionCount: number;
}

const THINKING_HINTS = /\b(thinking|hypothesis|tried|investigat|root cause|dead[- ]end|turns out|realized|wait,)\b/i;
const FAILED_HINTS = /\b(failed|didn't work|did not work|dead end|broke|crashed|reverted|abandoned)\b/i;
const LESSON_HINTS = /\b(lesson learned|never do|always ensure|note to self|takeaway|invariant|root cause was)\b/i;
const DECISION_HINTS = /(?:\bdecided to\b|\bdecision:|\bwe chose\b|\barchitecture decision\b|\bgoing with\b)/i;

function extractPathsFromText(text: string): string[] {
  const matches = text.match(/\b[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|yml|yaml|json|md|tf|dockerfile)\b/gi) ?? [];
  return Array.from(new Set(matches.map((m) => m.replace(/^\.\//, '')))).slice(0, 10);
}

function normalizeIsoTimestamp(rawTs: unknown): string | undefined {
  if (typeof rawTs !== 'string' || !rawTs.trim()) return undefined;
  const parsed = Date.parse(rawTs);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

function parseJsonTranscriptObjects(raw: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>);
      }
    } catch {
      // May be pretty-printed multi-line JSON — handled by whole-document fallback below
    }
  }
  if (objects.length > 0) return objects;

  // Fallback: whole-document JSON (single object, array of turns, or { messages/events: [...] })
  try {
    const doc = JSON.parse(raw) as unknown;
    if (Array.isArray(doc)) {
      return doc.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)));
    }
    if (doc && typeof doc === 'object') {
      const rec = doc as Record<string, unknown>;
      const nestedList = Array.isArray(rec.messages)
        ? rec.messages
        : Array.isArray(rec.turns)
          ? rec.turns
          : Array.isArray(rec.events)
            ? rec.events
            : null;
      if (nestedList) {
        return nestedList.filter(
          (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item))
        );
      }
      return [rec];
    }
  } catch {
    // not valid JSON
  }
  return [];
}

/**
 * Harness-agnostic transcript & chat log ingestor.
 * Preserves intermediate thinking, dead-ends, decisions, and lessons learned across
 * Claude Code, Cursor, Antigravity/Gemini, Codex, Copilot, and raw human markdown notes.
 */
export function ingestTranscriptFile(store: StreamStore, options: IngestTranscriptOptions): IngestResult {
  const absPath = path.resolve(options.filePath);
  if (isSensitiveSecretFile(absPath)) {
    throw new Error(`Refusing to ingest sensitive secret/credential file as transcript: ${absPath}`);
  }
  try {
    const realPath = fs.realpathSync(absPath);
    if (isSensitiveSecretFile(realPath)) {
      throw new Error(`Refusing to ingest sensitive secret/credential file as transcript: ${absPath}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Refusing to ingest')) {
      throw err;
    }
    // Missing or unreadable path will be rejected by readTextFileSafe below
  }
  const maxBytes = options.maxFileBytes ?? 25 * 1024 * 1024;
  // FD-based safe read (O_NOFOLLOW | O_NONBLOCK): blocks symlinks, FIFOs, and oversized files atomically
  const raw = readTextFileSafe(absPath, maxBytes);
  if (raw === null) {
    throw new Error(
      `Transcript path could not be read as a regular non-symlink UTF-8 file within ${maxBytes} bytes: ${absPath}`
    );
  }

  const sessionId = options.sessionId ?? `transcript-${path.basename(absPath, path.extname(absPath))}`;
  const harness = options.harness ?? detectHarnessFromPath(absPath);

  const trimmedStart = raw.trimStart();
  const isJsonLike =
    absPath.endsWith('.jsonl') ||
    absPath.endsWith('.json') ||
    trimmedStart.startsWith('{') ||
    trimmedStart.startsWith('[');
  const eventsIngested: StreamEvent[] = [];
  let thinkingCount = 0;
  let failedAttemptCount = 0;
  let lessonCount = 0;
  let decisionCount = 0;

  if (isJsonLike) {
    const objects = parseJsonTranscriptObjects(raw);
    if (objects.length > 0 || absPath.endsWith('.jsonl') || absPath.endsWith('.json')) {
      let pendingInput = '';
      let pendingInference = '';

      for (const obj of objects) {
        const rawSource = String(obj.source ?? '').trim().toLowerCase();
        const rawType = String(obj.type ?? '').trim().toLowerCase();
        const role = String(obj.role ?? obj.source ?? obj.type ?? 'unknown').toLowerCase();
        const timestamp = normalizeIsoTimestamp(obj.created_at ?? obj.timestamp);
        const model =
          typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
        const latencyMs =
          typeof obj.latencyMs === 'number' && Number.isFinite(obj.latencyMs) && obj.latencyMs >= 0
            ? Math.round(obj.latencyMs)
            : typeof obj.latency_ms === 'number' && Number.isFinite(obj.latency_ms) && obj.latency_ms >= 0
              ? Math.round(obj.latency_ms)
              : undefined;
        const inputTokens =
          typeof (obj.input_tokens ?? obj.inputTokens) === 'number' &&
          Number.isFinite(Number(obj.input_tokens ?? obj.inputTokens)) &&
          Number(obj.input_tokens ?? obj.inputTokens) >= 0
            ? Math.round(Number(obj.input_tokens ?? obj.inputTokens))
            : undefined;
        const outputTokens =
          typeof (obj.output_tokens ?? obj.outputTokens) === 'number' &&
          Number.isFinite(Number(obj.output_tokens ?? obj.outputTokens)) &&
          Number(obj.output_tokens ?? obj.outputTokens) >= 0
            ? Math.round(Number(obj.output_tokens ?? obj.outputTokens))
            : undefined;
        const cacheReadTokens =
          typeof (obj.cache_read_tokens ?? obj.cacheReadTokens) === 'number' &&
          Number.isFinite(Number(obj.cache_read_tokens ?? obj.cacheReadTokens)) &&
          Number(obj.cache_read_tokens ?? obj.cacheReadTokens) >= 0
            ? Math.round(Number(obj.cache_read_tokens ?? obj.cacheReadTokens))
            : undefined;
        const stepIndex =
          typeof (obj.step_index ?? obj.stepIndex) === 'number' &&
          Number.isFinite(Number(obj.step_index ?? obj.stepIndex)) &&
          Number(obj.step_index ?? obj.stepIndex) >= 0
            ? Math.round(Number(obj.step_index ?? obj.stepIndex))
            : undefined;
        const rawToolCalls = Array.isArray(obj.tool_calls)
          ? obj.tool_calls
          : Array.isArray(obj.toolCalls)
            ? obj.toolCalls
            : [];
        const toolCalls = rawToolCalls
          .slice(0, 12)
          .filter((tc): tc is Record<string, unknown> => Boolean(tc && typeof tc === 'object' && !Array.isArray(tc)))
          .map((tc) => {
            const name = typeof tc.name === 'string' && tc.name.trim() ? redactSecrets(tc.name.trim()).slice(0, 96) : '';
            if (!name) return null;
            const rawArgs = tc.args === undefined || tc.args === null ? '' : typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args);
            const argsPreview = rawArgs ? redactSecrets(rawArgs).replace(/\s+/g, ' ').trim().slice(0, 180) : undefined;
            return {
              name,
              ...(argsPreview ? { argsPreview } : {}),
              status: tc.isError === true || tc.status === 'error' ? 'error' : 'ok'
            };
          })
          .filter((tc): tc is NonNullable<typeof tc> => tc !== null);

        // 1. Capture explicit intermediate thinking / inference block (redact BEFORE slicing!)
        const rawThinking =
          typeof obj.inference === 'string'
            ? obj.inference.trim()
            : typeof obj.thinking === 'string'
              ? obj.thinking.trim()
              : typeof obj.thought === 'string'
                ? obj.thought.trim()
                : typeof obj.reasoning === 'string'
                  ? obj.reasoning.trim()
                  : '';
        const thinkingText = rawThinking ? redactSecrets(rawThinking) : '';
        if (thinkingText) {
          pendingInference = pendingInference ? `${pendingInference}\n${thinkingText}` : thinkingText;
          const ev = store.append({
            type: 'chat.thinking',
            actor: { kind: 'ai-agent', id: harness, name: harness },
            harness,
            sessionId,
            timestamp,
            summary: `Thinking: ${thinkingText.slice(0, 140)}`,
            affectedPaths: extractPathsFromText(thinkingText),
            tags: ['transcript', 'thinking'],
            payload: { thought: thinkingText.slice(0, 4000), inference: thinkingText.slice(0, 4000), sourceFile: absPath },
            fallbackBlobs:
              thinkingText.length > 4000
                ? [{ key: 'fullThinking', content: thinkingText, contentType: 'text/plain; charset=utf-8' }]
                : []
          });
          eventsIngested.push(ev);
          thinkingCount++;
        }

        const explicitInput =
          typeof obj.input === 'string'
            ? obj.input.trim()
            : typeof obj.prompt === 'string'
              ? obj.prompt.trim()
              : '';
        const explicitOutput =
          typeof obj.output === 'string'
            ? obj.output.trim()
            : typeof obj.response === 'string'
              ? obj.response.trim()
              : '';
        const rawContent =
          extractContentField(obj) ||
          explicitOutput ||
          explicitInput ||
          (toolCalls.length > 0
            ? `Planner executed ${toolCalls.length} tool call(s): ${toolCalls.map((t) => t.name).join(', ')}`
            : '');
        if (!rawContent) continue;
        const contentText = redactSecrets(rawContent);
        const paths = extractPathsFromText(
          `${contentText} ${toolCalls.map((t) => t.argsPreview ?? '').join(' ')}`
        );

        // 2. Detect explicit failed attempts
        if (FAILED_HINTS.test(contentText) && contentText.length < 3000) {
          const ev = store.append({
            type: 'attempt.failed',
            actor: role.includes('user')
              ? { kind: 'human', id: 'user' }
              : { kind: 'ai-agent', id: harness },
            harness,
            sessionId,
            timestamp,
            summary: `Failed approach noted: ${contentText.slice(0, 140)}`,
            affectedPaths: paths,
            tags: ['transcript', 'failed-attempt'],
            payload: { approach: contentText.slice(0, 500), reason: contentText.slice(0, 1000) }
          });
          eventsIngested.push(ev);
          failedAttemptCount++;
        }

        // 3. Detect explicit lessons learned (unverified L4 extraction from session transcript)
        if (LESSON_HINTS.test(contentText)) {
          const ev = store.append({
            type: 'lesson.captured',
            actor: { kind: 'ai-agent', id: harness, name: `${harness} transcript` },
            harness,
            sessionId,
            timestamp,
            summary: `Lesson from ${harness}: ${contentText.slice(0, 120)}`,
            affectedPaths: paths,
            tags: ['transcript', 'lesson', harness],
            payload: {
              title: `Lesson from ${harness} (${sessionId})`,
              problem: contentText.slice(0, 600),
              rootCause: thinkingText ? thinkingText.slice(0, 600) : 'Extracted from session transcript',
              resolution: contentText.slice(0, 600),
              preventionRule: contentText.slice(0, 400),
              severity: 'medium',
              verified: false
            }
          });
          eventsIngested.push(ev);
          lessonCount++;
        }

        // 4. Detect decisions
        if (DECISION_HINTS.test(contentText)) {
          const ev = store.append({
            type: 'decision.recorded',
            actor: role.includes('user')
              ? { kind: 'human', id: 'user' }
              : { kind: 'ai-agent', id: harness },
            harness,
            sessionId,
            timestamp,
            summary: `Decision from ${harness}: ${contentText.slice(0, 120)}`,
            affectedPaths: paths,
            tags: ['transcript', 'decision', harness],
            payload: {
              title: contentText.slice(0, 100),
              decision: contentText.slice(0, 800),
              rationale: thinkingText.slice(0, 600) || 'Recorded during conversation'
            }
          });
          eventsIngested.push(ev);
          decisionCount++;
        }

        // 5. Record conversational turn with correlated prompt input / inference / output
        const isPromptExchange = Boolean(explicitInput && explicitOutput);
        const isUserTurn =
          !isPromptExchange &&
          (role.includes('user') || role.includes('human') || rawSource === 'user_explicit' || rawType === 'user_input');
        const isAssistantTurn =
          isPromptExchange ||
          role.includes('assistant') ||
          role.includes('model') ||
          role.includes('agent') ||
          rawSource === 'model' ||
          rawType === 'planner_response';

        const promptInput = isPromptExchange
          ? redactSecrets(explicitInput)
          : isUserTurn
            ? contentText
            : isAssistantTurn
              ? pendingInput
              : '';
        const promptInference = isAssistantTurn ? thinkingText || pendingInference : '';
        const promptOutput = isPromptExchange
          ? redactSecrets(explicitOutput)
          : isAssistantTurn
            ? contentText
            : '';

        if (isUserTurn) {
          pendingInput = contentText;
          pendingInference = '';
        } else if (isAssistantTurn) {
          pendingInference = '';
        }

        const turnBlobs: Array<{ key: string; content: string; contentType: string }> = [];
        if (contentText.length > 2000) {
          turnBlobs.push({ key: 'fullTurn', content: contentText, contentType: 'text/plain; charset=utf-8' });
        }
        if (promptInput.length > 4000) {
          turnBlobs.push({ key: 'promptInput', content: promptInput, contentType: 'text/plain; charset=utf-8' });
        }
        if (promptInference.length > 4000) {
          turnBlobs.push({ key: 'promptInference', content: promptInference, contentType: 'text/plain; charset=utf-8' });
        }
        if (promptOutput.length > 4000) {
          turnBlobs.push({ key: 'promptOutput', content: promptOutput, contentType: 'text/plain; charset=utf-8' });
        }

        const turnEv = store.append({
          type: 'chat.turn',
          actor: isUserTurn
            ? { kind: 'human', id: 'user' }
            : { kind: 'ai-agent', id: harness },
          harness,
          sessionId,
          timestamp,
          summary: `[${role}] ${contentText.slice(0, 140)}`,
          affectedPaths: paths,
          tags: ['transcript', 'chat', ...(isAssistantTurn || isPromptExchange ? ['prompt'] : []), harness],
          payload: {
            role,
            ...(rawSource ? { source: rawSource } : {}),
            contentExcerpt: contentText.slice(0, 2000),
            ...(promptInput ? { input: promptInput.slice(0, 4000) } : {}),
            ...(promptInference ? { inference: promptInference.slice(0, 4000) } : {}),
            ...(promptOutput ? { output: promptOutput.slice(0, 4000) } : {}),
            ...(model ? { model } : {}),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(stepIndex !== undefined ? { stepIndex } : {}),
            ...(toolCalls.length > 0 ? { toolCalls, toolCallCount: toolCalls.length } : {})
          },
          fallbackBlobs: turnBlobs
        });
        eventsIngested.push(turnEv);
      }

      return {
        filePath: absPath,
        detectedFormat: 'jsonl',
        eventsIngested,
        thinkingCount,
        failedAttemptCount,
        lessonCount,
        decisionCount
      };
    }
  }

  // Markdown / Plain text transcript ingestion (redact entire blocks BEFORE slicing!)
  const blocks = raw.split(/\n{2,}/).map((b) => redactSecrets(b.trim())).filter(Boolean);
  for (const block of blocks) {
    const paths = extractPathsFromText(block);
    if (/^(thinking|thought|analysis):/i.test(block) || THINKING_HINTS.test(block)) {
      const ev = store.append({
        type: 'chat.thinking',
        actor: { kind: 'ai-agent', id: harness },
        harness,
        sessionId,
        summary: `Thinking: ${block.slice(0, 140)}`,
        affectedPaths: paths,
        tags: ['transcript', 'thinking'],
        payload: { thought: block.slice(0, 4000) }
      });
      eventsIngested.push(ev);
      thinkingCount++;
    }
    if (/^(failed|dead[- ]end):/i.test(block) || FAILED_HINTS.test(block)) {
      const ev = store.append({
        type: 'attempt.failed',
        actor: { kind: 'human', id: 'operator' },
        harness,
        sessionId,
        summary: `Failed attempt: ${block.slice(0, 140)}`,
        affectedPaths: paths,
        tags: ['transcript', 'failed-attempt'],
        payload: { approach: block.slice(0, 400), reason: block.slice(0, 800) }
      });
      eventsIngested.push(ev);
      failedAttemptCount++;
    }
    if (/^(lesson|lesson learned):/i.test(block) || LESSON_HINTS.test(block)) {
      const ev = store.append({
        type: 'lesson.captured',
        actor: { kind: 'ai-agent', id: harness, name: `${harness} transcript` },
        harness,
        sessionId,
        summary: `Lesson: ${block.slice(0, 120)}`,
        affectedPaths: paths,
        tags: ['transcript', 'lesson'],
        payload: {
          title: block.slice(0, 90),
          problem: block.slice(0, 500),
          rootCause: 'Extracted from markdown session notes',
          resolution: block.slice(0, 500),
          preventionRule: block.slice(0, 400),
          severity: 'medium',
          verified: false
        }
      });
      eventsIngested.push(ev);
      lessonCount++;
    }
    if (/^(decision|adr):/i.test(block) || DECISION_HINTS.test(block)) {
      const ev = store.append({
        type: 'decision.recorded',
        actor: { kind: 'human', id: 'operator' },
        harness,
        sessionId,
        summary: `Decision: ${block.slice(0, 120)}`,
        affectedPaths: paths,
        tags: ['transcript', 'decision'],
        payload: {
          title: block.slice(0, 90),
          decision: block.slice(0, 600),
          rationale: 'Extracted from session transcript'
        }
      });
      eventsIngested.push(ev);
      decisionCount++;
    }
  }

  return {
    filePath: absPath,
    detectedFormat: 'markdown',
    eventsIngested,
    thinkingCount,
    failedAttemptCount,
    lessonCount,
    decisionCount
  };
}

function detectHarnessFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.includes('claude')) return 'claude-code';
  if (lower.includes('cursor')) return 'cursor';
  if (lower.includes('gemini') || lower.includes('jetski') || lower.includes('antigravity')) return 'antigravity';
  if (lower.includes('windsurf')) return 'windsurf';
  if (lower.includes('copilot')) return 'copilot';
  if (lower.includes('codex')) return 'codex';
  return 'transcript';
}

const MAX_CONTENT_EXTRACTION_DEPTH = 16;

function extractContentField(obj: Record<string, unknown>, depth = 0): string {
  if (depth >= MAX_CONTENT_EXTRACTION_DEPTH) return '';
  if (typeof obj.content === 'string') return obj.content.trim();
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof obj.message === 'string') return obj.message.trim();
  if (obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)) {
    return extractContentField(obj.message as Record<string, unknown>, depth + 1);
  }
  return '';
}

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { ReplayEngine } from '../core/replay-engine.js';
import { StreamStore } from '../core/stream-store.js';
import { generateUlid } from '../core/ulid.js';
import { validateHttpUrl } from '../utils/http.js';
import { removeHarnessPresence, writeHarnessPresence } from './presence.js';
import { rebuildFromAlphabet, stripTrailingSlashes } from './semver.js';
import {
  buildBridgeEnvelope,
  matchesBridgeFilter,
  queryBridgeEnvelopes,
  readLiveBridgeEndpoint
} from './stream-bridge.js';
import { StreamTailWatcher } from './stream-tailer.js';
import {
  BridgeEnvelope,
  BridgeTopic,
  BridgeWireServerMessage,
  PropagatedReleaseInfo
} from './types.js';

const SAFE_SSE_HOST_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-:[]';
const SAFE_SSE_PATH_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/._~-';

function rebuildSafeSseHost(hostname: string): string | null {
  if (hostname === '127.0.0.1') return '127.0.0.1';
  if (hostname === 'localhost') return 'localhost';
  if (hostname === '::1' || hostname === '[::1]') return '::1';
  const stripped =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return rebuildFromAlphabet(stripped, SAFE_SSE_HOST_ALPHABET, 253);
}

function rebuildSafeSsePath(pathname: string): string | null {
  if (!pathname.startsWith('/')) return null;
  return rebuildFromAlphabet(pathname, SAFE_SSE_PATH_ALPHABET, 256);
}

export type BridgeClientMode = 'auto' | 'socket' | 'sse' | 'direct';

export interface BridgeClientOptions {
  /** Human/tool identifier for this connected harness (e.g. 'claude-code', 'cursor', 'codex', 'cli'). */
  harness: string;
  clientId?: string;
  mode?: BridgeClientMode;
  topics?: BridgeTopic[];
  /** Replay all matching events strictly greater than `sinceSeq` upon connect (default: live from current head). */
  sinceSeq?: number;
  tags?: string[];
  pathPrefixes?: string[];
  excludeSelfHarness?: boolean;
  /** Explicit Unix socket / named pipe path (used in 'socket' mode). */
  socketPath?: string;
  /** Explicit HTTP(S) Bridge URL (base URL or `/events` URL, used in 'sse' mode). */
  httpUrl?: string;
  /** Allow loopback/private hosts when connecting via `httpUrl` (default false unless local loopback endpoint). */
  allowPrivateHosts?: boolean;
  /** Fallback poll interval for `'direct'` mode (default 150ms). */
  pollIntervalMs?: number;
  /** Keep Node.js event loop alive while connected (default false). */
  persistent?: boolean;
  /** Called immediately when a propagated lesson, Number One update, or directive arrives. */
  onEnvelope: (envelope: BridgeEnvelope) => void;
  /** Called upon initial handshake with bridge metadata. */
  onWelcome?: (info: {
    mode: Exclude<BridgeClientMode, 'auto'>;
    bridgeId: string;
    clientId: string;
    streamHeadSeq: number;
    latestRelease: PropagatedReleaseInfo | null;
  }) => void;
  /** Called on non-fatal transport errors. */
  onError?: (err: Error) => void;
}

const MAX_WIRE_LINE_BYTES = 512 * 1024;
const DEFAULT_TOPICS: BridgeTopic[] = ['lessons', 'updates'];

/**
 * Universal real-time client for any harness connecting to a Number One Bridge stream.
 * Supports automatic socket discovery, direct zero-daemon stream tailing, and HTTP Server-Sent Events (SSE).
 */
export class BridgeClient {
  public readonly clientId: string;
  private readonly store: StreamStore;
  private readonly replayEngine: ReplayEngine;
  private readonly options: BridgeClientOptions;
  private readonly topics: BridgeTopic[];
  private readonly topicSet: Set<BridgeTopic>;
  private readonly tagSet: Set<string>;
  private readonly pathPrefixes: string[];
  private readonly persistent: boolean;

  private connected = false;
  private activeMode: Exclude<BridgeClientMode, 'auto'> | null = null;
  private lastSeq: number;
  private hasExplicitSinceSeq: boolean;

  private socket: net.Socket | null = null;
  private sseReq: http.ClientRequest | null = null;
  private sseRes: http.IncomingMessage | null = null;
  private tailer: StreamTailWatcher | null = null;

  constructor(
    store: StreamStore,
    replayEngine: ReplayEngine,
    options: BridgeClientOptions
  ) {
    this.store = store;
    this.replayEngine = replayEngine;
    this.options = options;
    this.clientId = options.clientId?.trim() || `harness-${generateUlid()}`;
    this.topics =
      options.topics && options.topics.length > 0
        ? Array.from(new Set(options.topics))
        : [...DEFAULT_TOPICS];
    this.topicSet = new Set(this.topics);
    this.tagSet = new Set((options.tags ?? []).map((t) => t.toLowerCase()).filter(Boolean));
    this.pathPrefixes = (options.pathPrefixes ?? [])
      .map((p) => p.replace(/\\/g, '/'))
      .filter(Boolean);
    this.persistent = options.persistent ?? false;
    this.hasExplicitSinceSeq = options.sinceSeq !== undefined && Number.isFinite(options.sinceSeq);
    this.lastSeq = this.hasExplicitSinceSeq
      ? Math.max(0, Math.floor(options.sinceSeq!))
      : store.isInitialized()
        ? store.getHead().lastSeq
        : 0;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getMode(): Exclude<BridgeClientMode, 'auto'> | null {
    return this.activeMode;
  }

  public getLastSeq(): number {
    return this.lastSeq;
  }

  public async connect(): Promise<{ mode: Exclude<BridgeClientMode, 'auto'>; clientId: string }> {
    if (this.connected) {
      return { mode: this.activeMode ?? 'direct', clientId: this.clientId };
    }

    const requested = this.options.mode ?? 'auto';
    if (requested === 'sse') {
      await this.connectSse();
      return { mode: 'sse', clientId: this.clientId };
    }
    if (requested === 'socket') {
      await this.connectSocket();
      return { mode: 'socket', clientId: this.clientId };
    }
    if (requested === 'direct') {
      this.connectDirect();
      return { mode: 'direct', clientId: this.clientId };
    }

    // 'auto': prefer live Bridge daemon Unix socket if available, otherwise zero-daemon direct tailing
    const liveEndpoint = this.store.isInitialized() ? readLiveBridgeEndpoint(this.store) : null;
    if (liveEndpoint?.socketPath) {
      try {
        await this.connectSocket(liveEndpoint.socketPath);
        return { mode: 'socket', clientId: this.clientId };
      } catch {
        // Fall through cleanly to direct stream tailing
      }
    }
    this.connectDirect();
    return { mode: 'direct', clientId: this.clientId };
  }

  public disconnect(): void {
    this.connected = false;
    this.activeMode = null;

    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }

    if (this.sseRes) {
      try {
        this.sseRes.destroy();
      } catch {
        // ignore
      }
      this.sseRes = null;
    }
    if (this.sseReq) {
      try {
        this.sseReq.destroy();
      } catch {
        // ignore
      }
      this.sseReq = null;
    }

    if (this.tailer) {
      this.tailer.stop();
      this.tailer = null;
      removeHarnessPresence(this.store, this.clientId);
    }
  }

  private deliverEnvelope(env: BridgeEnvelope): void {
    if (env.seq <= this.lastSeq) return;
    this.lastSeq = env.seq;
    if (this.activeMode === 'socket' && this.socket && !this.socket.destroyed && this.socket.writable) {
      try {
        this.socket.write(JSON.stringify({ type: 'ack', seq: env.seq }) + '\n');
      } catch {
        // ignore
      }
    }
    try {
      this.options.onEnvelope(env);
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private connectDirect(): void {
    this.connected = true;
    this.activeMode = 'direct';

    const bridgeId = 'direct-stream';
    const headSeq = this.store.isInitialized() ? this.store.getHead().lastSeq : 0;

    if (this.store.isInitialized()) {
      try {
        writeHarnessPresence(this.store, {
          clientId: this.clientId,
          harness: this.options.harness,
          transport: 'cli',
          topics: this.topics,
          lastDeliveredSeq: this.lastSeq
        });
      } catch {
        // non-fatal
      }
    }

    this.options.onWelcome?.({
      mode: 'direct',
      bridgeId,
      clientId: this.clientId,
      streamHeadSeq: headSeq,
      latestRelease: null
    });

    if (this.hasExplicitSinceSeq && this.store.isInitialized()) {
      const catchUp = queryBridgeEnvelopes(this.store, this.replayEngine, {
        sinceSeq: this.lastSeq,
        topics: this.topics,
        tags: Array.from(this.tagSet),
        pathPrefixes: this.pathPrefixes,
        harness: this.options.harness,
        excludeSelfHarness: this.options.excludeSelfHarness,
        bridgeId
      });
      for (const env of catchUp) {
        this.deliverEnvelope(env);
      }
    }

    this.tailer = new StreamTailWatcher(this.store, {
      startFromSeq: Math.max(this.lastSeq, headSeq),
      pollIntervalMs: this.options.pollIntervalMs ?? 150,
      persistent: this.persistent,
      verifyEventHash: true,
      onEvent: (ev) => {
        const cfg = this.store.readConfig();
        const state = this.replayEngine.getCurrentState();
        const env = buildBridgeEnvelope(ev, {
          bridgeId,
          workspaceId: cfg?.workspaceId ?? 'unknown',
          workspaceName: cfg?.workspaceName ?? path.basename(this.store.workspaceRoot),
          tenantSlug: cfg?.tenant?.slug ?? state.tenant?.slug,
          primaryCategory: cfg?.stream?.primaryCategory ?? state.stream?.primaryCategory,
          categories: cfg?.stream?.categories ?? state.stream?.categories,
          state
        });
        if (
          matchesBridgeFilter(env, {
            topics: this.topicSet,
            tags: this.tagSet,
            pathPrefixes: this.pathPrefixes,
            harness: this.options.harness,
            excludeSelfHarness: this.options.excludeSelfHarness
          })
        ) {
          this.deliverEnvelope(env);
        }
      },
      onError: (err) => this.options.onError?.(err)
    });
    this.tailer.start();
  }

  private async connectSocket(overridePath?: string): Promise<void> {
    const endpoint = this.store.isInitialized() ? readLiveBridgeEndpoint(this.store) : null;
    const sockPath = overridePath ?? this.options.socketPath ?? endpoint?.socketPath;
    if (!sockPath) {
      throw new Error('No live Bridge Unix socket found. Start the bridge with `n1 bridge start`.');
    }

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(sockPath);
      if (!this.persistent) {
        sock.unref();
      }
      let settled = false;
      let chunks: Buffer[] = [];
      let bufferedBytes = 0;

      const finishReject = (err: Error) => {
        if (!settled) {
          settled = true;
          try {
            sock.destroy();
          } catch {
            // ignore
          }
          reject(err);
        } else {
          this.options.onError?.(err);
        }
      };

      sock.once('error', (err) => finishReject(err));

      sock.once('connect', () => {
        this.socket = sock;
        this.connected = true;
        this.activeMode = 'socket';

        const subFrame = {
          type: 'subscribe',
          harness: this.options.harness,
          clientId: this.clientId,
          topics: this.topics,
          ...(this.hasExplicitSinceSeq ? { sinceSeq: this.lastSeq } : {}),
          ...(this.tagSet.size > 0 ? { tags: Array.from(this.tagSet) } : {}),
          ...(this.pathPrefixes.length > 0 ? { pathPrefixes: this.pathPrefixes } : {}),
          ...(this.options.excludeSelfHarness ? { excludeSelfHarness: true } : {})
        };
        sock.write(JSON.stringify(subFrame) + '\n');
      });

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: BridgeWireServerMessage;
        try {
          msg = JSON.parse(trimmed) as BridgeWireServerMessage;
        } catch {
          return;
        }
        if (msg.type === 'welcome') {
          if (!settled) {
            settled = true;
            resolve();
          }
          this.options.onWelcome?.({
            mode: 'socket',
            bridgeId: msg.bridgeId,
            clientId: msg.clientId,
            streamHeadSeq: msg.streamHeadSeq,
            latestRelease: msg.latestRelease
          });
        } else if (msg.type === 'event' && msg.envelope) {
          this.deliverEnvelope(msg.envelope);
        } else if (msg.type === 'error') {
          this.options.onError?.(new Error(msg.message));
        }
      };

      sock.on('data', (data: Buffer) => {
        let offset = 0;
        while (offset < data.length) {
          const nlIdx = data.indexOf(0x0a, offset);
          const endIdx = nlIdx === -1 ? data.length : nlIdx;
          const segment = data.subarray(offset, endIdx);

          if (bufferedBytes + segment.length > MAX_WIRE_LINE_BYTES) {
            chunks = [];
            bufferedBytes = 0;
            this.options.onError?.(new Error('Bridge wire frame exceeded maximum line length'));
          } else {
            if (segment.length > 0) {
              chunks.push(Buffer.from(segment));
              bufferedBytes += segment.length;
            }
            if (nlIdx !== -1) {
              const line = Buffer.concat(chunks, bufferedBytes).toString('utf8');
              chunks = [];
              bufferedBytes = 0;
              processLine(line);
            }
          }
          offset = nlIdx === -1 ? data.length : nlIdx + 1;
        }
      });

      sock.on('close', () => {
        if (!settled) {
          finishReject(new Error('Bridge socket closed before welcome handshake'));
        }
        if (this.socket === sock) {
          this.socket = null;
          this.connected = false;
        }
      });
    });
  }

  private async connectSse(): Promise<void> {
    const localEndpoint = this.store.isInitialized() ? readLiveBridgeEndpoint(this.store) : null;
    const rawBase = this.options.httpUrl ?? localEndpoint?.httpUrl;
    if (!rawBase) {
      throw new Error(
        'No Bridge HTTP SSE URL provided or discovered. Start the bridge with `--http-port` or pass `--url`.'
      );
    }

    const allowPrivate =
      this.options.allowPrivateHosts ??
      Boolean(localEndpoint?.httpUrl && rawBase === localEndpoint.httpUrl);
    const validated = validateHttpUrl(rawBase, {
      allowPrivateHosts: allowPrivate,
      requireHttps: !allowPrivate
    });

    if (!validated.pathname.endsWith('/events')) {
      validated.pathname = `${stripTrailingSlashes(validated.pathname)}/events`;
    }
    const cleanHost = rebuildSafeSseHost(validated.hostname);
    if (!cleanHost) {
      throw new Error('Bridge SSE endpoint hostname failed strict allowlist validation');
    }
    const isHttps = validated.protocol === 'https:';
    const rawPort = validated.port ? Number.parseInt(validated.port, 10) : isHttps ? 443 : 80;
    if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
      throw new Error('Bridge SSE endpoint port failed strict validation');
    }
    const cleanPathBase = rebuildSafeSsePath(validated.pathname) ?? '/events';
    const queryParams = new URLSearchParams();
    queryParams.set('topics', this.topics.join(','));
    queryParams.set('harness', this.options.harness);
    queryParams.set('clientId', this.clientId);
    if (this.hasExplicitSinceSeq) {
      queryParams.set('sinceSeq', String(this.lastSeq));
    }
    if (this.tagSet.size > 0) {
      queryParams.set('tags', Array.from(this.tagSet).join(','));
    }
    if (this.pathPrefixes.length > 0) {
      queryParams.set('paths', this.pathPrefixes.join(','));
    }
    if (this.options.excludeSelfHarness) {
      queryParams.set('excludeSelf', '1');
    }
    const requestPath = `${cleanPathBase}?${queryParams.toString()}`;
    const transportMod = isHttps ? https : http;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const req = transportMod.request(
        {
          hostname: cleanHost,
          port: rawPort,
          path: requestPath,
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            ...(this.hasExplicitSinceSeq ? { 'Last-Event-ID': String(this.lastSeq) } : {})
          }
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            if (!settled) {
              settled = true;
              reject(new Error(`Bridge SSE endpoint returned HTTP ${res.statusCode ?? 'unknown'}`));
            }
            return;
          }

          this.sseRes = res;
          this.connected = true;
          this.activeMode = 'sse';

          let buffer = '';
          let currentEvent = 'message';
          let dataLines: string[] = [];

          const dispatchEvent = () => {
            if (dataLines.length === 0) return;
            const rawData = dataLines.join('\n');
            const evName = currentEvent;
            currentEvent = 'message';
            dataLines = [];
            try {
              const parsed = JSON.parse(rawData) as Record<string, unknown>;
              if (evName === 'welcome') {
                if (!settled) {
                  settled = true;
                  resolve();
                }
                this.options.onWelcome?.({
                  mode: 'sse',
                  bridgeId: String(parsed.bridgeId ?? ''),
                  clientId: String(parsed.clientId ?? this.clientId),
                  streamHeadSeq: Number(parsed.streamHeadSeq ?? 0),
                  latestRelease: (parsed.latestRelease as PropagatedReleaseInfo | null) ?? null
                });
              } else {
                this.deliverEnvelope(parsed as unknown as BridgeEnvelope);
              }
            } catch {
              // ignore malformed SSE frame
            }
          };

          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buffer += chunk;
            if (buffer.length > MAX_WIRE_LINE_BYTES * 2) {
              buffer = '';
              this.options.onError?.(new Error('SSE receive buffer exceeded safety limit'));
              return;
            }
            let nlIdx: number;
            while ((nlIdx = buffer.indexOf('\n')) !== -1) {
              const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, '');
              buffer = buffer.slice(nlIdx + 1);
              if (rawLine === '') {
                dispatchEvent();
              } else if (rawLine.startsWith(':')) {
                // SSE comment / heartbeat
              } else if (rawLine.startsWith('event:')) {
                currentEvent = rawLine.slice(6).trim();
              } else if (rawLine.startsWith('data:')) {
                dataLines.push(rawLine.slice(5).trimStart());
              }
            }
          });

          res.on('close', () => {
            if (!settled) {
              settled = true;
              reject(new Error('Bridge SSE stream closed before welcome event'));
            }
            if (this.sseRes === res) {
              this.sseRes = null;
              this.connected = false;
            }
          });

          res.on('error', (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            } else {
              this.options.onError?.(err);
            }
          });
        }
      );

      this.sseReq = req;
      if (!this.persistent) {
        req.on('socket', (s) => s.unref());
      }
      req.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.options.onError?.(err);
        }
      });
      req.end();
    });
  }
}

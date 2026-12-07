// Audio streaming over Sparkle's audio WebSocket: the wire protocol, the PCM16 worklet and one
// source's socket with its keepalives, reconnects and stop handshake. Nothing here touches media
// devices or the Web Audio graph, which `browser.ts` owns, so it runs under test without a browser.
// The socket's messages aren't part of the OpenAPI spec, which describes HTTP only, so their types
// are written here against the protocol page in the docs.
import { retryDelay, sleep } from "./core.js";

/** `local` is the person running the capture (the mic), `remote` everyone else (the tab). */
export type AudioSource = "local" | "remote";

/** The rates the API accepts; any other is resampled to 48000 before it is sent. */
export const AUDIO_SAMPLE_RATES = [16000, 24000, 44100, 48000] as const;
export type AudioSampleRate = (typeof AUDIO_SAMPLE_RATES)[number];

/**
 * What `recordAudio` passes to `getSession`. Your backend hands everything but `conversationId` to
 * `conversations.audio.createSession`.
 */
export interface AudioSessionRequest {
  conversationId: string;
  source: AudioSource;
  encoding: "linear16";
  sample_rate: AudioSampleRate;
  language?: string;
}

/** A finished turn. The API has stored it already: don't send it again as a turn of your own. */
export interface AudioTurn {
  id: string;
  /**
   * `local`, and `remote` or `remote_{n}` when the transcriber tells remote speakers apart. `name`
   * is null when the turn has none.
   */
  speaker: { key: string; name: string | null };
  text: string;
  /** Seconds on the conversation's clock. */
  start_s: number;
  end_s: number;
}

export type AudioServerMessage =
  | { type: "ready" }
  | { type: "interim"; source: AudioSource; text: string }
  | { type: "turn"; turn: AudioTurn }
  | { type: "error"; code: string; message: string }
  | { type: "closed" };

/**
 * One socket's state: `connecting` until the API says ready, `live` while audio flows,
 * `reconnecting` after a drop, and `stopped` for good.
 */
export type AudioState = "connecting" | "live" | "reconnecting" | "stopped";

/**
 * What went wrong with a capture. `code` is the API's own code when it refused (a session your
 * backend couldn't mint carries the code of the error it threw), or one of the SDK's:
 *
 * - `audio.unsupported`: the browser lacks getUserMedia, AudioWorklet or WebSocket
 * - `audio.permission_denied`: the person refused the microphone or cancelled the tab picker
 * - `audio.no_microphone`: no input device
 * - `audio.no_tab_audio`: the shared tab or screen carries no audio
 * - `audio.capture_failed`: any other failure to open a device
 * - `audio.session_failed`: `getSession` threw an error without a code
 * - `audio.connection_failed`: the first connection closed before the API said ready
 */
export class SparkleAudioError extends Error {
  override readonly name = "SparkleAudioError";
  readonly code: string;
  /** The source it concerns; undefined when it concerns the whole capture. */
  readonly source: AudioSource | undefined;

  constructor(code: string, message: string, source?: AudioSource, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.source = source;
  }
}

/** A server message, or undefined for anything else, a type this SDK doesn't know included. */
export function parseAudioMessage(data: unknown): AudioServerMessage | undefined {
  if (typeof data !== "string") return undefined;
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(message)) return undefined;
  switch (message.type) {
    case "ready":
    case "closed":
      return { type: message.type };
    case "interim":
      return (message.source === "local" || message.source === "remote") &&
        typeof message.text === "string"
        ? { type: "interim", source: message.source, text: message.text }
        : undefined;
    case "turn":
      return isTurn(message.turn) ? { type: "turn", turn: message.turn } : undefined;
    case "error":
      return typeof message.code === "string"
        ? {
            type: "error",
            code: message.code,
            message: typeof message.message === "string" ? message.message : message.code,
          }
        : undefined;
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTurn(value: unknown): value is AudioTurn {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.text === "string" &&
    typeof value.start_s === "number" &&
    typeof value.end_s === "number" &&
    isRecord(value.speaker) &&
    typeof value.speaker.key === "string"
  );
}

/** About 100 ms of audio per frame, as the protocol asks. */
export function chunkSamples(rate: number): number {
  return Math.round(rate / 10);
}

export const WORKLET_PROCESSOR = "sparkle-pcm16";

/**
 * The AudioWorklet module, loaded from a Blob URL so customers host no extra file. It is a string,
 * not a function's source: a customer's bundler may transpile or minify a function into code that
 * calls helpers the worklet scope doesn't have. It mixes each render quantum down to mono,
 * resamples linearly when the input rate differs from the declared one, and posts every ~100 ms
 * as an ArrayBuffer of PCM16 little-endian samples, transferred.
 */
export const WORKLET_SOURCE = String.raw`
function downmix(channels) {
  const first = channels[0];
  if (channels.length === 1) return first;
  const mono = new Float32Array(first.length);
  for (const channel of channels) {
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i];
  }
  for (let i = 0; i < mono.length; i++) mono[i] /= channels.length;
  return mono;
}

class PcmChunker {
  constructor(inputRate, outputRate, chunkSamples) {
    this.step = inputRate / outputRate;
    this.chunkSamples = chunkSamples;
    this.view = new DataView(new ArrayBuffer(chunkSamples * 2));
    this.filled = 0;
    // The next output sample's position in the current block; -1 is the previous block's last.
    this.position = 0;
    this.last = 0;
  }

  // Takes a block of mono samples and returns the chunks it completed.
  push(samples) {
    const done = [];
    const n = samples.length;
    if (n === 0) return done;
    while (this.position <= n - 1) {
      const index = Math.floor(this.position);
      const fraction = this.position - index;
      const a = index < 0 ? this.last : samples[index];
      const b = fraction === 0 ? a : samples[index + 1];
      this.write(a + (b - a) * fraction, done);
      this.position += this.step;
    }
    this.position -= n;
    this.last = samples[n - 1];
    return done;
  }

  write(sample, done) {
    const s = Math.max(-1, Math.min(1, sample));
    this.view.setInt16(this.filled * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    this.filled++;
    if (this.filled === this.chunkSamples) {
      done.push(this.view.buffer);
      this.view = new DataView(new ArrayBuffer(this.chunkSamples * 2));
      this.filled = 0;
    }
  }
}

if (typeof registerProcessor === "function") {
  registerProcessor(
    "${WORKLET_PROCESSOR}",
    class extends AudioWorkletProcessor {
      constructor(options) {
        super();
        const { inputRate, outputRate, chunkSamples } = options.processorOptions;
        this.chunker = new PcmChunker(inputRate, outputRate, chunkSamples);
      }

      process(inputs) {
        const channels = inputs[0];
        if (channels && channels.length > 0) {
          for (const chunk of this.chunker.push(downmix(channels))) {
            this.port.postMessage(chunk, [chunk]);
          }
        }
        return true;
      }
    }
  );
}
`;

/** The part of a WebSocket an AudioSocket uses. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason: string }) => void
  ): void;
}

const OPEN = 1;
const NORMAL_CLOSURE = 1000;

const SOURCE_STREAMING = "conflict.audio_source_streaming";

// Endings a new socket continues from: the transcriber unreachable, turns arriving faster than they
// are stored, the plan's per-socket time limit, and the source still held by a socket that dropped.
// The server going away (close 1001, no code) and a drop are retried too.
const RETRYABLE_CODES = new Set([
  "bad_gateway.transcription",
  "audio.backpressure",
  "audio.session_limit",
  SOURCE_STREAMING,
]);

export interface AudioSocketOptions {
  source: AudioSource;
  /** Mints a session; called again for every reconnect, since a token is single-use. */
  session: () => Promise<{ url: string }>;
  open: (url: string) => SocketLike;
  onInterim: (text: string) => void;
  onTurn: (turn: AudioTurn) => void;
  onError: (error: SparkleAudioError) => void;
  onState: (state: AudioState) => void;
  keepaliveMs?: number;
  stopTimeoutMs?: number;
  backoffMs?: (failures: number) => number;
  /** How long to keep retrying while the source is still streaming elsewhere; 35 seconds. */
  leaseWaitMs?: number;
}

/**
 * One source's connection. Audio sent while it isn't live, or while paused, is dropped: the
 * transcript has a gap rather than a burst of stale speech.
 *
 * After the API has said ready once, a drop, the server going away and the retryable error codes
 * reconnect with backoff on a fresh session. Before that, any failure stops it, except that the
 * source is still streaming: a socket that dropped holds the source for up to 30 seconds, so that
 * refusal is retried, live or not, for up to `leaseWaitMs`. Any other error code, or a session the
 * backend refuses for good, stops it with `onError`.
 */
export class AudioSocket {
  readonly source: AudioSource;
  #state: AudioState = "connecting";
  #paused = false;
  #socket: SocketLike | undefined;
  #ready = false;
  #wasLive = false;
  #audioSinceTick = false;
  #failures = 0;
  // When the source was first refused as still streaming, since the last ready.
  #leaseWaitSince: number | undefined;
  // Set once stop begins or the source stops for good: no reconnect after it.
  #done = false;
  #onClosed: (() => void) | undefined;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  readonly #stopping = new AbortController();
  readonly #options: AudioSocketOptions;

  constructor(options: AudioSocketOptions) {
    this.source = options.source;
    this.#options = options;
  }

  get state(): AudioState {
    return this.#state;
  }

  start(): void {
    const keepaliveMs = this.#options.keepaliveMs ?? 5000;
    this.#keepalive = setInterval(() => {
      if (this.#ready && !this.#audioSinceTick) this.#sendText({ type: "keepalive" });
      this.#audioSinceTick = false;
    }, keepaliveMs);
    void this.#connect();
  }

  send(chunk: ArrayBuffer): void {
    if (this.#paused || !this.#ready || this.#socket?.readyState !== OPEN) return;
    this.#socket.send(chunk);
    this.#audioSinceTick = true;
  }

  /** Audio is dropped and keepalives hold the socket open until `resume`. */
  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
  }

  /** Best effort and synchronous, for a page being unloaded. */
  sendStop(): void {
    this.#sendText({ type: "stop" });
  }

  /**
   * Asks the API to flush the last words and close, and waits for it: its last turns still arrive
   * through `onTurn`. Gives up after five seconds.
   */
  async stop(): Promise<void> {
    if (this.#state === "stopped") return;
    this.#done = true;
    this.#stopping.abort();
    const socket = this.#socket;
    if (socket?.readyState === OPEN) {
      const closed = new Promise<void>((resolve) => {
        this.#onClosed = resolve;
      });
      this.sendStop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.#options.stopTimeoutMs ?? 5000);
        }),
      ]);
      clearTimeout(timer);
    }
    this.#finish();
  }

  async #connect(): Promise<void> {
    for (;;) {
      if (this.#done) return this.#finish();
      this.#setState(this.#wasLive ? "reconnecting" : "connecting");
      let url: string;
      try {
        ({ url } = await this.#options.session());
      } catch (caught) {
        if (this.#done) return this.#finish();
        const error = sessionError(caught, this.source);
        const retry =
          error.code === SOURCE_STREAMING
            ? this.#awaitingLease()
            : this.#wasLive && isRetryable(caught, error.code);
        if (!retry) {
          this.#options.onError(error);
          return this.#finish();
        }
        if (await this.#backoff()) continue;
        return this.#finish();
      }
      if (this.#done) return this.#finish();
      let socket: SocketLike;
      try {
        // A getSession that resolves with a problem body instead of throwing has no url.
        if (typeof url !== "string") throw new TypeError("getSession resolved without a url.");
        socket = this.#options.open(url);
      } catch (caught) {
        this.#options.onError(
          new SparkleAudioError(
            "audio.connection_failed",
            caught instanceof Error ? caught.message : "Couldn't open the audio connection.",
            this.source,
            caught
          )
        );
        return this.#finish();
      }
      this.#listen(socket);
      return;
    }
  }

  #listen(socket: SocketLike): void {
    this.#socket = socket;
    this.#ready = false;
    // The API's error message; the server's close frame follows it, and decides what happens.
    let ended: { code: string; message: string } | undefined;
    socket.addEventListener("message", (event) => {
      if (socket !== this.#socket) return;
      const message = parseAudioMessage(event.data);
      switch (message?.type) {
        case "ready":
          this.#ready = true;
          this.#wasLive = true;
          this.#failures = 0;
          this.#leaseWaitSince = undefined;
          this.#setState("live");
          break;
        case "interim":
          this.#options.onInterim(message.text);
          break;
        case "turn":
          this.#options.onTurn(message.turn);
          break;
        case "error":
          ended = { code: message.code, message: message.message };
          break;
        case "closed":
          // After a stop, or before the server goes away (close 1001), which reconnects.
          this.#onClosed?.();
          break;
        case undefined:
          break;
      }
    });
    socket.addEventListener("close", (event) => {
      if (socket !== this.#socket) return;
      this.#ready = false;
      this.#onClosed?.();
      // The server repeats the error's code as the close reason, so a lost message still names it.
      const code = ended?.code ?? (event.reason || undefined);
      const error =
        code === undefined
          ? undefined
          : new SparkleAudioError(code, ended?.message ?? code, this.source);
      if (error && !RETRYABLE_CODES.has(error.code)) {
        this.#options.onError(error);
        return this.#finish();
      }
      if (this.#done || (!error && event.code === NORMAL_CLOSURE)) return this.#finish();
      const retry = error?.code === SOURCE_STREAMING ? this.#awaitingLease() : this.#wasLive;
      if (!retry) {
        this.#options.onError(
          error ??
            new SparkleAudioError(
              "audio.connection_failed",
              "The audio connection closed before the API was ready.",
              this.source
            )
        );
        return this.#finish();
      }
      void this.#backoff().then((again) => (again ? this.#connect() : this.#finish()));
    });
  }

  /** Whether a refusal because the source is still streaming is within the wait for its lease. */
  #awaitingLease(): boolean {
    const now = Date.now();
    this.#leaseWaitSince ??= now;
    return now - this.#leaseWaitSince < (this.#options.leaseWaitMs ?? 35_000);
  }

  /** Waits out the next backoff; false when stop came first. */
  async #backoff(): Promise<boolean> {
    this.#setState(this.#wasLive ? "reconnecting" : "connecting");
    const delay = (this.#options.backoffMs ?? ((n) => retryDelay(undefined, n)))(this.#failures);
    this.#failures++;
    try {
      await sleep(delay, this.#stopping.signal);
      return true;
    } catch {
      return false;
    }
  }

  #sendText(message: { type: "keepalive" | "stop" }): void {
    if (this.#socket?.readyState === OPEN) this.#socket.send(JSON.stringify(message));
  }

  #finish(): void {
    if (this.#state === "stopped") return;
    this.#done = true;
    this.#ready = false;
    clearInterval(this.#keepalive);
    this.#stopping.abort();
    this.#socket?.close();
    this.#setState("stopped");
  }

  #setState(state: AudioState): void {
    if (state === this.#state) return;
    this.#state = state;
    this.#options.onState(state);
  }
}

// What getSession threw: a SparkleError, the API's problem body, or anything else.
function sessionError(caught: unknown, source: AudioSource): SparkleAudioError {
  const code = isRecord(caught) && typeof caught.code === "string" ? caught.code : undefined;
  const message =
    caught instanceof Error ? caught.message : "Couldn't get an audio session from the backend.";
  return new SparkleAudioError(code ?? "audio.session_failed", message, source, caught);
}

// No status means no response, which may come back; a 4xx other than 408 and 429 won't, and nor
// will a deployment that transcribes no audio.
function isRetryable(caught: unknown, code: string): boolean {
  const status = isRecord(caught) && typeof caught.status === "number" ? caught.status : 0;
  return (
    status === 0 ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && code !== "audio.not_configured")
  );
}

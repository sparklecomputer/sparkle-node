/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AudioSocketOptions,
  AudioSocket,
  type AudioState,
  type AudioTurn,
  chunkSamples,
  parseAudioMessage,
  type SocketLike,
  type SparkleAudioError,
  WORKLET_PROCESSOR,
  WORKLET_SOURCE,
} from "./audio.js";
import { SparkleError } from "./errors.js";

interface Chunker {
  push(samples: Float32Array): ArrayBuffer[];
}
interface WorkletScope {
  downmix: (channels: Float32Array[]) => Float32Array;
  PcmChunker: new (inputRate: number, outputRate: number, chunkSamples: number) => Chunker;
}
interface Processor {
  process(inputs: Float32Array[][]): boolean;
}

/**
 * Runs the worklet module as an AudioWorkletGlobalScope would, with a fake registerProcessor and
 * AudioWorkletProcessor, and hands back its helpers and the processor it registered.
 */
async function loadWorklet() {
  const registered = new Map<string, new (options: unknown) => Processor>();
  const posted: { message: unknown; transfer: unknown[] }[] = [];
  class FakeProcessor {
    port = {
      postMessage: (message: unknown, transfer: unknown[]) => posted.push({ message, transfer }),
    };
  }
  Object.assign(globalThis, {
    registerProcessor: (name: string, processor: new (options: unknown) => Processor) =>
      registered.set(name, processor),
    AudioWorkletProcessor: FakeProcessor,
  });
  const path = join(await mkdtemp(join(tmpdir(), "sparkle-worklet-")), "worklet.mjs");
  await writeFile(path, `${WORKLET_SOURCE}\nexport { downmix, PcmChunker };`);
  const scope = (await import(path)) as WorkletScope;
  await rm(dirname(path), { recursive: true });
  return { downmix: scope.downmix, PcmChunker: scope.PcmChunker, registered, posted };
}

function samples(buffer: ArrayBuffer): number[] {
  const view = new DataView(buffer);
  return Array.from({ length: buffer.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true));
}

const worklet = await loadWorklet();

describe("the PCM16 worklet", () => {
  it("averages channels to mono", () => {
    const mono = worklet.downmix([new Float32Array([1, 0.5, -1]), new Float32Array([0, 0.5, 1])]);

    expect(Array.from(mono)).toEqual([0.5, 0.5, 0]);
  });

  it("converts to little-endian 16-bit, clipping past full scale", () => {
    const chunker = new worklet.PcmChunker(16000, 16000, 6);

    const [chunk] = chunker.push(new Float32Array([0, 1, -1, 2, -3, 0.5]));

    expect(chunk?.byteLength).toBe(12);
    expect(new Uint8Array(chunk ?? new ArrayBuffer(0)).slice(2, 4)).toEqual(
      new Uint8Array([0xff, 0x7f])
    );
    expect(samples(chunk ?? new ArrayBuffer(0))).toEqual([0, 32767, -32768, 32767, -32768, 16383]);
  });

  it("posts a chunk every ~100 ms across render quanta, holding the remainder", () => {
    const chunker = new worklet.PcmChunker(48000, 48000, chunkSamples(48000));
    const quantum = new Float32Array(128).fill(0.25);

    const chunks = Array.from({ length: 76 }, () => chunker.push(quantum)).flat();

    // 76 × 128 = 9,728 samples: two chunks of 4,800, and 128 held for the next.
    expect(chunks.map((chunk) => chunk.byteLength)).toEqual([9600, 9600]);
    expect(chunker.push(new Float32Array(4672)).length).toBe(1);
  });

  it("resamples to the declared rate", () => {
    const chunker = new worklet.PcmChunker(96000, 48000, 4);

    const [chunk] = chunker.push(new Float32Array([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]));

    // Every other sample: positions 0, 2, 4 and 6.
    expect(samples(chunk ?? new ArrayBuffer(0))).toEqual([0, 6553, 13106, 19660]);
  });

  it("interpolates across the boundary between quanta", () => {
    const chunker = new worklet.PcmChunker(32000, 48000, 3);

    expect(chunker.push(new Float32Array([0, 0.3]))).toEqual([]);
    const [chunk] = chunker.push(new Float32Array([0.6, 0.9]));

    // Positions 0, 2/3, 4/3: the last falls between the first block's end and the second's start.
    expect(samples(chunk ?? new ArrayBuffer(0))).toEqual([0, 6553, 13106]);
  });

  it("registers a processor that posts transferred chunks", () => {
    const Processor = worklet.registered.get(WORKLET_PROCESSOR);
    if (!Processor) throw new Error("no processor registered");
    const processor = new Processor({
      processorOptions: { inputRate: 48000, outputRate: 48000, chunkSamples: 256 },
    });
    const left = new Float32Array(128).fill(0.5);
    const right = new Float32Array(128).fill(-0.5);

    expect(processor.process([[left, right]])).toBe(true);
    expect(processor.process([[]])).toBe(true);
    processor.process([[left, left]]);

    expect(worklet.posted).toHaveLength(1);
    const { message, transfer } = worklet.posted[0] ?? {};
    expect(transfer).toEqual([message]);
    const pcm = samples(message as ArrayBuffer);
    expect(pcm.slice(0, 128).every((s) => s === 0)).toBe(true);
    expect(pcm.slice(128).every((s) => s === 16383)).toBe(true);
  });
});

describe("parseAudioMessage", () => {
  const turn: AudioTurn = {
    id: "t_1",
    speaker: { key: "remote_1", name: "Speaker 1" },
    text: "Let's ship it Friday.",
    start_s: 4.2,
    end_s: 6,
  };

  it("reads each server message", () => {
    expect(parseAudioMessage('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(parseAudioMessage('{"type":"interim","source":"remote","text":"let\'s"}')).toEqual({
      type: "interim",
      source: "remote",
      text: "let's",
    });
    expect(parseAudioMessage(JSON.stringify({ type: "turn", turn }))).toEqual({
      type: "turn",
      turn,
    });
    expect(parseAudioMessage('{"type":"error","code":"audio.idle","message":"Idle."}')).toEqual({
      type: "error",
      code: "audio.idle",
      message: "Idle.",
    });
    expect(parseAudioMessage('{"type":"closed"}')).toEqual({ type: "closed" });
  });

  it("ignores binary data, broken JSON, unknown types and malformed fields", () => {
    expect(parseAudioMessage(new ArrayBuffer(2))).toBeUndefined();
    expect(parseAudioMessage("{")).toBeUndefined();
    expect(parseAudioMessage('{"type":"speech_started"}')).toBeUndefined();
    expect(parseAudioMessage('{"type":"interim","source":"mic","text":"x"}')).toBeUndefined();
    expect(parseAudioMessage('{"type":"turn","turn":{"id":"t_1"}}')).toBeUndefined();
  });
});

type CloseEvent = { code: number; reason: string };

class FakeSocket implements SocketLike {
  readyState = 0;
  readonly sent: Array<string | ArrayBuffer> = [];
  readonly #onMessage: ((event: { data: unknown }) => void)[] = [];
  readonly #onClose: ((event: CloseEvent) => void)[] = [];
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void;
  addEventListener(
    type: "message" | "close",
    listener: ((event: { data: unknown }) => void) & ((event: CloseEvent) => void)
  ) {
    (type === "message" ? this.#onMessage : this.#onClose).push(listener);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  /** The client's close: no status is sent, which the browser reports as 1005. */
  close(): void {
    this.serverClose(1005, "");
  }

  /** The server accepts the connection and says ready. */
  accept(): void {
    this.readyState = 1;
    this.receive({ type: "ready" });
  }

  receive(message: object): void {
    for (const listener of this.#onMessage) listener({ data: JSON.stringify(message) });
  }

  /** The server sends an error message, then closes with its code as the reason. */
  fail(status: number, code: string): void {
    this.receive({ type: "error", code, message: `Failed: ${code}.` });
    this.serverClose(status, code);
  }

  serverClose(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => {
      for (const listener of this.#onClose) listener({ code, reason });
    });
  }

  /** The connection drops without a word. */
  drop(): void {
    this.serverClose(1006, "");
  }

  texts(): unknown[] {
    return this.sent
      .filter((data) => typeof data === "string")
      .map((data) => JSON.parse(data) as unknown);
  }
}

function harness(overrides: Partial<AudioSocketOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const states: AudioState[] = [];
  const errors: SparkleAudioError[] = [];
  const turns: AudioTurn[] = [];
  const interims: string[] = [];
  let minted = 0;
  const socket = new AudioSocket({
    source: "local",
    session: () => Promise.resolve({ url: `wss://api.test/audio?token=tok_${++minted}` }),
    open: (url) => {
      const fake = new FakeSocket(url);
      sockets.push(fake);
      return fake;
    },
    onInterim: (text) => interims.push(text),
    onTurn: (turn) => turns.push(turn),
    onError: (error) => errors.push(error),
    onState: (state) => states.push(state),
    keepaliveMs: 10,
    stopTimeoutMs: 50,
    backoffMs: () => 0,
    ...overrides,
  });
  const opened = async (count: number) => {
    for (let i = 0; i < 50 && sockets.length < count; i++) await Bun.sleep(1);
    const last = sockets[count - 1];
    if (!last) throw new Error(`socket ${count} never opened`);
    return last;
  };
  return { socket, sockets, states, errors, turns, interims, opened };
}

const audio = () => new Int16Array(1600).buffer;

const sourceStreaming = new SparkleError({
  type: "about:blank",
  title: "Conflict",
  status: 409,
  detail: "The conversation's local audio is already streaming.",
  code: "conflict.audio_source_streaming",
  requestId: undefined,
  retryAfter: undefined,
});

describe("AudioSocket", () => {
  it("sends audio only once the API is ready, and drops it while paused", async () => {
    const { socket, opened, states } = harness();
    socket.start();
    const ws = await opened(1);

    socket.send(audio());
    ws.accept();
    socket.send(audio());
    socket.pause();
    socket.send(audio());
    socket.resume();
    socket.send(audio());

    expect(ws.sent.filter((data) => data instanceof ArrayBuffer)).toHaveLength(2);
    expect(states).toEqual(["live"]);
    await socket.stop();
  });

  it("sends keepalives while no audio flows, and none while it does", async () => {
    const { socket, opened } = harness();
    socket.start();
    const ws = await opened(1);
    ws.accept();

    socket.pause();
    await Bun.sleep(35);
    const whilePaused = ws.texts().length;
    socket.resume();
    socket.send(audio());
    const flowing = setInterval(() => socket.send(audio()), 2);
    await Bun.sleep(35);
    clearInterval(flowing);

    expect(whilePaused).toBeGreaterThanOrEqual(2);
    expect(ws.texts()).toEqual(Array.from({ length: whilePaused }, () => ({ type: "keepalive" })));
    await socket.stop();
  });

  it("passes interim text and turns through", async () => {
    const { socket, opened, interims, turns } = harness();
    socket.start();
    const ws = await opened(1);
    ws.accept();
    const turn = {
      id: "t_1",
      speaker: { key: "local", name: "You" },
      text: "Ship it.",
      start_s: 1,
      end_s: 2,
    };

    ws.receive({ type: "interim", source: "local", text: "ship" });
    ws.receive({ type: "turn", turn });

    expect(interims).toEqual(["ship"]);
    expect(turns).toEqual([turn]);
    await socket.stop();
  });

  it("reconnects after a drop on a freshly minted session, dropping audio while down", async () => {
    const { socket, opened, states } = harness();
    socket.start();
    const first = await opened(1);
    first.accept();

    first.drop();
    socket.send(audio());
    const second = await opened(2);
    socket.send(audio());
    second.accept();
    socket.send(audio());

    expect(first.url).toEndWith("token=tok_1");
    expect(second.url).toEndWith("token=tok_2");
    expect(second.sent.filter((data) => data instanceof ArrayBuffer)).toHaveLength(1);
    expect(states).toEqual(["live", "reconnecting", "live"]);
    await socket.stop();
  });

  it("keeps retrying a reconnect whose session fails on the network, until one works", async () => {
    let calls = 0;
    const { socket, opened, errors } = harness({
      session: () =>
        ++calls === 2
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Promise.resolve({ url: `wss://api.test/audio?token=tok_${calls}` }),
    });
    socket.start();
    (await opened(1)).accept();

    (await opened(1)).drop();
    const second = await opened(2);

    expect(second.url).toEndWith("token=tok_3");
    expect(errors).toEqual([]);
    await socket.stop();
  });

  it("stops on a session the backend refuses, with the backend's code", async () => {
    const refusal = new SparkleError({
      type: "about:blank",
      title: "Service Unavailable",
      status: 503,
      detail: "Audio transcription isn't configured.",
      code: "audio.not_configured",
      requestId: undefined,
      retryAfter: undefined,
    });
    const { socket, sockets, errors, states } = harness({ session: () => Promise.reject(refusal) });

    socket.start();
    await Bun.sleep(5);

    expect(sockets).toHaveLength(0);
    expect(errors.map((e) => [e.code, e.source, e.cause])).toEqual([
      ["audio.not_configured", "local", refusal],
    ]);
    expect(states).toEqual(["stopped"]);
  });

  it("stops with an error when getSession resolves without a url", async () => {
    const { socket, sockets, errors, states } = harness({
      session: () =>
        Promise.resolve(JSON.parse('{"code":"audio.not_configured"}') as { url: string }),
    });

    socket.start();
    await Bun.sleep(5);

    expect(sockets).toHaveLength(0);
    expect(errors.map((e) => e.code)).toEqual(["audio.connection_failed"]);
    expect(states).toEqual(["stopped"]);
  });

  it("stops on an error before the first ready, even one it retries once live", async () => {
    const { socket, sockets, opened, errors, states } = harness();
    socket.start();
    const ws = await opened(1);
    ws.readyState = 1;

    ws.fail(1011, "bad_gateway.transcription");
    await Bun.sleep(5);

    expect(errors.map((e) => [e.code, e.message])).toEqual([
      ["bad_gateway.transcription", "Failed: bad_gateway.transcription."],
    ]);
    expect(sockets).toHaveLength(1);
    expect(states).toEqual(["stopped"]);
  });

  it("waits out a source still held by a dropped socket, before and after ready", async () => {
    let calls = 0;
    const { socket, opened, errors, states } = harness({
      session: () =>
        ++calls <= 2 || calls === 4
          ? Promise.reject(sourceStreaming)
          : Promise.resolve({ url: `wss://api.test/audio?token=tok_${calls}` }),
    });
    socket.start();

    const first = await opened(1);
    first.accept();
    first.drop();
    (await opened(2)).accept();

    expect(errors).toEqual([]);
    expect(states).toEqual(["live", "reconnecting", "live"]);
    await socket.stop();
  });

  it("gives up on a source still streaming after the lease wait", async () => {
    const { socket, sockets, errors, states } = harness({
      leaseWaitMs: 20,
      backoffMs: () => 5,
      session: () => Promise.reject(sourceStreaming),
    });

    socket.start();
    await Bun.sleep(60);

    expect(sockets).toHaveLength(0);
    expect(errors.map((e) => [e.code, e.source])).toEqual([
      ["conflict.audio_source_streaming", "local"],
    ]);
    expect(states).toEqual(["stopped"]);
  });

  it("stops without reconnecting when the first connection closes before ready", async () => {
    const { socket, opened, errors, states } = harness();
    socket.start();

    (await opened(1)).drop();
    await Bun.sleep(5);

    expect(errors.map((e) => e.code)).toEqual(["audio.connection_failed"]);
    expect(states).toEqual(["stopped"]);
  });

  it.each([
    [1003, "audio.invalid_message"],
    [1008, "audio.idle_timeout"],
    [1008, "conflict.conversation_ended"],
    [1009, "audio.frame_too_large"],
    [1011, "internal.server_error"],
  ])("stops without reconnecting on close %i with %s", async (status, code) => {
    const { socket, sockets, opened, errors, states } = harness();
    socket.start();
    const ws = await opened(1);
    ws.accept();

    ws.fail(status, code);
    await Bun.sleep(5);

    expect(errors.map((e) => [e.code, e.message])).toEqual([[code, `Failed: ${code}.`]]);
    expect(sockets).toHaveLength(1);
    expect(states).toEqual(["live", "stopped"]);
  });

  it.each([
    [1008, "audio.session_limit"],
    [1008, "conflict.audio_source_streaming"],
    [1011, "bad_gateway.transcription"],
    [1013, "audio.backpressure"],
  ])("continues on a new socket after close %i with %s, without an error", async (status, code) => {
    const { socket, opened, errors, states } = harness();
    socket.start();
    const first = await opened(1);
    first.accept();

    first.fail(status, code);
    (await opened(2)).accept();

    expect(errors).toEqual([]);
    expect(states).toEqual(["live", "reconnecting", "live"]);
    await socket.stop();
  });

  it("reads the code from the close reason when the error message never arrived", async () => {
    const { socket, opened, errors } = harness();
    socket.start();
    const ws = await opened(1);
    ws.accept();

    ws.serverClose(1008, "audio.idle_timeout");
    await Bun.sleep(5);

    expect(errors.map((e) => e.code)).toEqual(["audio.idle_timeout"]);
  });

  it("reconnects when the server goes away after saying closed", async () => {
    const { socket, opened, errors, states } = harness();
    socket.start();
    const first = await opened(1);
    first.accept();

    first.receive({ type: "closed" });
    first.serverClose(1001, "");
    (await opened(2)).accept();

    expect(errors).toEqual([]);
    expect(states).toEqual(["live", "reconnecting", "live"]);
    await socket.stop();
  });

  it("stop sends stop, delivers the flushed turns, and waits for closed", async () => {
    const { socket, opened, turns, states } = harness({ stopTimeoutMs: 1000 });
    socket.start();
    const ws = await opened(1);
    ws.accept();

    let stopped = false;
    const stopping = socket.stop().then(() => (stopped = true));
    await Bun.sleep(5);
    const beforeClosed = stopped;
    ws.receive({
      type: "turn",
      turn: {
        id: "t_9",
        speaker: { key: "local", name: "You" },
        text: "Bye.",
        start_s: 9,
        end_s: 10,
      },
    });
    ws.receive({ type: "closed" });
    await stopping;

    expect(ws.texts()).toContainEqual({ type: "stop" });
    expect(beforeClosed).toBe(false);
    expect(turns.map((t) => t.id)).toEqual(["t_9"]);
    expect(ws.readyState).toBe(3);
    expect(states).toEqual(["live", "stopped"]);
  });

  it("stop gives up waiting for closed after its timeout", async () => {
    const { socket, opened } = harness({ stopTimeoutMs: 20 });
    socket.start();
    const ws = await opened(1);
    ws.accept();

    const started = Date.now();
    await socket.stop();

    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(ws.readyState).toBe(3);
    expect(socket.state).toBe("stopped");
  });

  it("stop during a reconnect's backoff ends it without minting again", async () => {
    let minted = 0;
    const { socket, sockets, opened } = harness({
      backoffMs: () => 1000,
      session: () => Promise.resolve({ url: `wss://api.test/audio?token=tok_${++minted}` }),
    });
    socket.start();
    const ws = await opened(1);
    ws.accept();

    ws.drop();
    await Bun.sleep(5);
    await socket.stop();
    await Bun.sleep(5);

    expect(minted).toBe(1);
    expect(sockets).toHaveLength(1);
    expect(socket.state).toBe("stopped");
  });
});

// `@sparklecomputer/sdk/browser`: live audio capture for a web page. A separate entry so the main one
// stays free of media and Web Audio types for servers and Workers. The page never holds an API
// key: it asks the customer's backend for each audio session through `getSession`.
import {
  AUDIO_SAMPLE_RATES,
  type AudioSessionRequest,
  AudioSocket,
  type AudioSource,
  type AudioState,
  type AudioTurn,
  chunkSamples,
  SparkleAudioError,
  WORKLET_PROCESSOR,
  WORKLET_SOURCE,
} from "./audio.js";

export interface RecordAudioOptions {
  /**
   * Mints one audio session on your backend, which calls the API with its key and answers with
   * the session's `url`. Called once per source, and again on every reconnect: a session's token
   * works once, within 60 seconds.
   */
  getSession: (request: AudioSessionRequest) => Promise<{ url: string }>;
  /**
   * The microphone streams as `local`, a shared tab as `remote`. `true` asks the browser for it; a
   * MediaStream of your own is used as it is and never stopped. The microphone alone when absent.
   */
  sources?: { mic?: boolean | MediaStream; tab?: boolean | MediaStream };
  /** Passed through to `getSession`; the API's default when absent. */
  language?: string;
  /** What a source is hearing, before it becomes a turn. Each call replaces the last. */
  onInterim?: (text: string, source: AudioSource) => void;
  /** A finished turn, already stored by the API. */
  onTurn?: (turn: AudioTurn, source: AudioSource) => void;
  /** A source that stops on an error stops alone; the other keeps streaming. */
  onError?: (error: SparkleAudioError) => void;
  onState?: (state: AudioState) => void;
}

/**
 * A capture in progress. Its state is the least ready of its sources': `reconnecting` while any
 * is, `connecting` while any hasn't been live yet, `live` once all are, and `stopped` once none is
 * left.
 */
export interface AudioRecording {
  readonly state: AudioState;
  readonly paused: boolean;
  /** Stops sending audio; the connections stay open on keepalives. */
  pause(): void;
  resume(): void;
  /**
   * Flushes every source and closes it, waiting up to five seconds for the last turns, then
   * releases the devices.
   */
  stop(): Promise<void>;
}

interface Pipe {
  socket: AudioSocket;
  stream: MediaStream;
  owned: boolean;
  node: AudioWorkletNode;
  input: MediaStreamAudioSourceNode;
  released: boolean;
}

/**
 * Streams the microphone, a shared tab, or both, to a conversation, and calls back with what the
 * API transcribes: `onInterim` as words are heard, `onTurn` once a turn is final. Call it from a
 * click handler: browsers only let a page ask for a tab inside one.
 *
 * ```ts
 * import { recordAudio } from "@sparklecomputer/sdk/browser";
 *
 * const recording = await recordAudio(conversationId, {
 *   getSession: async (request) => {
 *     const response = await fetch("/api/sparkle/audio-session", {
 *       method: "POST",
 *       headers: { "Content-Type": "application/json" },
 *       body: JSON.stringify(request),
 *     });
 *     const body = await response.json();
 *     if (!response.ok) throw body; // the API's problem: its status and code decide a retry
 *     return body;
 *   },
 *   sources: { mic: true, tab: true },
 *   onTurn: (turn) => console.log(turn.speaker.key, turn.text),
 * });
 * // later
 * await recording.stop();
 * ```
 *
 * It rejects with a SparkleAudioError when a device can't be opened, before anything connects.
 * Each source gets its own connection and session. Audio is never stored: the API keeps only the
 * transcript.
 */
export async function recordAudio(
  conversationId: string,
  options: RecordAudioOptions
): Promise<AudioRecording> {
  if (!canRecordAudio()) {
    throw new SparkleAudioError(
      "audio.unsupported",
      "This browser can't capture audio: it needs getUserMedia, AudioWorklet and WebSocket."
    );
  }
  const { mic = true, tab = false } = options.sources ?? {};
  if (!mic && !tab) throw new TypeError("Pick at least one of sources.mic and sources.tab.");

  // The tab first: getDisplayMedia needs the click's user activation, which awaiting the
  // microphone's permission prompt can use up.
  const streams: { source: AudioSource; stream: MediaStream; owned: boolean }[] = [];
  const releaseStreams = () => {
    for (const { stream, owned } of streams) if (owned) stopTracks(stream);
  };
  try {
    if (tab) streams.push({ source: "remote", ...(await tabStream(tab)) });
    if (mic) streams.push({ source: "local", ...(await micStream(mic)) });
  } catch (error) {
    releaseStreams();
    throw error;
  }

  const context = new AudioContext();
  const nativeRate = context.sampleRate;
  const sampleRate = AUDIO_SAMPLE_RATES.find((rate) => rate === nativeRate) ?? 48000;
  try {
    const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
    try {
      await context.audioWorklet.addModule(moduleUrl);
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    await context.resume();
  } catch (error) {
    void context.close();
    releaseStreams();
    throw new SparkleAudioError(
      "audio.unsupported",
      "Couldn't start the audio worklet.",
      undefined,
      error
    );
  }

  const pipes: Pipe[] = [];
  let state: AudioState = "connecting";
  let paused = false;
  const onPageHide = () => {
    for (const pipe of pipes) pipe.socket.sendStop();
  };
  window.addEventListener("pagehide", onPageHide);

  const updateState = () => {
    for (const pipe of pipes) if (pipe.socket.state === "stopped") release(pipe);
    const states = pipes.map((pipe) => pipe.socket.state);
    const next: AudioState = states.every((s) => s === "stopped")
      ? "stopped"
      : states.includes("reconnecting")
        ? "reconnecting"
        : states.includes("connecting")
          ? "connecting"
          : "live";
    if (next === "stopped") {
      window.removeEventListener("pagehide", onPageHide);
      if (context.state !== "closed") void context.close();
    }
    if (next === state) return;
    state = next;
    options.onState?.(next);
  };

  for (const { source, stream, owned } of streams) {
    const input = context.createMediaStreamSource(stream);
    // One silent output, connected, so every browser keeps rendering the node.
    const node = new AudioWorkletNode(context, WORKLET_PROCESSOR, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        inputRate: nativeRate,
        outputRate: sampleRate,
        chunkSamples: chunkSamples(sampleRate),
      },
    });
    input.connect(node);
    node.connect(context.destination);
    const socket = new AudioSocket({
      source,
      session: () =>
        options.getSession({
          conversationId,
          source,
          encoding: "linear16",
          sample_rate: sampleRate,
          ...(options.language !== undefined && { language: options.language }),
        }),
      open: (url) => new WebSocket(url),
      onInterim: (text) => options.onInterim?.(text, source),
      onTurn: (turn) => options.onTurn?.(turn, source),
      onError: (error) => options.onError?.(error),
      onState: updateState,
    });
    node.port.addEventListener("message", (event: MessageEvent<ArrayBuffer>) =>
      socket.send(event.data)
    );
    node.port.start();
    // The browser's own "Stop sharing" ends the tab's track: stop that source with it.
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => void socket.stop(), { once: true });
    }
    pipes.push({ socket, stream, owned, node, input, released: false });
  }
  for (const pipe of pipes) pipe.socket.start();

  return {
    get state() {
      return state;
    },
    get paused() {
      return paused;
    },
    pause() {
      paused = true;
      for (const pipe of pipes) pipe.socket.pause();
    },
    resume() {
      paused = false;
      for (const pipe of pipes) pipe.socket.resume();
    },
    async stop() {
      await Promise.all(pipes.map((pipe) => pipe.socket.stop()));
    },
  };
}

/** Whether this page can capture the microphone; false on the server and in old browsers. */
export function canRecordAudio(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof AudioWorkletNode !== "undefined" &&
    typeof WebSocket !== "undefined"
  );
}

function release(pipe: Pipe): void {
  if (pipe.released) return;
  pipe.released = true;
  pipe.node.port.close();
  pipe.input.disconnect();
  pipe.node.disconnect();
  if (pipe.owned) stopTracks(pipe.stream);
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

async function micStream(
  mic: true | MediaStream
): Promise<{ stream: MediaStream; owned: boolean }> {
  if (mic !== true) return { stream: mic, owned: false };
  try {
    return { stream: await navigator.mediaDevices.getUserMedia({ audio: true }), owned: true };
  } catch (error) {
    throw captureError(error, "local");
  }
}

async function tabStream(
  tab: true | MediaStream
): Promise<{ stream: MediaStream; owned: boolean }> {
  if (tab !== true) return { stream: tab, owned: false };
  let stream: MediaStream;
  try {
    // Browsers' pickers need video; only the audio is kept.
    stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
  } catch (error) {
    throw captureError(error, "remote");
  }
  for (const track of stream.getVideoTracks()) {
    track.stop();
    stream.removeTrack(track);
  }
  if (stream.getAudioTracks().length === 0) {
    throw new SparkleAudioError(
      "audio.no_tab_audio",
      'The shared tab carries no audio. Share a browser tab and turn on "Share tab audio".',
      "remote"
    );
  }
  return { stream, owned: true };
}

function captureError(error: unknown, source: AudioSource): SparkleAudioError {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new SparkleAudioError(
      "audio.permission_denied",
      source === "local"
        ? "Microphone access was refused."
        : "Sharing a tab was refused or cancelled.",
      source,
      error
    );
  }
  if (name === "NotFoundError") {
    return new SparkleAudioError("audio.no_microphone", "No microphone was found.", source, error);
  }
  return new SparkleAudioError(
    "audio.capture_failed",
    "Couldn't open the audio device.",
    source,
    error
  );
}

export type {
  AudioSampleRate,
  AudioServerMessage,
  AudioSessionRequest,
  AudioSource,
  AudioState,
  AudioTurn,
} from "./audio.js";
export { SparkleAudioError } from "./audio.js";

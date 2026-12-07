// The API's event streams over fetch rather than EventSource, which can't send the API key header.
// They reconnect the way EventSource does, resuming after the last event received.
import { parseJson, retryDelay, sleep } from "./core.js";
import { SparkleError } from "./errors.js";
import type { OrganizationEvent, SparkleEvent } from "./types.js";

export interface StreamOptions {
  /** Ends the stream: the loop reading it finishes without an error. */
  signal?: AbortSignal;
  /** Resume after this event: a previous stream's `lastEventId`. */
  lastEventId?: string;
  /**
   * Reconnect when nothing arrives for this long, which catches a connection that died without
   * closing; 90000 when absent, three of the API's 30-second heartbeats. 0 turns it off.
   */
  idleTimeoutMs?: number;
  /** End the loop after yielding `conversation.ended`; true when absent. */
  closeOnEnd?: boolean;
}

export type EventStreamOptions = Omit<StreamOptions, "closeOnEnd">;

/** One block of a server-sent event stream; `data` is absent on a block that only sets fields. */
export interface ServerSentEvent {
  /** The stream's last event id, which persists from one block to the next. */
  id: string | undefined;
  event: string;
  data: string | undefined;
  retry: number | undefined;
}

/**
 * Parses a server-sent event body as the HTML standard does: CRLF, CR and LF line ends, chunks
 * split anywhere, multi-line data, comments, and `retry`. An event cut off by the end of the body
 * is dropped.
 */
export async function* parseServerSentEvents(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<ServerSentEvent, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let id: string | undefined;
  let event = "";
  let data: string[] = [];
  let retry: number | undefined;
  let blockHasFields = false;

  for (;;) {
    const { done, value: chunk } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(chunk, { stream: true });

    let start = 0;
    for (;;) {
      const cr = buffer.indexOf("\r", start);
      const lf = buffer.indexOf("\n", start);
      const end = cr === -1 ? lf : lf === -1 ? cr : Math.min(cr, lf);
      if (end === -1) break;
      // A CR ending the chunk may be the first half of a CRLF: wait for the next chunk to tell.
      if (end === cr && end === buffer.length - 1 && !done) break;
      const line = buffer.slice(start, end);
      start = end + (end === cr && buffer[end + 1] === "\n" ? 2 : 1);

      if (line === "") {
        if (blockHasFields) {
          yield {
            id,
            event: event || "message",
            data: data.length ? data.join("\n") : undefined,
            retry,
          };
        }
        event = "";
        data = [];
        retry = undefined;
        blockHasFields = false;
        continue;
      }
      if (line.startsWith(":")) continue;

      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      switch (field) {
        case "event":
          event = value;
          break;
        case "data":
          data.push(value);
          break;
        case "id":
          if (!value.includes("\0")) id = value;
          break;
        case "retry":
          if (/^\d+$/.test(value)) retry = Number(value);
          break;
        default:
          continue;
      }
      blockHasFields = true;
    }
    buffer = buffer.slice(start);
    if (done) return;
  }
}

/** Opens one connection, throwing a SparkleError when the API refuses it. */
type Connect = (
  lastEventId: string | undefined,
  signal: AbortSignal
) => Promise<ReadableStream<Uint8Array>>;

/**
 * Events as they happen. It reconnects after a dropped or idle connection, a network failure, a 408,
 * a 429 or a 5xx, resuming after `lastEventId`, and throws a SparkleError on any other failure.
 * Breaking out of the loop closes the connection.
 */
export class EventStream<T extends OrganizationEvent = SparkleEvent> implements AsyncIterable<T> {
  readonly #connect: Connect;
  readonly #signal: AbortSignal | undefined;
  readonly #idleTimeoutMs: number;
  readonly #closeOnEnd: boolean;
  #lastEventId: string | undefined;

  constructor(connect: Connect, options: StreamOptions) {
    this.#connect = connect;
    this.#signal = options.signal;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 90_000;
    this.#closeOnEnd = options.closeOnEnd ?? true;
    this.#lastEventId = options.lastEventId;
  }

  /**
   * The position after the last event received, to resume from with `lastEventId`. It is the
   * stream's own id, not the event's `id`.
   */
  get lastEventId(): string | undefined {
    return this.#lastEventId;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    const closed = new AbortController();
    const onAbort = () => closed.abort(this.#signal?.reason);
    if (this.#signal?.aborted) return;
    this.#signal?.addEventListener("abort", onAbort, { once: true });
    let failures = 0;
    let retryMs: number | undefined;

    try {
      while (!closed.signal.aborted) {
        let error: SparkleError | undefined;
        // One connection's lifetime: the caller's abort, the end of the loop or the idle timer
        // ends it.
        const connection = new AbortController();
        const closeConnection = () => connection.abort();
        closed.signal.addEventListener("abort", closeConnection, { once: true });
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          let body = await this.#connect(this.#lastEventId, connection.signal);
          const idleMs = this.#idleTimeoutMs;
          if (idleMs > 0) {
            // Bytes, not events, reset the timer: heartbeats are comments the parser drops.
            const restartIdleTimer = () => {
              clearTimeout(idleTimer);
              idleTimer = setTimeout(closeConnection, idleMs);
            };
            restartIdleTimer();
            body = body.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                  restartIdleTimer();
                  controller.enqueue(chunk);
                },
              })
            );
          }
          const frames = parseServerSentEvents(body);
          for (;;) {
            let next: IteratorResult<ServerSentEvent>;
            try {
              next = await frames.next();
            } catch {
              // The connection dropped or went idle: reconnect below, unless the caller aborted.
              break;
            }
            if (next.done) break;
            const frame = next.value;
            if (frame.retry !== undefined) retryMs = frame.retry;
            if (frame.id !== undefined) this.#lastEventId = frame.id;
            if (frame.data === undefined) continue;
            failures = 0;
            const event = parseJson(frame.data, undefined) as T;
            yield event;
            if (this.#closeOnEnd && event.type === "conversation.ended") return;
          }
        } catch (caught) {
          if (closed.signal.aborted) return;
          if (!(caught instanceof SparkleError) || !caught.isRetryable) throw caught;
          error = caught;
        } finally {
          clearTimeout(idleTimer);
          closed.signal.removeEventListener("abort", closeConnection);
          connection.abort();
        }
        if (closed.signal.aborted) return;
        // The server's `retry` applies to the first reconnect after a working connection; failures
        // after it back off, so a server that keeps failing isn't hammered.
        const delay =
          error?.retryAfter !== undefined
            ? retryDelay(error, failures)
            : failures === 0 && error === undefined && retryMs !== undefined
              ? retryMs
              : retryDelay(undefined, failures);
        failures++;
        try {
          await sleep(delay, closed.signal);
        } catch {
          return;
        }
      }
    } finally {
      this.#signal?.removeEventListener("abort", onAbort);
      closed.abort();
    }
  }
}

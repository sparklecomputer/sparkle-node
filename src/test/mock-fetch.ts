// A fetch the tests pass to the client: it records each request and answers from a queue.
import type { Fetch } from "../core.js";

export interface SentRequest {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | undefined;
}

type Answer = Response | Error | ((request: SentRequest) => Response);

export function mockFetch(...answers: Answer[]) {
  const sent: SentRequest[] = [];
  const fetch: Fetch = (url, init) => {
    const request: SentRequest = {
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init.signal ?? undefined,
    };
    sent.push(request);
    const answer = answers.shift();
    if (answer === undefined) {
      return Promise.reject(new Error(`Unexpected request: ${request.method} ${url}`));
    }
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(typeof answer === "function" ? answer(request) : answer);
  };
  return { fetch, sent };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * A server-sent event response sending `chunks` as they are, byte-split where the test chose. It
 * ends after the last chunk unless `keepOpen`, in which case it stays open until the request's
 * signal aborts, as a live stream does; `later` then sends more over time.
 */
export function sse(
  chunks: Array<string | Uint8Array>,
  keepOpen = false,
  later?: (send: (chunk: string) => void) => Promise<void>
) {
  return (request: SentRequest) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        }
        if (!keepOpen) {
          controller.close();
          return;
        }
        request.signal?.addEventListener("abort", () => {
          controller.error(request.signal?.reason);
        });
        void later?.((chunk) => {
          if (!request.signal?.aborted) controller.enqueue(encoder.encode(chunk));
        });
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
}

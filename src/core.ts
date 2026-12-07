// The HTTP layer every resource goes through: authentication, idempotency keys, timeouts, retries
// and cursor pages. Requests are typed by path and method from the generated spec, so a path or a
// body that drifts from the API fails to compile.
import { SparkleError } from "./errors.js";
import type { PageInfo } from "./types.js";
import type { components, paths } from "./v1.gen.js";

export const DEFAULT_BASE_URL = "https://api.sparkle.ai/public/v1";

/**
 * A fetch implementation; the global one when absent. It must honour `redirect: "manual"`: following
 * a redirect can send the API key to another site.
 */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /**
   * The API's base URL. When absent or empty, the `SPARKLE_BASE_URL` variable, then
   * `https://api.sparkle.ai/public/v1`.
   */
  baseUrl?: string | undefined;
  /**
   * The organization to use. Only a personal access token needs it, when you have several;
   * `organizations.list()` finds the ID.
   */
  organizationId?: string | undefined;
  fetch?: Fetch;
  /**
   * How long one attempt may take, response body included; 60 seconds when absent. A request's own
   * `timeoutMs`, and evaluate's 100-second default, take precedence.
   */
  timeoutMs?: number;
  /**
   * Retries of a call whose SparkleError `isRetryable`; 2 when absent. Streams don't use it, and
   * evaluate never retries a timeout.
   */
  maxRetries?: number;
}

export interface RequestOptions {
  /**
   * The Idempotency-Key of a POST, PUT or PATCH, a random UUID when absent. Every retry of the call sends
   * the same key, so the API runs it once.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** How long one attempt of this call may take, response body included; the client's when absent. */
  timeoutMs?: number;
}

type Method = "get" | "post" | "put" | "patch" | "delete";
type Operation<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]>;
export type PathsWith<M extends Method> = {
  [P in keyof paths]: [Operation<P, M>] extends [never] ? never : P;
}[keyof paths];

type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
type SuccessBody<O> = O extends { responses: infer R }
  ? Json<R[Extract<keyof R, 200 | 201 | 202>]>
  : never;
type Result<O> = [SuccessBody<O>] extends [never] ? void : SuccessBody<O>;
type PathParams<O> = O extends { parameters: { path: infer T } } ? T : never;
type QueryParams<O> = O extends { parameters: { query?: infer T } } ? NonNullable<T> : never;
type Body<O> = O extends { requestBody?: infer T } ? Json<NonNullable<T>> : never;

type Input<O> = ([PathParams<O>] extends [never] ? { path?: never } : { path: PathParams<O> }) &
  ([Body<O>] extends [never] ? { body?: never } : { body: Body<O> }) &
  ([QueryParams<O>] extends [never] ? { query?: never } : { query?: QueryParams<O> }) & {
    options?: RequestOptions | undefined;
    /** False for a call whose timed-out attempt may still be running, which a retry would conflict with. */
    retryTimeout?: boolean;
  };

/** What an operation answers with, by path and method. */
export type ResponseOf<P extends PathsWith<M>, M extends Method> = Result<Operation<P, M>>;
/** What an operation takes as its JSON body, by path and method. */
export type BodyOf<P extends PathsWith<M>, M extends Method> = Body<Operation<P, M>>;
/** What an operation takes as its query parameters, by path and method. */
export type QueryOf<P extends PathsWith<M>, M extends Method> = QueryParams<Operation<P, M>>;

type ListPath = {
  [P in PathsWith<"get">]: ResponseOf<P, "get"> extends { page_info: unknown } ? P : never;
}[PathsWith<"get">];
/** The item a listing's pages hold. */
export type ItemOf<P extends ListPath> =
  ResponseOf<P, "get"> extends { items: (infer T)[] } ? T : never;

type QueryValues = Readonly<Record<string, string | number | boolean | undefined>>;

interface RawInput {
  path?: Record<string, string | number> | undefined;
  query?: QueryValues | undefined;
  body?: unknown;
  options?: RequestOptions | undefined;
  retryTimeout?: boolean | undefined;
}

// A longer wait fails the call instead of holding it for minutes.
const MAX_RETRY_AFTER_MS = 60_000;

export class HttpClient {
  readonly maxRetries: number;
  readonly #baseUrl: string;
  readonly #authHeaders: Readonly<Record<string, string>>;
  readonly #timeoutMs: number;
  readonly #fetch: Fetch;

  constructor(apiKey: string, options: ClientOptions) {
    this.#authHeaders = {
      "X-API-Key": apiKey,
      ...(options.organizationId ? { "X-Organization-ID": options.organizationId } : {}),
    };
    this.#baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 2;
    // Called without a receiver: a browser's or a Worker's fetch throws "Illegal invocation" when
    // called as a method of another object.
    const custom = options.fetch;
    const send: Fetch = custom ? (url, init) => custom(url, init) : (url, init) => fetch(url, init);
    // Following a redirect to another site would send it the API key: fetch takes only the
    // Authorization header off. Not "error", which Workers don't support.
    this.#fetch = async (url, init) =>
      refuseRedirect(await send(url, { ...init, redirect: "manual" }));
  }

  request<M extends Method, P extends PathsWith<M>>(
    method: M,
    path: P,
    ...[input]: object extends Input<Operation<P, M>>
      ? [Input<Operation<P, M>>?]
      : [Input<Operation<P, M>>]
  ): Promise<Result<Operation<P, M>>> {
    return this.#send(method, path, input) as Promise<Result<Operation<P, M>>>;
  }

  /**
   * A listing's first page; awaiting it or iterating it walks the cursor. `query` is the listing's
   * own: `limit` and `cursor`, plus any filters, which every later page keeps.
   */
  list<P extends ListPath>(
    path: P,
    pathParams: Record<string, string> | undefined,
    query: (QueryValues & { cursor?: string }) | undefined,
    options: RequestOptions | undefined
  ): PagePromise<ItemOf<P>> {
    const load = (cursor: string | undefined): PagePromise<ItemOf<P>> =>
      new PagePromise((resolve, reject) => {
        this.#send("get", path, { path: pathParams, query: { ...query, cursor }, options }).then(
          (body) => {
            const page = body as { items: ItemOf<P>[]; page_info: PageInfo };
            resolve(new Page(page.items, page.page_info, load));
          },
          reject
        );
      });
    return load(query?.cursor);
  }

  /**
   * Requests a server-sent event stream once and returns the answer, a refusal included. The
   * timeout covers the wait for the response headers only; the body stays open until the signal
   * aborts.
   */
  async fetchStream(
    template: string,
    input: Pick<RawInput, "path">,
    lastEventId: string | undefined,
    signal: AbortSignal
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...this.#authHeaders,
      Accept: "text/event-stream",
    };
    if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
    const attempt = this.#attempt(signal, this.#timeoutMs);
    try {
      return await this.#fetch(this.#url(template, input), {
        headers,
        signal: attempt.signal,
      });
    } catch (caught) {
      throw attempt.failure(caught);
    } finally {
      attempt.stopTimer();
    }
  }

  /** Opens a server-sent event stream, throwing a SparkleError when the API refuses it. */
  async openStream(
    template: string,
    input: Pick<RawInput, "path">,
    lastEventId: string | undefined,
    signal: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.fetchStream(template, input, lastEventId, signal);
    if (!response.ok) {
      throw errorFromResponse(response, await response.text());
    }
    if (!response.body) {
      throw new SparkleError(networkProblem("The stream answered without a body.", undefined));
    }
    return response.body;
  }

  #url(template: string, input: Pick<RawInput, "path" | "query">): string {
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) =>
      encodeURIComponent(String(input.path?.[name] ?? ""))
    );
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) search.set(key, String(value));
    }
    const query = search.toString();
    return this.#baseUrl + path + (query ? `?${query}` : "");
  }

  async #send(method: Method, template: string, input: RawInput = {}): Promise<unknown> {
    const url = this.#url(template, input);
    const headers: Record<string, string> = {
      ...this.#authHeaders,
      Accept: "application/json",
    };
    if (input.body !== undefined) headers["Content-Type"] = "application/json";
    if (method === "post" || method === "put" || method === "patch") {
      headers["Idempotency-Key"] = input.options?.idempotencyKey ?? crypto.randomUUID();
    }
    const init: RequestInit = { method: method.toUpperCase(), headers };
    if (input.body !== undefined) init.body = JSON.stringify(input.body);
    const signal = input.options?.signal;
    const timeoutMs = input.options?.timeoutMs ?? this.#timeoutMs;

    for (let retry = 0; ; retry++) {
      let error: SparkleError;
      const attempt = this.#attempt(signal, timeoutMs);
      try {
        const response = await this.#fetch(url, { ...init, signal: attempt.signal });
        const text = await response.text();
        if (response.ok) {
          return text === "" ? undefined : parseJson(text, response);
        }
        error = errorFromResponse(response, text);
      } catch (caught) {
        error = attempt.failure(caught);
      } finally {
        attempt.stopTimer();
        attempt.unlink();
      }
      const delay = retryDelay(error, retry);
      if (
        !error.isRetryable ||
        (error.code === "network.timeout" && input.retryTimeout === false) ||
        retry >= this.maxRetries ||
        delay > MAX_RETRY_AFTER_MS
      ) {
        throw error;
      }
      await sleep(delay, signal);
    }
  }

  /**
   * One attempt's signal: aborted by the caller's signal or by the timeout. `failure` turns what
   * the attempt threw into a retryable SparkleError, or rethrows the caller's abort as it is.
   */
  #attempt(signal: AbortSignal | undefined, timeoutMs: number) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    return {
      signal: controller.signal,
      stopTimer: () => clearTimeout(timer),
      unlink: () => signal?.removeEventListener("abort", onAbort),
      failure: (caught: unknown): SparkleError => {
        if (caught instanceof SparkleError) return caught;
        if (timedOut) {
          return new SparkleError({
            ...networkProblem(`The request timed out after ${timeoutMs} ms.`, caught),
            title: "Timeout",
            code: "network.timeout",
          });
        }
        if (signal?.aborted) throw caught;
        return new SparkleError(networkProblem("The request got no response.", caught));
      },
    };
  }
}

function networkProblem(detail: string, cause: unknown) {
  return {
    type: "about:blank",
    title: "Network error",
    status: 0,
    detail,
    code: "network.error",
    requestId: undefined,
    retryAfter: undefined,
    cause,
  };
}

/**
 * Throws on a redirect. Servers see it as a 3xx; browsers hide it as an `opaqueredirect` whose status
 * is 0.
 */
async function refuseRedirect(response: Response): Promise<Response> {
  const { status, type } = response;
  if (type !== "opaqueredirect" && (status < 300 || status >= 400)) return response;
  await response.body?.cancel();
  throw new SparkleError({
    type: "about:blank",
    title: "Redirect refused",
    status,
    detail:
      "The API answered with a redirect, which the SDK doesn't follow so your key isn't sent elsewhere. Check the base URL: it may need https.",
    code: "response.redirect",
    requestId: response.headers.get("X-Request-ID") ?? undefined,
    retryAfter: undefined,
  });
}

/**
 * A successful body, which must be JSON. Anything else, such as a proxy's HTML page, is a
 * SparkleError that isn't retryable: the request may already have run.
 */
export function parseJson(text: string, response: Response | undefined): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (caught) {
    const status = response?.status ?? 200;
    throw new SparkleError({
      type: "about:blank",
      title: "Invalid response",
      status,
      detail: `The API answered ${status} with a body that isn't JSON.`,
      code: "response.invalid_json",
      requestId: response?.headers.get("X-Request-ID") ?? undefined,
      retryAfter: undefined,
      cause: caught,
    });
  }
}

type ErrorResponse = components["schemas"]["ErrorResponse"];

export function errorFromResponse(response: Response, text: string): SparkleError {
  let problem: Partial<ErrorResponse> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) problem = parsed;
  } catch {
    // Not a problem document, such as a proxy's HTML page: the status speaks for it.
  }
  return new SparkleError({
    type: problem.type ?? "about:blank",
    title: problem.title ?? (response.statusText || `HTTP ${response.status}`),
    status: response.status,
    detail: problem.detail ?? text.slice(0, 200),
    code: problem.code ?? `http.${response.status}`,
    requestId: problem.request_id ?? response.headers.get("X-Request-ID") ?? undefined,
    retryAfter: parseRetryAfter(response.headers.get("Retry-After")) ?? problem.retry_after,
    errors: problem.errors,
  });
}

/** Retry-After in seconds, from either form the header takes: seconds or an HTTP date. */
function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, (at - Date.now()) / 1000);
}

/** Retry-After when the API sent one, otherwise exponential backoff with jitter, up to 8 seconds. */
export function retryDelay(error: SparkleError | undefined, retry: number): number {
  if (error?.retryAfter !== undefined) return error.retryAfter * 1000;
  return Math.min(8000, 500 * 2 ** retry) * (0.75 + Math.random() * 0.25);
}

export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** One page of a listing. Iterating it yields its items, then every later page's. */
export class Page<T> implements AsyncIterable<T> {
  readonly items: T[];
  readonly page_info: PageInfo;
  readonly #load: (cursor: string) => PagePromise<T>;

  constructor(items: T[], pageInfo: PageInfo, load: (cursor: string) => PagePromise<T>) {
    this.items = items;
    this.page_info = pageInfo;
    this.#load = load;
  }

  hasNextPage(): boolean {
    return this.page_info.has_next_page && this.page_info.end_cursor != null;
  }

  /** The page after this one; check hasNextPage first. */
  nextPage(): PagePromise<T> {
    const cursor = this.page_info.end_cursor;
    if (!this.page_info.has_next_page || cursor == null) {
      throw new Error("This is the last page: check hasNextPage() first.");
    }
    return this.#load(cursor);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    yield* this.items;
    let next = this.hasNextPage() ? await this.nextPage() : undefined;
    while (next) {
      yield* next.items;
      next = next.hasNextPage() ? await next.nextPage() : undefined;
    }
  }
}

/**
 * A listing call. Await it for the first page, or iterate it with `for await` for every item of
 * every page, each page fetched as the loop reaches it.
 */
export class PagePromise<T> extends Promise<Page<T>> implements AsyncIterable<T> {
  // then() and catch() build plain promises: this constructor only ever wraps a page load.
  static override readonly [Symbol.species] = Promise;

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    yield* await this;
  }
}

import type { components } from "./v1.gen.js";

type FieldError = components["schemas"]["FieldError"];

interface SparkleErrorInit {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  requestId: string | undefined;
  retryAfter: number | undefined;
  errors?: FieldError[] | undefined;
  cause?: unknown;
}

/**
 * Every failed API call rejects with this: the API's RFC 9457 problem, or one built for a request
 * that got no response (`status` 0, `code` `network.error` or `network.timeout`).
 */
export class SparkleError extends Error {
  override readonly name = "SparkleError";
  /** URI of the error type. */
  readonly type: string;
  readonly title: string;
  /** HTTP status; 0 when no response arrived, or for a redirect in a browser. */
  readonly status: number;
  readonly detail: string;
  /** Machine-readable code, such as `validation.required`. */
  readonly code: string;
  /** Quote it to support; absent when no response arrived. */
  readonly requestId: string | undefined;
  /** Seconds the API asked to wait before retrying, from a 429's Retry-After. */
  readonly retryAfter: number | undefined;
  /** Per-field problems on a validation error. */
  readonly errors: FieldError[];

  constructor(init: SparkleErrorInit) {
    super(init.detail || init.title, init.cause === undefined ? undefined : { cause: init.cause });
    this.type = init.type;
    this.title = init.title;
    this.status = init.status;
    this.detail = init.detail;
    this.code = init.code;
    this.requestId = init.requestId;
    this.retryAfter = init.retryAfter;
    this.errors = init.errors ?? [];
  }

  /**
   * Whether sending the same request again can succeed: no response at all, a 408, a 429, a 5xx
   * other than `audio.not_configured` (the deployment transcribes no audio, which a retry won't
   * change), or a 409 because the first request with this Idempotency-Key is still running. Never a
   * redirect, whose status is 0 in a browser.
   */
  get isRetryable(): boolean {
    return (
      (this.status === 0 && this.code !== "response.redirect") ||
      this.status === 408 ||
      this.status === 429 ||
      (this.status >= 500 && this.code !== "audio.not_configured") ||
      (this.status === 409 && this.code === "conflict.idempotency_key")
    );
  }
}

/** A webhook delivery whose `Sparkle-Signature` is missing, malformed, wrong or too old. */
export class SparkleSignatureError extends Error {
  override readonly name = "SparkleSignatureError";
}

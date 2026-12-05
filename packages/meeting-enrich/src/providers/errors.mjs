import { APICallError } from '@ai-sdk/provider';
import { RetryError } from 'ai';

export const DEFAULT_MAX_ERROR_BODY_CHARS = 400;

const FORMATTED_ERROR_SYMBOL = Symbol.for('meet-transcript.enrich.formattedError');

export function sanitizeUrlForError(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    if (parsed.origin === 'null') {
      parsed.search = '';
      return parsed.toString();
    }
    const base = `${parsed.origin}${parsed.pathname}`;
    const keys = [...new Set(parsed.searchParams.keys())];
    if (keys.length === 0) return base;
    return `${base}?${keys.map((k) => `${k}=[REDACTED]`).join('&')}`;
  } catch {
    return trimmed
      .replace(/\/\/[^/@\s]+@/, '//')
      .replace(/[?#].*$/, '');
  }
}

export function redactErrorText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')
    .replace(/\b(authorization\s*:\s*)(?:bearer\s+)?[^\s,;]+/gi, '$1[REDACTED]')
    .replace(
      /([?&](?:api[-_]?key|apikey|key|token|access[-_]?token|secret|auth|password|sig|signature)=)[^&\s"'`<>)]+/gi,
      '$1[REDACTED]',
    )
    .replace(/(https?:\/\/)[^/@\s"'`<>]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]');
}

function truncateSnippet(text, maxChars = DEFAULT_MAX_ERROR_BODY_CHARS) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 3) return normalized.slice(0, Math.max(0, maxChars));
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

function extractDetailFromObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.error === 'string' && obj.error.trim()) {
    return obj.error.trim();
  }
  if (obj.error && typeof obj.error === 'object') {
    if (typeof obj.error.message === 'string' && obj.error.message.trim()) {
      return obj.error.message.trim();
    }
    if (typeof obj.error.detail === 'string' && obj.error.detail.trim()) {
      return obj.error.detail.trim();
    }
    if (typeof obj.error.code === 'string' && obj.error.code.trim()) {
      return obj.error.code.trim();
    }
  }
  if (typeof obj.message === 'string' && obj.message.trim()) {
    return obj.message.trim();
  }
  if (typeof obj.detail === 'string' && obj.detail.trim()) {
    return obj.detail.trim();
  }
  if (typeof obj.error_description === 'string' && obj.error_description.trim()) {
    return obj.error_description.trim();
  }
  return '';
}

function extractResponseBodyDetail(responseBody) {
  if (typeof responseBody !== 'string' || !responseBody.trim()) return '';
  const trimmed = responseBody.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string' && parsed.trim()) {
      return parsed.trim();
    }
    const detail = extractDetailFromObject(parsed);
    if (detail) return detail;
  } catch {
    // Non-JSON body; fall back to raw snippet
  }
  return trimmed;
}

function formatCauseDetail(cause) {
  if (!cause) return '';
  if (typeof cause === 'string') return cause.trim();
  if (typeof cause === 'object') {
    const msg = typeof cause.message === 'string' ? cause.message.trim() : '';
    const code = typeof cause.code === 'string' ? cause.code.trim() : '';
    if (msg && code && !msg.includes(code)) {
      return `${code}: ${msg}`;
    }
    if (msg) return msg;
    if (code) return code;
  }
  return '';
}

function isApiErrorLike(err) {
  if (!err || typeof err !== 'object') return false;
  if (APICallError.isInstance(err)) return true;
  if (err.name === 'AI_APICallError') return true;
  if (typeof err.statusCode === 'number' || typeof err.status === 'number') return true;
  if (typeof err.url === 'string' && err.url.trim()) return true;
  if (typeof err.responseBody === 'string' && err.responseBody.trim()) return true;
  return false;
}

function unwrapRetryError(err) {
  if (
    err &&
    typeof err === 'object' &&
    (RetryError.isInstance(err) || err.name === 'AI_RetryError' || 'lastError' in err) &&
    err.lastError
  ) {
    const attempts = Array.isArray(err.errors) ? err.errors.length : 0;
    return { target: err.lastError, attempts };
  }
  return { target: err, attempts: 0 };
}

/**
 * Format an enrichment/AI SDK error into a concise, actionable, secret-free string.
 * Surfaces HTTP statusCode, sanitized URL, and parsed data.error / responseBody snippet
 * so LM Studio `{"error":"..."}` or empty-body drops never collapse to bare "Bad Request".
 */
export function formatEnrichError(
  err,
  { maxBodyLength = DEFAULT_MAX_ERROR_BODY_CHARS } = {},
) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return redactErrorText(err);
  if (typeof err === 'object' && err[FORMATTED_ERROR_SYMBOL]) {
    return err.message || 'Unknown error';
  }

  const { target, attempts } = unwrapRetryError(err);
  const retrySuffix = attempts > 1 ? ` (after ${attempts} attempts)` : '';

  if (target && typeof target === 'object' && target[FORMATTED_ERROR_SYMBOL]) {
    return `${target.message || 'Unknown error'}${retrySuffix}`;
  }

  const apiErr = isApiErrorLike(target)
    ? target
    : isApiErrorLike(target?.cause)
      ? target.cause
      : null;

  if (apiErr) {
    const statusCode =
      typeof apiErr.statusCode === 'number'
        ? apiErr.statusCode
        : typeof apiErr.status === 'number'
          ? apiErr.status
          : null;
    const url = sanitizeUrlForError(apiErr.url);

    const rawDetail =
      extractDetailFromObject(apiErr.data) ||
      extractResponseBodyDetail(apiErr.responseBody) ||
      (typeof apiErr.message === 'string' ? apiErr.message.trim() : '') ||
      (target !== apiErr && typeof target?.message === 'string' ? target.message.trim() : '');

    let cleanDetail = rawDetail
      ? truncateSnippet(redactErrorText(rawDetail), maxBodyLength)
      : '';

    const causeText = formatCauseDetail(apiErr.cause);
    if (!cleanDetail && causeText) {
      cleanDetail = truncateSnippet(redactErrorText(causeText), maxBodyLength);
    } else if (statusCode === null && causeText) {
      const causeRawMsg =
        typeof apiErr.cause?.message === 'string' ? apiErr.cause.message.trim() : causeText;
      if (causeRawMsg && !cleanDetail.toLowerCase().includes(causeRawMsg.toLowerCase())) {
        const redactedCause = truncateSnippet(redactErrorText(causeText), 160);
        cleanDetail = cleanDetail ? `${cleanDetail} (${redactedCause})` : redactedCause;
      }
    }

    const prefix = statusCode !== null ? `HTTP ${statusCode}` : 'API call failed';
    const header = url ? `${prefix} (${url})` : prefix;
    const formatted = cleanDetail ? `${header}: ${cleanDetail}` : header;
    return `${formatted}${retrySuffix}`;
  }

  let base =
    typeof target?.message === 'string' && target.message.trim()
      ? target.message.trim()
      : String(target);
  base = redactErrorText(base);

  if (target && typeof target === 'object' && target.cause) {
    const causeText = formatCauseDetail(target.cause);
    const causeRawMsg =
      typeof target.cause?.message === 'string' ? target.cause.message.trim() : causeText;
    if (causeText && causeRawMsg && !base.toLowerCase().includes(causeRawMsg.toLowerCase())) {
      base = `${base}: ${truncateSnippet(redactErrorText(causeText), maxBodyLength)}`;
    }
  }

  return `${base}${retrySuffix}`;
}

/**
 * Wrap an error with a formatted, secret-safe message while preserving `cause` and safe metadata.
 */
export function wrapEnrichError(err, contextPrefix = '') {
  if (err && typeof err === 'object' && err[FORMATTED_ERROR_SYMBOL] && !contextPrefix) {
    return err;
  }
  const formatted = formatEnrichError(err);
  const message = contextPrefix ? `${contextPrefix}: ${formatted}` : formatted;
  const wrapped = new Error(message, { cause: err });
  Object.defineProperty(wrapped, FORMATTED_ERROR_SYMBOL, {
    value: true,
    enumerable: false,
  });

  const { target } = unwrapRetryError(err);
  if (typeof err?.code === 'string') {
    wrapped.code = err.code;
  } else if (typeof target?.code === 'string') {
    wrapped.code = target.code;
  } else if (typeof target?.cause?.code === 'string') {
    wrapped.code = target.cause.code;
  }
  if (typeof err?.finishReason === 'string') {
    wrapped.finishReason = err.finishReason;
  } else if (typeof target?.finishReason === 'string') {
    wrapped.finishReason = target.finishReason;
  } else if (typeof target?.cause?.finishReason === 'string') {
    wrapped.finishReason = target.cause.finishReason;
  }
  if (typeof target?.statusCode === 'number') {
    wrapped.statusCode = target.statusCode;
  } else if (typeof target?.status === 'number') {
    wrapped.statusCode = target.status;
  }
  if (typeof target?.url === 'string' && target.url.trim()) {
    wrapped.url = sanitizeUrlForError(target.url);
  }
  return wrapped;
}

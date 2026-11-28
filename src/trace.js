
'use strict';

/**
 * LIFE-ADMIN — Trace Module
 *
 * Responsibilities:
 * - Record application execution events.
 * - Store trace records in JSON Lines format.
 * - Serialize writes to prevent overlapping file operations.
 * - Redact common secrets and sensitive fields.
 * - Provide safe initialization and shutdown.
 *
 * Expected interface by main.js:
 *   const trace = createTrace(config);
 *   await trace.initialize();
 *   await trace.record(event);
 *   await trace.close();
 *
 * Uses Node.js built-in modules only.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

// --------------------------------------------------
// Constants
// --------------------------------------------------

const MAX_STRING_LENGTH = 4000;
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 60;

const SENSITIVE_KEY_PATTERN =
  /password|passwd|secret|api.?key|access.?token|refresh.?token|authorization|cookie|credential|private.?key/i;

const SECRET_VALUE_PATTERNS = [
  // Bearer tokens
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,

  // Common API-key assignments
  /\b(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^,\s"']+/gi,

  // Google API key pattern
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,

  // Supabase/JWT-like token fragments
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

// --------------------------------------------------
// Sanitization
// --------------------------------------------------

function redactString(value) {
  if (typeof value !== 'string') {
    return value;
  }

  let result = value.slice(0, MAX_STRING_LENGTH);

  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }

  if (value.length > MAX_STRING_LENGTH) {
    result += '...[TRUNCATED]';
  }

  return result;
}

function sanitizeValue(value, depth = 0) {
  if (depth > MAX_DEPTH) {
    return '[MAX_DEPTH_REACHED]';
  }

  if (value === null || value === undefined) {
    return value === undefined ? null : null;
  }

  if (
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return Number.isFinite(value) ? value : String(value);
  }

  if (typeof value === 'string') {
    return redactString(value);
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (typeof value === 'function') {
    return '[FUNCTION]';
  }

  if (typeof value !== 'object') {
    return String(value);
  }

  if (value instanceof Error) {
    return {
      name: redactString(value.name),
      message: redactString(value.message),
    };
  }

  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeValue(item, depth + 1));
  }

  const output = {};
  const entries = Object.entries(value).slice(0, MAX_OBJECT_KEYS);

  for (const [key, item] of entries) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = '[REDACTED]';
      continue;
    }

    output[key] = sanitizeValue(item, depth + 1);
  }

  if (Object.keys(value).length > MAX_OBJECT_KEYS) {
    output._truncatedKeys = true;
  }

  return output;
}

// --------------------------------------------------
// Trace factory
// --------------------------------------------------

function createTrace(config = {}) {
  const traceDirectory = config.traceDirectory
    ? path.resolve(config.traceDirectory)
    : path.resolve(process.cwd(), 'traces');

  let initialized = false;
  let closed = false;
  let logFilePath = null;

  // Promise chain used to serialize writes.
  let writeQueue = Promise.resolve();

  // ------------------------------------------------
  // File selection
  // ------------------------------------------------

  function getLogFileName() {
    const date = new Date().toISOString().slice(0, 10);
    return `life-admin-${date}.jsonl`;
  }

  // ------------------------------------------------
  // Initialization
  // ------------------------------------------------

  async function initialize() {
    if (initialized) {
      return;
    }

    if (closed) {
      throw new Error('Trace module has already been closed.');
    }

    await fs.mkdir(traceDirectory, { recursive: true });

    logFilePath = path.join(
      traceDirectory,
      getLogFileName()
    );

    // Ensure the log file exists without overwriting existing records.
    const fileHandle = await fs.open(logFilePath, 'a');

    try {
      await fileHandle.close();
    } catch (error) {
      throw new Error(
        `Unable to initialize trace file: ${error.message}`,
        { cause: error }
      );
    }

    initialized = true;
  }

  // ------------------------------------------------
  // Record event
  // ------------------------------------------------

  async function record(event) {
    if (!initialized) {
      throw new Error(
        'Trace module is not initialized. Call initialize() first.'
      );
    }

    if (closed) {
      throw new Error(
        'Cannot write trace records after close().'
      );
    }

    if (
      !event ||
      typeof event !== 'object' ||
      Array.isArray(event)
    ) {
      throw new TypeError(
        'Trace event must be a valid object.'
      );
    }

    const safeEvent = sanitizeValue(event);

    const recordData = {
      timestamp: new Date().toISOString(),
      application: 'LIFE-ADMIN',
      event: safeEvent,
    };

    const serialized = `${JSON.stringify(recordData)}\n`;

    // Write sequentially while allowing the caller to detect failures.
    const operation = writeQueue.then(async () => {
      if (closed) {
        throw new Error('Trace module closed before write completed.');
      }

      await fs.appendFile(
        logFilePath,
        serialized,
        { encoding: 'utf8' }
      );
    });

    // Keep the queue alive if a write fails, but return the original
    // operation so callers can receive and handle the error.
    writeQueue = operation.catch(() => undefined);

    return operation;
  }

  // ------------------------------------------------
  // Shutdown
  // ------------------------------------------------

  async function close() {
    if (closed) {
      return;
    }

    // Wait for all pending writes before marking the module closed.
    await writeQueue;
    closed = true;
  }

  // ------------------------------------------------
  // Public interface
  // ------------------------------------------------

  return Object.freeze({
    initialize,
    record,
    close,
  });
}

// --------------------------------------------------
// Exports
// --------------------------------------------------

module.exports = {
  createTrace,
};

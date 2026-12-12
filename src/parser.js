'use strict';

class StreamError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'StreamError';
    this.code = code;
  }
}

/**
 * Incremental parser for a single top-level JSON array.
 *
 * Only the element currently being scanned is buffered, and that buffer is
 * trimmed after every push, so memory use is independent of how many
 * elements have been received.  All scanner state lives in this object, so
 * the emitted sequence depends only on the bytes fed in, never on how those
 * bytes were split into chunks (including splits inside a multi-byte UTF-8
 * sequence or inside an escape sequence).
 *
 * An element is emitted as soon as it is complete:
 *   - an object/array element at the `}`/`]` that returns it to depth 0;
 *   - a scalar element at the `,` or `]` that terminates it.
 */
class JsonArrayStreamParser {
  constructor({ maxItemBytes = 1024 * 1024 } = {}) {
    this.maxItemBytes = maxItemBytes;
    this.decoder = new TextDecoder('utf-8', { fatal: true });

    this.buf = '';
    this.pos = 0;
    this.itemStart = 0;

    // 'before' -> not yet seen '['; 'array' -> inside the array; 'done' -> closed.
    this.phase = 'before';
    // 'valueOrEnd' right after '[', 'commaOrEnd' after an emitted element,
    // 'valueOnly' after a comma.
    this.between = 'valueOrEnd';
    this.inItem = false;
    this.itemIsContainer = false;
    this.depth = 0;
    this.inString = false;
    this.escaped = false;

    this.itemCount = 0;
    this.failed = false;
  }

  /**
   * Feed one chunk.  `onItem(value)` runs for every element completed by the
   * chunk, in array order.  Any syntax/encoding error throws StreamError.
   */
  push(bytes, onItem) {
    if (this.failed) {
      throw new StreamError('aborted', 'the stream parser is already aborted');
    }
    let text;
    try {
      text = this.decoder.decode(bytes, { stream: true });
    } catch (_) {
      this.failed = true;
      throw new StreamError('invalid_utf8', 'chunk is not valid UTF-8');
    }
    try {
      this._consume(text, onItem);
    } catch (err) {
      this.failed = true;
      throw err;
    }
  }

  /**
   * Signal end of input.  Throws `truncated_json` unless the array and its
   * last element were closed, and `invalid_utf8` for a partial UTF-8 tail.
   */
  finish(onItem) {
    if (this.failed) {
      throw new StreamError('aborted', 'the stream parser is already aborted');
    }
    let tail;
    try {
      tail = this.decoder.decode();
    } catch (_) {
      this.failed = true;
      throw new StreamError('invalid_utf8', 'stream ends inside a UTF-8 sequence');
    }
    let error = null;
    try {
      if (tail) this._consume(tail, onItem);
    } catch (err) {
      error = err;
    }
    if (error) {
      this.failed = true;
      throw error;
    }

    if (this.phase !== 'done') {
      this.failed = true;
      if (this.phase === 'before') {
        throw new StreamError('truncated_json', 'empty input: expected a JSON array');
      }
      throw new StreamError('truncated_json', 'input ended before the JSON array was closed');
    }
  }

  _consume(text, onItem) {
    if (text) this.buf += text;
    // TextDecoder({ ignoreBOM: false }) strips one leading BOM; tolerate any
    // further copy the way JSON.parse does.
    if (this.phase === 'before' && this.pos < this.buf.length && this.buf[this.pos] === '﻿') {
      this.pos++;
    }
    const len = this.buf.length;

    while (this.pos < len) {
      const ch = this.buf[this.pos];

      if (this.phase === 'done') {
        if (!isWhitespace(ch)) {
          throw new StreamError('invalid_json', 'unexpected data after the JSON array');
        }
        this.pos++;
        continue;
      }

      if (this.phase === 'before') {
        if (isWhitespace(ch)) {
          this.pos++;
        } else if (ch === '[') {
          this.phase = 'array';
          this.between = 'valueOrEnd';
          this.pos++;
        } else {
          throw new StreamError('invalid_json', 'expected a JSON array');
        }
        continue;
      }

      if (!this.inItem) {
        if (isWhitespace(ch)) {
          this.pos++;
          continue;
        }
        if (this.between === 'commaOrEnd') {
          if (ch === ',') {
            this.between = 'valueOnly';
            this.pos++;
            continue;
          }
          if (ch === ']') {
            this.phase = 'done';
            this.pos++;
            continue;
          }
          throw new StreamError('invalid_json', 'missing comma between JSON array elements');
        }
        if (this.between === 'valueOnly') {
          if (ch === ']' || ch === ',') {
            throw new StreamError('invalid_json', 'missing JSON array element after comma');
          }
          this._startItem(ch);
          continue;
        }
        // 'valueOrEnd'
        if (ch === ']') {
          this.phase = 'done';
          this.pos++;
          continue;
        }
        if (ch === ',') {
          throw new StreamError('invalid_json', 'unexpected comma in JSON array');
        }
        this._startItem(ch);
        continue;
      }

      // Inside an element.
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === '\\') {
          this.escaped = true;
        } else if (ch === '"') {
          this.inString = false;
        }
        this.pos++;
        continue;
      }

      if (ch === '"') {
        this.inString = true;
        this.pos++;
        continue;
      }

      if (this.itemIsContainer) {
        if (ch === '{' || ch === '[') {
          this.depth++;
          this.pos++;
          continue;
        }
        if (ch === '}' || ch === ']') {
          this.depth--;
          if (this.depth < 0) {
            throw new StreamError('invalid_json', 'unbalanced brackets in JSON array element');
          }
          this.pos++;
          if (this.depth === 0) {
            this._emit(this.buf.slice(this.itemStart, this.pos), onItem);
            this.between = 'commaOrEnd';
          }
          continue;
        }
        this.pos++;
        continue;
      }

      // Scalar element: it ends at a comma or at the closing bracket.
      if (ch === ',' || ch === ']') {
        this._emit(this.buf.slice(this.itemStart, this.pos), onItem);
        this.between = 'commaOrEnd';
        continue;
      }
      this.pos++;
    }

    this._compact();
  }

  _startItem(ch) {
    this.inItem = true;
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.itemStart = this.pos;
    this.itemIsContainer = ch === '{' || ch === '[';
  }

  _emit(raw, onItem) {
    if (raw.length > this.maxItemBytes) {
      throw new StreamError(
        'item_too_large',
        'a single JSON array element exceeds the configured limit'
      );
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch (_) {
      throw new StreamError('invalid_json', 'a JSON array element is not valid JSON');
    }
    this.inItem = false;
    this.itemIsContainer = false;
    this.itemCount++;
    if (onItem) onItem(value);
  }

  /** Drop consumed input; retain only the element currently being scanned. */
  _compact() {
    if (this.inItem) {
      if (this.buf.length - this.itemStart > this.maxItemBytes) {
        throw new StreamError(
          'item_too_large',
          'a single JSON array element exceeds the configured limit'
        );
      }
      if (this.itemStart > 0) {
        this.buf = this.buf.slice(this.itemStart);
        this.pos -= this.itemStart;
        this.itemStart = 0;
      }
    } else if (this.pos > 0) {
      this.buf = this.buf.slice(this.pos);
      this.pos = 0;
      this.itemStart = 0;
    }
  }
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

module.exports = { JsonArrayStreamParser, StreamError };

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { JsonArrayStreamParser, StreamError } = require('./parser');
const { parseDetection, isDuplicate } = require('./model');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'aborted')),
  received INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS images (
  image_id TEXT PRIMARY KEY,
  image_id_json TEXT NOT NULL
);
-- sid is the suggestion id shown to annotators.  It follows arrival order,
-- which is array order, so identical streams yield identical suggestion ids.
CREATE TABLE IF NOT EXISTS detections (
  sid INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL,
  image_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_id_json TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  w REAL NOT NULL,
  h REAL NOT NULL,
  score REAL NOT NULL,
  adopted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS detections_by_image
  ON detections (image_id, round_id, sid);
CREATE INDEX IF NOT EXISTS detections_by_round
  ON detections (round_id);
CREATE TABLE IF NOT EXISTS annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_id_json TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  w REAL NOT NULL,
  h REAL NOT NULL,
  source_sid INTEGER
);
CREATE INDEX IF NOT EXISTS annotations_by_image
  ON annotations (image_id);
-- A suggestion backs at most one manual annotation, ever.
CREATE UNIQUE INDEX IF NOT EXISTS annotations_one_per_suggestion
  ON annotations (source_sid)
  WHERE source_sid IS NOT NULL;
`;

class AppError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

class Store {
  constructor(filename = ':memory:', { maxItemBytes = 1024 * 1024 } = {}) {
    this.maxItemBytes = maxItemBytes;
    this.parsers = new Map();

    const isMemory = filename === ':memory:';
    if (!isMemory) {
      fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    }
    this.db = new DatabaseSync(filename);
    if (!isMemory) {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
    }
    // Bound the page cache so resident memory does not track database size.
    this.db.exec('PRAGMA cache_size = -4096');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this._recover();

    this.stmt = {
      insertRound: this.db.prepare(
        "INSERT INTO rounds (status, created_at) VALUES ('open', ?)"
      ),
      getRound: this.db.prepare('SELECT * FROM rounds WHERE id = ?'),
      openRound: this.db.prepare(
        "SELECT * FROM rounds WHERE status = 'open' ORDER BY id DESC LIMIT 1"
      ),
      lastClosedRound: this.db.prepare(
        "SELECT * FROM rounds WHERE status = 'closed' ORDER BY id DESC LIMIT 1"
      ),
      closeRound: this.db.prepare(
        "UPDATE rounds SET status = 'closed' WHERE id = ? AND status = 'open'"
      ),
      abortRound: this.db.prepare(
        "UPDATE rounds SET status = 'aborted' WHERE id = ? AND status = 'open'"
      ),
      addReceived: this.db.prepare(
        'UPDATE rounds SET received = received + ? WHERE id = ?'
      ),
      insertImage: this.db.prepare(
        'INSERT INTO images (image_id, image_id_json) VALUES (?, ?) ON CONFLICT (image_id) DO NOTHING'
      ),
      imageJson: this.db.prepare('SELECT image_id_json FROM images WHERE image_id = ?'),
      insertDetection: this.db.prepare(
        `INSERT INTO detections
           (round_id, image_id, category_id, category_id_json, x, y, w, h, score)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      detectionsForImage: this.db.prepare(
        'SELECT * FROM detections WHERE round_id = ? AND image_id = ? ORDER BY sid ASC'
      ),
      anyDetectionById: this.db.prepare('SELECT 1 AS found FROM detections WHERE sid = ?'),
      anyAnnotationFor: this.db.prepare(
        'SELECT 1 AS found FROM annotations WHERE image_id = ? AND source_sid = ?'
      ),
      markAdopted: this.db.prepare(
        'UPDATE detections SET adopted = 1 WHERE sid = ? AND adopted = 0'
      ),
      deleteRoundDetections: this.db.prepare('DELETE FROM detections WHERE round_id = ?'),
      annotationsForImage: this.db.prepare(
        'SELECT * FROM annotations WHERE image_id = ? ORDER BY id ASC'
      ),
      insertAnnotation: this.db.prepare(
        `INSERT INTO annotations
           (image_id, category_id, category_id_json, x, y, w, h, source_sid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      annotationById: this.db.prepare('SELECT * FROM annotations WHERE id = ?'),
    };
  }

  close() {
    this.db.close();
  }

  /** Rounds left open by a crash never completed; their data must not leak. */
  _recover() {
    const open = this.db.prepare("SELECT id FROM rounds WHERE status = 'open'").all();
    if (open.length === 0) return;
    this.tx(() => {
      for (const row of open) {
        this.stmt.abortRound.run(row.id);
        this.stmt.deleteRoundDetections.run(row.id);
      }
    });
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch (_) {
        // Ignore: the original error is the one worth reporting.
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- rounds

  startRound() {
    return this.tx(() => {
      const existing = this.stmt.openRound.get();
      if (existing) {
        throw new AppError(
          409,
          'round_already_open',
          `round ${existing.id} is still open; complete or abort it first`
        );
      }
      const info = this.stmt.insertRound.run(new Date().toISOString());
      return this.stmt.getRound.get(info.lastInsertRowid);
    });
  }

  getRound(roundId) {
    return this.stmt.getRound.get(roundId);
  }

  abortRound(roundId) {
    this._openRoundOrThrow(roundId);
    this._abort(roundId);
    return { round_id: roundId, status: 'aborted' };
  }

  _openRoundOrThrow(roundId) {
    const round = this.stmt.getRound.get(roundId);
    if (!round) {
      throw new AppError(404, 'round_not_found', `round ${roundId} does not exist`);
    }
    if (round.status !== 'open') {
      throw new AppError(409, 'round_not_open', `round ${roundId} is ${round.status}`);
    }
    return round;
  }

  _state(roundId) {
    let state = this.parsers.get(roundId);
    if (!state) {
      state = {
        parser: new JsonArrayStreamParser({ maxItemBytes: this.maxItemBytes }),
        active: false,
      };
      this.parsers.set(roundId, state);
    }
    return state;
  }

  _insertDetection(roundId, det) {
    this.stmt.insertImage.run(det.imageId, det.imageIdJson);
    this.stmt.insertDetection.run(
      roundId,
      det.imageId,
      det.categoryId,
      det.categoryIdJson,
      det.x,
      det.y,
      det.w,
      det.h,
      det.score
    );
  }

  /**
   * Stream one chunk of the round's JSON array.  Each element is stored the
   * moment it closes, inside a transaction covering the whole chunk.  Any
   * parsing or validation failure aborts the entire round, so readers fall
   * back to the last successfully completed result.
   *
   * Only the element currently being scanned is buffered, and only one item
   * is written at a time, so memory stays flat as more images arrive.
   */
  ingestChunk(roundId, bytes) {
    this._openRoundOrThrow(roundId);
    const state = this._state(roundId);
    if (state.active) {
      throw new AppError(409, 'chunk_in_progress', 'another chunk is being streamed');
    }
    state.active = true;

    let added = 0;
    try {
      const ingest = (value) => {
        this._insertDetection(roundId, parseDetection(value));
        added++;
      };
      if (bytes && bytes.length > 0) {
        this.tx(() => state.parser.push(bytes, ingest));
      }
      if (added > 0) {
        this.tx(() => this.stmt.addReceived.run(added, roundId));
      }
      return { round_id: roundId, status: 'open', received: this._received(roundId) };
    } catch (err) {
      this._abort(roundId);
      throw toAppError(err);
    } finally {
      state.active = false;
    }
  }

  /**
   * Finish the array stream.  Truncation (unclosed array or partial UTF-8
   * sequence) aborts the round and is reported; a complete array commits it.
   */
  completeRound(roundId) {
    this._openRoundOrThrow(roundId);
    const state = this._state(roundId);
    if (state.active) {
      throw new AppError(409, 'chunk_in_progress', 'another chunk is being streamed');
    }
    state.active = true;

    let added = 0;
    try {
      const ingest = (value) => {
        this._insertDetection(roundId, parseDetection(value));
        added++;
      };
      this.tx(() => state.parser.finish(ingest));
      this.tx(() => {
        if (added > 0) this.stmt.addReceived.run(added, roundId);
        const info = this.stmt.closeRound.run(roundId);
        if (info.changes !== 1) {
          throw new AppError(409, 'round_not_open', `round ${roundId} is no longer open`);
        }
      });
      this.parsers.delete(roundId);
      const closed = this.stmt.getRound.get(roundId);
      return { round_id: roundId, status: closed.status, received: closed.received };
    } catch (err) {
      this._abort(roundId);
      throw toAppError(err);
    } finally {
      state.active = false;
    }
  }

  _abort(roundId) {
    try {
      this.tx(() => {
        this.stmt.abortRound.run(roundId);
        this.stmt.deleteRoundDetections.run(roundId);
      });
    } finally {
      this.parsers.delete(roundId);
    }
  }

  _received(roundId) {
    const row = this.stmt.getRound.get(roundId);
    return row ? row.received : 0;
  }

  // --------------------------------------------------------------- reading

  /**
   * The round an image displays right now.  As soon as the image's first
   * object closes in the open round, only that round's already-received
   * objects count; until then the last successfully completed round backs
   * the image, and if that round did not mention the image there are no
   * suggestions at all.
   */
  _visibleRound(imageId) {
    const open = this.stmt.openRound.get();
    if (open) {
      const rows = this.stmt.detectionsForImage.all(open.id, imageId);
      if (rows.length > 0) return { round: open, rows };
    }
    const closed = this.stmt.lastClosedRound.get();
    if (!closed) return { round: null, rows: [] };
    return { round: closed, rows: this.stmt.detectionsForImage.all(closed.id, imageId) };
  }

  /**
   * Greedy non-maximum suppression within a category.  Candidates rank by
   * score descending, ties by arrival order.  A candidate is excluded only
   * when it duplicates a manual annotation or an already selected candidate
   * that ranked ahead of it; an excluded candidate never suppresses anyone.
   */
  _select(rows, annotations) {
    const candidates = rows
      .filter((row) => row.adopted === 0)
      .sort((a, b) => (b.score - a.score) || (a.sid - b.sid));

    const selected = [];
    for (const box of candidates) {
      if (annotations.some((a) => a.category_id === box.category_id && isDuplicate(box, a))) {
        continue;
      }
      if (selected.some((s) => s.category_id === box.category_id && isDuplicate(box, s))) {
        continue;
      }
      selected.push(box);
    }
    return selected;
  }

  _annotations(imageId) {
    return this.stmt.annotationsForImage.all(imageId);
  }

  getImage(imageId) {
    const annotations = this._annotations(imageId).map(annotationView);
    const { round, rows } = this._visibleRound(imageId);
    return {
      image_id: this._imageIdView(imageId),
      round_id: round ? round.id : null,
      round_status: round ? round.status : null,
      annotations,
      suggestions: round
        ? this._select(rows, this._annotations(imageId)).map(suggestionView)
        : [],
    };
  }

  _imageIdView(imageId) {
    const row = this.stmt.imageJson.get(imageId);
    return row ? JSON.parse(row.image_id_json) : imageId;
  }

  // -------------------------------------------------------------- adoption

  /**
   * Adopt suggestion `sid` as a manual annotation.  The suggestion must
   * still be part of the image's current recommendation set; anything else
   * (unknown, expired, shadowed by a higher-ranked box, already adopted)
   * conflicts.  The check and both writes share one IMMEDIATE transaction,
   * so concurrent adoption of the same suggestion can succeed only once.
   */
  adoptSuggestion(imageId, sid) {
    return this.tx(() => {
      const { round, rows } = this._visibleRound(imageId);
      const row = rows.find((r) => r.sid === sid);
      if (!row) {
        const known =
          this.stmt.anyDetectionById.get(sid) || this.stmt.anyAnnotationFor.get(imageId, sid);
        if (known) {
          throw new AppError(
            409,
            'suggestion_conflict',
            `suggestion ${sid} has expired and can no longer be adopted`
          );
        }
        throw new AppError(404, 'suggestion_not_found', `suggestion ${sid} does not exist`);
      }
      if (!this._select(rows, this._annotations(imageId)).some((s) => s.sid === sid)) {
        throw new AppError(409, 'suggestion_conflict', `suggestion ${sid} is no longer valid`);
      }

      const marked = this.stmt.markAdopted.run(sid);
      if (marked.changes !== 1) {
        throw new AppError(409, 'suggestion_conflict', `suggestion ${sid} was already adopted`);
      }
      const info = this.stmt.insertAnnotation.run(
        imageId,
        row.category_id,
        row.category_id_json,
        row.x,
        row.y,
        row.w,
        row.h,
        sid
      );
      const annotation = this.stmt.annotationById.get(info.lastInsertRowid);
      return {
        image_id: this._imageIdView(imageId),
        round_id: round.id,
        suggestion_index: sid,
        annotation: annotationView(annotation),
      };
    });
  }
}

function suggestionView(row) {
  return {
    index: row.sid,
    category_id: JSON.parse(row.category_id_json),
    bbox: [row.x, row.y, row.w, row.h],
    score: row.score,
  };
}

function annotationView(row) {
  return {
    annotation_id: row.id,
    category_id: JSON.parse(row.category_id_json),
    bbox: [row.x, row.y, row.w, row.h],
  };
}

function toAppError(err) {
  if (err instanceof AppError) return err;
  if (err instanceof StreamError) {
    const clientError = new Set([
      'invalid_utf8',
      'invalid_json',
      'truncated_json',
      'invalid_item',
      'item_too_large',
    ]).has(err.code);
    return new AppError(clientError ? 400 : 500, err.code, err.message);
  }
  return new AppError(500, 'internal_error', err.message);
}

module.exports = { Store, AppError };

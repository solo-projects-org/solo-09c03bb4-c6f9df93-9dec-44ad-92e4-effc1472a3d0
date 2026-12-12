'use strict';

const { StreamError } = require('./parser');

const MAX_ID_LENGTH = 256;

/**
 * Validate and normalize one detection object from a prelabel round.
 *
 * COCO ids are integers.  They are accepted as JSON integers or non-empty
 * strings and canonicalized to a string so that `7` and `"7"` address the
 * same image.  Non-integer numbers are rejected rather than truncated, which
 * would alias distinct images.  The original JSON form is kept so responses
 * can echo exactly what the client sent.
 */
function parseDetection(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new StreamError('invalid_item', 'detection items must be JSON objects');
  }
  const image = normalizeId(value.image_id, 'image_id');
  const category = normalizeId(value.category_id, 'category_id');
  const bbox = normalizeBbox(value.bbox);
  const score = normalizeScore(value.score);

  return {
    imageId: image.key,
    imageIdJson: JSON.stringify(image.original),
    categoryId: category.key,
    categoryIdJson: JSON.stringify(category.original),
    x: bbox[0],
    y: bbox[1],
    w: bbox[2],
    h: bbox[3],
    score,
  };
}

function normalizeBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    throw new StreamError('invalid_item', 'bbox must be an array of four numbers');
  }
  const clean = [];
  for (const n of bbox) {
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new StreamError('invalid_item', 'bbox must contain only finite numbers');
    }
    clean.push(n);
  }
  if (clean[2] < 0 || clean[3] < 0) {
    throw new StreamError('invalid_item', 'bbox width and height must not be negative');
  }
  return clean;
}

function normalizeScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    throw new StreamError('invalid_item', 'score must be a finite number');
  }
  return score;
}

function normalizeId(value, field) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { key: String(value), original: value };
  }
  if (typeof value === 'string' && value.length > 0) {
    if (value.length > MAX_ID_LENGTH) {
      throw new StreamError('invalid_item', `${field} is too long`);
    }
    return { key: value, original: value };
  }
  throw new StreamError('invalid_item', `${field} must be an integer or a non-empty string`);
}

/** Intersection-over-union of two {x, y, w, h} boxes. */
function iou(a, b) {
  const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (ix <= 0 || iy <= 0) return 0;
  const intersection = ix * iy;
  const union = a.w * a.h + b.w * b.h - intersection;
  return union > 0 ? intersection / union : 0;
}

/** IoU >= 0.5 marks a duplicate suggestion, per the annotation rules. */
function isDuplicate(a, b) {
  return iou(a, b) >= 0.5;
}

module.exports = { parseDetection, normalizeId, iou, isDuplicate, StreamError };

# Prelabel API — streaming pre-annotation for scratch detection

Annotators can start boxing an image while the detection model is still
producing results. The service ingests one COCO-detection JSON **array** per
round in arbitrary UTF-8 chunks, exposes per-image manual annotations and
de-duplicated suggestions, and lets annotators adopt suggestions as manual
annotations.

## Run

```bash
docker compose up --build      # http://localhost:8080
# or
npm start                      # needs Node >= 22.5
npm test
npm run test:memory            # optional: checks heap stays flat
```

State lives in SQLite at `$DB_PATH` (`/data/prelabel.sqlite` in Docker, backed
by the `prelabel-data` volume). `PORT`, `HOST`, `MAX_CHUNK_BYTES`,
`MAX_ITEM_BYTES` and `MAX_BODY_BYTES` are configurable.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/rounds` | start a round (only one may be open) |
| `POST` | `/rounds/{id}/chunks` | append raw bytes of the round's JSON array |
| `POST` | `/rounds/{id}/complete` | finish the array; commits or reports truncation |
| `POST` | `/rounds/{id}/abort` | discard the round |
| `GET` | `/rounds/{id}` | round status and object count |
| `GET` | `/images/{image_id}` | manual annotations + current suggestions |
| `POST` | `/images/{image_id}/suggestions/{index}/adopt` | adopt a suggestion |
| `POST` | `/images/{image_id}/adopt` | same, with `{"index": …}` body |
| `GET` | `/healthz` | liveness |

Round body: a single JSON array of
`{"image_id", "category_id", "bbox": [x, y, w, h], "score"}` objects. Items of
one image need not be adjacent.

`GET /images/{id}` returns:

```json
{
  "image_id": 1,
  "round_id": 7,
  "round_status": "open",
  "annotations": [{"annotation_id": 3, "category_id": 1, "bbox": [0,0,10,10]}],
  "suggestions": [{"index": 42, "category_id": 1, "bbox": [0,0,10,10], "score": 0.9}]
}
```

## Semantics

**Streaming and memory.** The array is parsed incrementally: only the element
currently being scanned is buffered (bounded by `MAX_ITEM_BYTES`) and only one
row is written at a time, so resident memory does not grow with the number of
images. Chunk boundaries may fall anywhere — inside a number, a string, an
escape or a multi-byte UTF-8 character. Byte-for-byte or arbitrarily chunked
sends of the same stream produce identical results and identical suggestion
indices (`index` follows arrival order, which is array order).

**Which suggestions an image sees.** The moment the image's first object
closes in the open round, the image shows only that round's already-received
boxes. Before that it keeps the last successfully completed round's result.
After a normal completion, images absent from the round have no suggestions.
Only one round is open at a time.

**De-duplication.** Within one category, candidates rank by score descending,
ties by arrival order. A candidate is excluded only if it has IoU ≥ 0.5 with a
manual annotation or with an already selected candidate that ranked ahead of
it. Excluded candidates never suppress later ones.

**Adoption.** Adopt by the suggestion's `index`. The service re-checks that the
suggestion is still part of the current recommendation set; unknown indices
return `404`, stale/shadowed/already-adopted ones return `409`
`suggestion_conflict`. Check and write share one `BEGIN IMMEDIATE`
transaction, so concurrent adoption of the same suggestion succeeds exactly
once.

**Failure handling.** Invalid UTF-8, invalid JSON, an oversized item, or a
truncated array detected at `/complete` returns `400` and aborts the round:
its partial rows are discarded and every image falls back to the last
successfully completed round. Manual annotations are never discarded and keep
participating in de-duplication. A round left open by a crash is aborted on
startup.

## Tests

`test/parser.test.js` checks chunk-boundary invariance and parser errors,
`test/api.test.js` covers streaming, visibility switching, de-duplication,
adoption races and rollback, and `test/memory.test.js` asserts the heap stays
flat while the image count grows 10×.

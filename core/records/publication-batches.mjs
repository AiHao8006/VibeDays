// Logical work bounds are independent of the total publication size. The wire
// budget is a conservative client safeguard, not a claimed GitHub commit cap.
export const PUBLICATION_BATCH_DATES = 7;
export const PUBLICATION_BATCH_FILES = 50;
export const PUBLICATION_TREE_BYTES = 6 * 1024 * 1024;
export const PUBLICATION_REFERENCE_FILES = 1000;

export const treeRequestBytes = (tree, baseTree) => Buffer.byteLength(JSON.stringify({ base_tree: baseTree, tree }));

/** Prepare at most seven diary dates or fifty conversation/metadata files per
 * request. A single oversized content entry is returned alone for blob upload;
 * callers never split a JSON document or expose an intermediate branch. */
export function publicationBatches(entries, baseTree) {
  const batches = []; let batch = [], dates = new Set();
  for (const entry of entries) {
    const date = /(?:^|\/)(\d{4}-\d{2}-\d{2})(?:[/.]|$)/.exec(entry.path)?.[1];
    const full = batch.length && (batch.length >= PUBLICATION_BATCH_FILES || date && !dates.has(date) && dates.size >= PUBLICATION_BATCH_DATES
      || treeRequestBytes([...batch, entry], baseTree) > PUBLICATION_TREE_BYTES);
    if (full) { batches.push(batch); batch = []; dates = new Set(); }
    batch.push(entry); if (date) dates.add(date);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** Already stored bodies add only path/SHA metadata. Counting their historical
 * dates as new work would turn a one-day update into dozens of upload calls. */
export function publicationReferenceBatches(entries, baseTree) {
  const batches = []; let batch = [];
  for (const entry of entries) {
    if (batch.length && (batch.length >= PUBLICATION_REFERENCE_FILES || treeRequestBytes([...batch, entry], baseTree) > PUBLICATION_TREE_BYTES)) { batches.push(batch); batch = []; }
    batch.push(entry);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

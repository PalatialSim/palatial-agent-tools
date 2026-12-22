const ROOMY = 440;
// Claude folds anything taller than this behind a "Show more" button. It says that it limits the height, but not to
// what: the limit it names is far above the point where it folds.
const COMPACT = 280;

// How tall the preview is inside a conversation, from the size its host gives it.
export function heightFor({ height, maxHeight } = {}) {
  if (height > 0) return height;
  return maxHeight > 0 ? Math.min(maxHeight, COMPACT) : ROOMY;
}

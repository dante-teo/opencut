function lowerBound(frames: readonly number[], target: number) {
  let low = 0;
  let high = frames.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (frames[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Index requested output frames once for all half-open layer windows. */
export function samplePositions(requested: readonly number[]) {
  const frames = [...new Set(requested)].sort((a, b) => a - b);
  const searchable = !frames.includes(NaN);
  return (first: number, last: number) => {
    if (!searchable || Number.isNaN(first) || Number.isNaN(last))
      return frames.filter((frame) => frame >= first && frame < last);
    return frames.slice(lowerBound(frames, first), lowerBound(frames, last));
  };
}

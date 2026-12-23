const cellLimit = 250_000;
const paragraphs = text => text.replaceAll('\r\n', '\n').split(/\n(?:[^\S\n]*\n)+/).filter(Boolean);

// A bounded patience diff for long chapters. Unique passages anchor the
// comparison. Extend into repeated prose only beside an exact match.
// https://github.com/git/git/blob/master/xdiff/xpatience.c
function orderedPassages(left, right, start, leftEnd, rightEnd) {
  function positions(lines, end) {
    const index = new Map();
    for (let i = start; i < end; i++) {
      const line = lines[i];
      index.set(line, index.has(line) ? -1 : i);
    }
    return index;
  }
  const a = positions(left, leftEnd);
  const b = positions(right, rightEnd);
  const tails = [];
  for (const [line, i] of a) {
    const j = b.get(line);
    if (i < 0 || j === undefined || j < 0) continue;
    let low = 0, high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (tails[mid].j < j) low = mid + 1;
      else high = mid;
    }
    tails[low] = { i, j, previous: tails[low - 1] };
  }
  if (tails.length) return inOrder(tails.at(-1));
  return repeatedPassages(left, right, start, leftEnd, rightEnd);
}

function inOrder(last) {
  const chain = [];
  for (let node = last; node; node = node.previous) chain.push(node);
  return chain.reverse();
}

// With no unique anchor, try a short Myers edit path. Keep just the start
// of each exact run for the same grouping code used by unique passages.
// Discard partial paths on either limit so the full rewrite stays visible.
function repeatedPassages(left, right, start, leftEnd, rightEnd) {
  const maxEdits = 32;
  if (Math.abs(leftEnd - rightEnd) > maxEdits) return [];
  let budget = cellLimit;
  // The caller has already consumed the common prefix.
  let frontier = new Map([[0, { x: start, run: null }]]);
  for (let edits = 1; edits <= maxEdits; edits++) {
    const next = new Map();
    for (let k = -edits; k <= edits; k += 2) {
      // On diagonal k = x - y, retain the furthest reachable pair.
      const drop = frontier.get(k - 1);
      const insert = frontier.get(k + 1);
      const canDrop = drop && drop.x < leftEnd;
      const canInsert = insert && insert.x - (k + 1) < rightEnd;
      if (!canDrop && !canInsert) continue;
      const remove = canDrop && (!canInsert || drop.x >= insert.x);
      const prior = remove ? drop : insert;
      const i = prior.x + (remove ? 1 : 0);
      const j = i - k;
      let x = i, y = j;
      while (x < leftEnd && y < rightEnd) {
        if (--budget < 0) return [];
        if (left[x] !== right[y]) break;
        x++;
        y++;
      }
      const run = x === i ? prior.run : { i, j, previous: prior.run };
      if (x === leftEnd && y === rightEnd) return inOrder(run);
      next.set(k, { x, run });
    }
    frontier = next;
  }
  return [];
}

// Each result keeps the exact paragraph text and the
// order of both inputs, so the view never has to guess which text to display.
export function compareChapterParagraphs(leftText, rightText) {
  const left = paragraphs(leftText);
  const right = paragraphs(rightText);
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd--;
    rightEnd--;
  }
  const changes = [];
  const add = (i, endI, j, endJ) => {
    if (i < endI || j < endJ) changes.push({ left: left.slice(i, endI), right: right.slice(j, endJ) });
  };
  const rows = leftEnd - start;
  const columns = rightEnd - start;
  if (!rows || !columns) {
    add(start, leftEnd, start, rightEnd);
    return { changes, coarse: false };
  }
  if ((rows + 1) * (columns + 1) > cellLimit) {
    let fromI = start, fromJ = start;
    for (const { i, j } of orderedPassages(left, right, start, leftEnd, rightEnd)) {
      if (i < fromI || j < fromJ) continue;
      let x = i, y = j;
      while (x > fromI && y > fromJ && left[x - 1] === right[y - 1]) { x--; y--; }
      add(fromI, x, fromJ, y);
      fromI = i + 1;
      fromJ = j + 1;
      while (fromI < leftEnd && fromJ < rightEnd && left[fromI] === right[fromJ]) {
        fromI++;
        fromJ++;
      }
      // Limit rendered sections as well as alignment work.
      if (changes.length === 63) break;
    }
    add(fromI, leftEnd, fromJ, rightEnd);
    return { changes, coarse: true };
  }

  const stride = columns + 1;
  const lengths = new Uint32Array((rows + 1) * stride);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      const cell = i * stride + j;
      lengths[cell] = left[start + i] === right[start + j]
        ? 1 + lengths[cell + stride + 1]
        : Math.max(lengths[cell + stride], lengths[cell + 1]);
    }
  }
  let i = 0;
  let j = 0;
  let leftFrom = start;
  let rightFrom = start;
  while (i < rows && j < columns) {
    if (left[start + i] === right[start + j]) {
      add(leftFrom, start + i, rightFrom, start + j);
      leftFrom = start + ++i;
      rightFrom = start + ++j;
    } else if (lengths[(i + 1) * stride + j] >= lengths[i * stride + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  add(leftFrom, leftEnd, rightFrom, rightEnd);
  return { changes, coarse: false };
}

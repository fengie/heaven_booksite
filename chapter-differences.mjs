const cellLimit = 250_000;
const paragraphs = text => text.replaceAll('\r\n', '\n').split(/\n(?:[^\S\n]*\n)+/).filter(Boolean);

// Compare saved prose only. Each result keeps the exact paragraph text and the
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
  if (!rows || !columns || (rows + 1) * (columns + 1) > cellLimit) {
    add(start, leftEnd, start, rightEnd);
    return { changes, coarse: Boolean(rows && columns) };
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

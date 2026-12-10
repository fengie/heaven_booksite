export const maxManuscriptLength = 1000000;
export const maxManuscriptBytes = 3 * 1024 * 1024;
export const maxManuscriptChapters = 128;
const maxChapterLength = 180000;
const chapterHeading = /^(?:#{1,6}[ \t]+)?(?:chapter[ \t]+([0-9]{1,5}|[IVXLCDM]+)|(prologue))(?:(?:[ \t]*[:.\u2013\u2014-][ \t]*(.+))|\.)?[ \t]*$/i;
const apparentHeading = /^(?:#{1,6}[ \t]+)?chapter[ \t]+(?:[0-9]|[IVXLCDM]+\b)/i;
const standardRoman = /^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;
const romanValues = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

function chapterNumber(label) {
  if (/^[0-9]/.test(label)) return Number(label);
  const roman = label.toUpperCase();
  if (!standardRoman.test(roman)) return null;
  let total = 0;
  for (let i = 0; i < roman.length; i++) {
    const value = romanValues[roman[i]];
    total += value < romanValues[roman[i + 1]] ? -value : value;
  }
  return total;
}

export function planManuscript(input) {
  const source = typeof input === 'string' ? input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  if (source.length > maxManuscriptLength)
    return { problem: 'Use a manuscript of up to 1,000,000 characters.' };
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(source))
    return { problem: 'Use plain text without control characters.' };
  const lines = source.split('\n');
  const headings = [];
  let fence;
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim())
        fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const markdown = /^#{1,6}[ \t]/.test(line);
    const standalone = (!index || !lines[index - 1].trim()) &&
      (index === lines.length - 1 || !lines[index + 1].trim());
    if (!markdown && !standalone) continue;
    const match = chapterHeading.exec(line);
    if (!match) {
      if (apparentHeading.test(line))
        return { problem: 'Check the chapter heading on line ' + (index + 1) + '. Use Chapter 12 or Chapter XII: Title.' };
      continue;
    }
    const number = match[2] ? 0 : chapterNumber(match[1]);
    if (number === null)
      return { problem: 'Check the Roman chapter number on line ' + (index + 1) + '.' };
    const title = match[3]?.trim() || (number ? 'Chapter ' + number : 'Prologue');
    if (number > 10000 || title.length > 160 || (headings.length && number <= headings.at(-1).number))
      return { problem: 'Check the number, order or title of the heading on line ' + (index + 1) + '.' };
    headings.push({ index, number, title });
    if (headings.length > maxManuscriptChapters)
      return { problem: 'Use up to ' + maxManuscriptChapters + ' chapters in one import.' };
  }
  if (!headings.length) return { problem: 'Add a Prologue or numbered Chapter heading before the first passage.' };
  if (lines.slice(0, headings[0].index).some(line => line.trim()))
    return { problem: 'There is text before the first chapter heading. Place it under a heading so it has a destination.' };
  const chapters = [];
  for (const [position, { index, number, title }] of headings.entries()) {
    const end = headings[position + 1]?.index ?? lines.length;
    const body = lines.slice(index + 1, end).join('\n').trim();
    if (!body) return { problem: 'The heading on line ' + (index + 1) + ' has no chapter text.' };
    if (body.length > maxChapterLength)
      return { problem: 'The chapter starting on line ' + (index + 1) + ' exceeds 180,000 characters.' };
    chapters.push({ chapter: { slug: number ? 'chapter-' + number : 'prologue', number, title, body },
      range: { headingLine: index + 1, lastLine: end } });
  }
  return { source, chapters };
}

export function combineManuscriptFiles(files) {
  if (!files.length || files.length > maxManuscriptChapters)
    return { problem: 'Choose up to ' + maxManuscriptChapters + ' text files.' };
  const plans = [];
  for (const [index, text] of files.entries()) {
    const plan = planManuscript(text);
    if (plan.problem) return { problem: plan.problem, fileIndex: index };
    plans.push(plan);
  }
  plans.sort((left, right) => left.chapters[0].chapter.number - right.chapters[0].chapter.number);
  for (let index = 1; index < plans.length; index++) {
    if (plans[index - 1].chapters.at(-1).chapter.number >= plans[index].chapters[0].chapter.number)
      return { problem: 'Chapter numbers overlap across the selected files. Use separate imports for different editions.' };
  }
  const combined = planManuscript(plans.map(plan => plan.source).join('\n\n'));
  if (combined.problem) return combined;
  const expected = plans.flatMap(plan => plan.chapters.map(({ chapter }) => chapter));
  if (JSON.stringify(combined.chapters.map(({ chapter }) => chapter)) !== JSON.stringify(expected))
    return { problem: 'Combining the files changes a chapter boundary. Check the text at the end of each file.' };
  return combined;
}

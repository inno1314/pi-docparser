export interface TruthQuery {
  text: string;
  match: "glob" | "exact" | "substring" | "regex";
  fuzzy?: boolean;
  /** One occurrence count per physical page, including zeros. */
  expected: number[];
  /** Only for a single expected occurrence, in top-left PDF points. */
  box?: [number, number, number, number];
}

export interface Reference {
  file: string;
  kind: "native" | "legacy" | "columns" | "table" | "scan" | "mixed" | "office";
  pages: string[];
  queries: TruthQuery[];
}

/** Levenshtein on code points or words. Don't allocate a full page-by-page matrix. */
function distance(a: string[], b: string[]) {
  let first = 0;
  let m = a.length;
  let n = b.length;
  while (first < m && first < n && a[first] === b[first]) first++;
  while (first < m && first < n && a[m - 1] === b[n - 1]) {
    m--;
    n--;
  }
  if (first === m || first === n) return Math.abs(m - n);
  const row = new Uint32Array(n - first + 1);
  for (let j = 0; j < row.length; j++) row[j] = j;
  for (let i = first; i < m; i++) {
    let diagonal = row[0]++;
    for (let j = 1; j < row.length; j++) {
      const previous = row[j];
      row[j] = Math.min(row[j - 1] + 1, previous + 1, diagonal + Number(a[i] !== b[first + j - 1]));
      diagonal = previous;
    }
  }
  return row[row.length - 1];
}

export function textErrors(expected: string, actual: string): TextErrors {
  const clean = (text: string) => text.normalize("NFC").trim().replace(/\s+/gu, " ");
  const reference = clean(expected);
  const obtained = clean(actual);
  const chars = Array.from(reference);
  const words = reference ? reference.split(" ") : [];
  return {
    characters: chars.length,
    characterErrors: distance(chars, Array.from(obtained)),
    words: words.length,
    wordErrors: distance(words, obtained ? obtained.split(" ") : []),
  };
}

export interface Location {
  pageNum: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

function intersectionOverUnion([x, y, w, h]: NonNullable<TruthQuery["box"]>, hit: Location) {
  const width = Math.max(0, Math.min(x + w, hit.x + hit.width) - Math.max(x, hit.x));
  const height = Math.max(0, Math.min(y + h, hit.y + hit.height) - Math.max(y, hit.y));
  const intersection = width * height;
  return intersection / (w * h + hit.width * hit.height - intersection);
}

/** Match counts per query and page. Excess matches on one page never pay for misses elsewhere. */
export function scoreQuery(query: TruthQuery, hits: Location[]) {
  const counts = query.expected.map(() => 0);
  let tp = 0;
  let iou = 0;
  for (const hit of hits) {
    const index = hit.pageNum - 1;
    if (index < 0 || index >= counts.length) continue;
    if (++counts[index] <= query.expected[index]) tp++;
    if (query.box && query.expected[index])
      iou = Math.max(iou, intersectionOverUnion(query.box, hit));
  }
  const fp = hits.length - tp;
  const fn = query.expected.reduce((a, b) => a + b, 0) - tp;
  return {
    query: query.text,
    match: query.match,
    fuzzy: query.fuzzy ?? false,
    tp,
    fp,
    fn,
    ...(query.box ? { iou } : {}),
    ...(fp || fn ? { expected: query.expected, actual: counts } : {}),
  };
}

export interface Sample {
  file: string;
  kind: Reference["kind"];
  pages: TextErrors[];
  queries: QueryScore[];
}

interface TextErrors {
  characters: number;
  characterErrors: number;
  words: number;
  wordErrors: number;
}

interface QueryScore {
  tp: number;
  fp: number;
  fn: number;
  iou?: number;
}

export function aggregate(samples: Sample[]) {
  let characters = 0,
    characterErrors = 0,
    words = 0,
    wordErrors = 0,
    pages = 0,
    exactPages = 0;
  let tp = 0,
    fp = 0,
    fn = 0,
    queries = 0,
    correct = 0,
    boxes = 0,
    iou = 0;
  for (const sample of samples) {
    for (const page of sample.pages) {
      pages++;
      if (!page.characterErrors) exactPages++;
      characters += page.characters;
      characterErrors += page.characterErrors;
      words += page.words;
      wordErrors += page.wordErrors;
    }
    for (const q of sample.queries) {
      queries++;
      if (!q.fp && !q.fn) correct++;
      tp += q.tp;
      fp += q.fp;
      fn += q.fn;
      if (q.iou !== undefined) {
        boxes++;
        iou += q.iou;
      }
    }
  }
  const ratio = (n: number, d: number) => (d ? n / d : null);
  return {
    documents: samples.length,
    pages,
    exactPages,
    characters,
    characterErrors,
    words,
    wordErrors,
    cer: ratio(characterErrors, characters),
    wer: ratio(wordErrors, words),
    queries,
    correct,
    tp,
    fp,
    fn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    f1: ratio(2 * tp, 2 * tp + fp + fn),
    boxes,
    meanIoU: ratio(iou, boxes),
  };
}

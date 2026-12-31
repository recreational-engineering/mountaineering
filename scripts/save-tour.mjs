/**
 * Puts a tour from a GitHub issue into tours.json. Run by .github/workflows/save-tour.yml:
 *
 *   node scripts/save-tour.mjs <event.json> <tours.json> <bundled catalog.json> <bot comments.txt> <comment.md>
 *
 * Anybody can write the issue, so its text is only ever read as data here. Prints `action=` and `id=`.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { decodeTour, describeTour, encodeTour, ISSUE_MARKER, ISSUE_PHOTO } from '../src/tour/tour-code.ts';

const APP_URL = 'https://recreational-engineering.github.io/mountaineering/';
const BLOCK = /<!-- tour-data\r?\n([\w.-]{1,30000})\r?\n-->/;

/** 'save' for the owner's own issue, 'approve' for the owner's label, 'propose' for anybody else's issue. */
export function readIntent(event) {
  // By number, which stays with the account when it is renamed
  const owner = event.repository?.owner?.id;
  if (!owner || !String(event.issue?.body ?? '').includes(ISSUE_MARKER)) return 'ignore';
  const isOwner = event.sender?.id === owner;
  if (event.action === 'opened') return isOwner && event.issue.user?.id === owner ? 'save' : 'propose';
  if (event.action === 'labeled' && event.label?.name === 'approved' && isOwner) return 'approve';
  return 'ignore';
}

/** The checked tour of an issue, with the first picture that was dropped into it. */
export function readIssue(body) {
  if (body.split(ISSUE_MARKER).length !== 2) throw new Error('The issue holds more than one tour');
  const block = BLOCK.exec(body);
  if (!block) throw new Error('Tour code is damaged');
  const tour = decodeTour(block[1]);
  const photo = ISSUE_PHOTO.exec(body.replace(block[0], ''))?.[0];
  if (photo && tour.hut) {
    const { photoCredit: _, ...hut } = tour.hut;
    return { ...tour, hut: { ...hut, photo } };
  }
  return tour;
}

/** Stops at a file that it cannot read, so that nobody's tours are overwritten. */
export function readTours(text) {
  const file = JSON.parse(text);
  if (file?.version !== 1 || !Array.isArray(file.tours)) throw new Error('tours.json has an unknown format');
  return file.tours;
}

/** One tour a line, so that the history shows what changed. */
export function writeTours(tours) {
  return `{"version":1,"tours":[\n${tours.map((tour) => JSON.stringify(tour)).join(',\n')}\n]}\n`;
}

export function putTour(tours, tour) {
  const index = tours.findIndex((t) => t.id === tour.id);
  return index < 0 ? [...tours, tour] : tours.with(index, tour);
}

/** Stands in the comment on a proposal, so that an approval counts only for what was shown there. */
export function checkLine(tour) {
  return `Check: ${createHash('sha256').update(JSON.stringify(tour)).digest('hex')}`;
}

/** Whether the issue begins with the facts of its hidden code, so that whoever opened it could read them. */
export function isShownInIssue(body) {
  const facts = describeTour(decodeTour(BLOCK.exec(body)[1]));
  return `${body.replace(/\r\n/g, '\n').trimStart()}\n`.startsWith(`${facts.join('\n')}\n`);
}

/** Only the newest comment counts: the owner may have read nothing but that one. */
function wasShownLast(tour, comments) {
  return comments.split(/\r?\n/).findLast((line) => line.startsWith('Check: ')) === checkLine(tour);
}

function proposalComment(tour, known, isChanged) {
  const replaced = known.find((t) => t.id === tour.id);
  return [
    isChanged
      ? 'This differs from what was shown here before, so it is not saved yet. Add the label `approved` again to save this:'
      : 'Thank you. This is saved for everybody once the owner of the app adds the label `approved`:',
    '',
    '```text',
    ...describeTour(tour),
    `Id: ${tour.id}`,
    ...(replaced ? [`Replaces: ${replaced.name}`] : []),
    checkLine(tour),
    '```',
    '',
    `[Show it in the app](${APP_URL}#tour=${encodeTour(tour)})`,
  ].join('\n');
}

/**
 * What to do with an issue. `known` are the tours that a new one could replace, `comments` what the
 * workflow wrote on the issue so far.
 */
export function handle(event, tours, bundled = [], comments = '') {
  const intent = readIntent(event);
  if (intent === 'ignore') return { action: 'ignore' };
  let tour;
  try {
    tour = readIssue(event.issue.body);
  } catch (error) {
    return { action: 'refuse', comment: `This could not be saved: ${error.message}. Please save it from the app again.` };
  }
  // Anybody can send the owner a filled in issue, and the author can change one until the label is there
  const isSeen = intent === 'save' ? isShownInIssue(event.issue.body) : intent === 'approve' && wasShownLast(tour, comments);
  if (!isSeen) {
    const comment = proposalComment(tour, [...tours, ...bundled], intent === 'approve');
    return { action: intent === 'approve' ? 'ask-again' : 'propose', id: tour.id, comment };
  }
  return {
    action: 'save',
    id: tour.id,
    comment: 'Saved. Everybody sees it in the app within a few minutes.',
    tours: putTour(tours, tour),
  };
}

export function run([eventPath, toursPath, bundledPath, commentsPath, commentPath]) {
  const readList = (path) => (existsSync(path) ? readTours(readFileSync(path, 'utf8')) : []);
  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  const comments = existsSync(commentsPath) ? readFileSync(commentsPath, 'utf8') : '';
  const result = handle(event, readList(toursPath), readList(bundledPath), comments);
  if (result.tours) writeFileSync(toursPath, writeTours(result.tours));
  if (result.comment) writeFileSync(commentPath, result.comment);
  return `action=${result.action}\nid=${result.id ?? ''}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = run(process.argv.slice(2));
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}

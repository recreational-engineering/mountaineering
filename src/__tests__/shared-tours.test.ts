// @ts-expect-error the app itself has no Node types
import { execFileSync } from 'node:child_process';
// @ts-expect-error the app itself has no Node types
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error the app itself has no Node types
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error A script without types
import { checkLine, handle, putTour, readIntent, readIssue, readTours, writeTours } from '../../scripts/save-tour.mjs';
import type { CatalogTour } from '../tour/catalog';
import {
  addPending,
  issueUrl,
  loadSharedTours,
  pendingTours,
  proposalLink,
  removePending,
  tourFromLink,
} from '../tour/shared-tours';
import { checkTour, decodeTour, encodeTour, issueBlock } from '../tour/tour-code';

const OWNER = 'recreational-engineering';
const account = (login: string) => ({ login, id: login === OWNER ? 1 : 2 });
const PHOTO = 'https://github.com/user-attachments/assets/0a1b2c3d-1111-2222-3333-444455556666';

const hut: CatalogTour = {
  id: 'huette-am-see',
  name: 'Hütte am See',
  attributes: ['hike', 'hut'],
  goal: { lng: 11.70712, lat: 47.45671, elevationM: 1834 },
  hut: {
    food: 2,
    pano: 3,
    perks: ['Lake'],
    altitudeM: 1834,
    climbM: 900,
    distanceKm: 7.5,
    driveH: 1.25,
    website: 'https://example.com/hütte?a=1&b=2',
  },
  line: [
    [11.7, 47.45, 934],
    [11.70312, 47.45201, 1200],
    [11.70712, 47.45671, 1834],
  ],
  startName: 'Pertisau',
  isOutAndBack: true,
};

/** A winding trail with far more points than an address can hold. */
const longTour: CatalogTour = {
  ...hut,
  line: Array.from({ length: 9000 }, (_, i) => [
    11 + i * 0.00005 + Math.sin(i / 7) * 0.0004,
    47 + Math.cos(i / 11) * 0.0005,
    Math.round(1500 + Math.sin(i / 300) * 700),
  ]),
};

const bodyOf = (url: string) => new URL(url).searchParams.get('body')!;
const clone = (tour: CatalogTour) => JSON.parse(JSON.stringify(tour));

function makeEvent(
  body: string,
  { action = 'opened', author = OWNER, sender = author, label = '' }: Partial<Record<'action' | 'author' | 'sender' | 'label', string>> = {}
) {
  return {
    action,
    label: { name: label },
    sender: account(sender),
    repository: { owner: account(OWNER) },
    issue: { number: 7, body, user: account(author) },
  };
}

/** A code with a right checksum around any facts, as an attacker would build it. */
function forge(facts: string): string {
  const body = `1.${btoa(facts).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.`;
  let hash = 0x811c9dc5;
  for (const char of body) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return `${body}.${(hash >>> 0).toString(36)}`;
}

describe('tour code', () => {
  it('gives back the same tour', () => {
    expect(decodeTour(encodeTour(hut))).toEqual(hut);
    const { line: _, hut: __, ...bare } = hut;
    expect(decodeTour(encodeTour(bare))).toEqual(bare);
  });

  it('refuses a code that was changed or cut off', () => {
    const code = encodeTour(hut);
    for (const bad of [code.slice(0, -9), code.replace('1.', '2.'), `${code}a`, code.replace(/.(?=\.[^.]+$)/, '_'), '', '1...']) {
      expect(() => decodeTour(bad)).toThrow(/damaged/);
    }
    expect(() => decodeTour('A'.repeat(1e6))).toThrow(/too long/);
  });

  it('refuses hostile facts even with a right checksum', () => {
    const facts = (change: object) => forge(JSON.stringify({ id: 'a', name: 'A', attributes: [], goal: hut.goal, ...change }));
    expect(decodeTour(facts({})).id).toBe('a');
    for (const change of [
      { name: '<script>alert(1)</script>' },
      { name: 'a\nb' },
      { name: 'a\u202eb'.normalize() },
      { name: 'x'.repeat(81) },
      { name: 5 },
      { id: '../../etc' },
      { id: 'A b' },
      { attributes: ['admin'] },
      { attributes: 'hike' },
      { extra: 1 },
      { constructor: 1 },
      { goal: { lng: 2, lat: 47, elevationM: 5 } },
      { goal: { ...hut.goal, elevationM: '5' } },
      { line: hut.line },
      { hut: { ...hut.hut, website: 'javascript:alert(1)' } },
      { hut: { ...hut.hut, website: 'https://a.example/"onload=' } },
      { hut: { ...hut.hut, photo: 'https://evil.example/a.jpg' } },
      { hut: { ...hut.hut, photo: `${PHOTO}/../../../x` } },
      { hut: { ...hut.hut, food: 4 } },
      { hut: { ...hut.hut, perks: Array(13).fill('Lake') } },
    ]) {
      // btoa takes only Latin letters
      const json = JSON.stringify({ id: 'a', name: 'A', attributes: [], goal: hut.goal, ...change });
      const ascii = json.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
      expect(() => decodeTour(forge(ascii)), json).toThrow();
    }
    const proto = `{"__proto__":{"admin":true},"id":"a","name":"A","attributes":[],"goal":${JSON.stringify(hut.goal)}}`;
    expect(() => decodeTour(forge(proto))).toThrow(/unknown field/);
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });

  it('refuses lines outside the Alps or with too many points', () => {
    expect(() => checkTour({ ...hut, line: [[0, 0, 0], [11, 47, 0]] })).toThrow(/longitude/);
    expect(() => checkTour({ ...hut, line: [[11, NaN, 0], [11, 47, 0]] })).toThrow(/latitude/);
    expect(() => checkTour(longTour)).toThrow(/points/);
  });
});

describe('issue and link', () => {
  it('fills in an issue that people and the script can read', () => {
    const url = issueUrl(hut);
    expect(url).toMatch(/^https:\/\/github\.com\/recreational-engineering\/mountaineering\/issues\/new\?title=Hut%3A/);
    expect(bodyOf(url)).toContain('Name: Hütte am See\n');
    expect(readIssue(bodyOf(url))).toEqual(hut);
    expect(readIssue(bodyOf(url).replace(/\n/g, '\r\n'))).toEqual(hut);
  });

  it('shortens a long line until the address fits, also once GitHub asks for a sign-in', () => {
    const url = issueUrl(longTour);
    expect(encodeURIComponent(url).length).toBeLessThanOrEqual(7500);
    const { line } = readIssue(bodyOf(url)) as CatalogTour;
    expect(line!.length).toBeGreaterThan(300);
    expect(line![0]).toEqual([11, 47.0005, 1500]);
    // Saving what was saved changes nothing
    expect(issueUrl({ ...longTour, line })).toBe(url);
  });

  it('says why a tour cannot be saved', () => {
    expect(() => issueUrl({ ...hut, name: '' })).toThrow('Name is empty');
    expect(() => issueUrl({ ...hut, name: '🏔'.repeat(40), startName: '🏔'.repeat(40), hut: { ...hut.hut!, perks: Array.from({ length: 12 }, (_, i) => '🏔'.repeat(18) + i) } })).toThrow('too long');
  });

  it('carries a tour in a link', () => {
    const link = proposalLink(hut);
    expect(link).toMatch(/^https:\/\/recreational-engineering\.github\.io\/mountaineering\/#tour=/);
    expect(tourFromLink(new URL(link).hash)).toEqual(hut);
    for (const bad of ['', '#z=1', '#tour=', '#tour=1.e30..x', `#tour=${'A'.repeat(1e5)}`]) expect(tourFromLink(bad)).toBeNull();
  });
});

describe('workflow script', () => {
  const body = bodyOf(issueUrl(hut));

  it('saves only for the owner', () => {
    expect(readIntent(makeEvent(body))).toBe('save');
    expect(readIntent(makeEvent(body, { author: 'someone' }))).toBe('propose');
    expect(readIntent(makeEvent(body, { author: OWNER, sender: 'someone' }))).toBe('propose');
    const labeled = { action: 'labeled', label: 'approved', author: 'someone' };
    expect(readIntent(makeEvent(body, { ...labeled, sender: OWNER }))).toBe('approve');
    expect(readIntent(makeEvent(body, labeled))).toBe('ignore');
    expect(readIntent(makeEvent(body, { ...labeled, sender: OWNER, label: 'bug' }))).toBe('ignore');
    expect(readIntent(makeEvent(body, { action: 'edited' }))).toBe('ignore');
    expect(readIntent(makeEvent('The map is slow'))).toBe('ignore');
    expect(readIntent({ action: 'opened' })).toBe('ignore');
  });

  it('saves a proposal only as it was shown to the owner', () => {
    const proposal = handle(makeEvent(body, { author: 'someone' }), [{ ...hut, name: 'Old name' }]);
    expect(proposal).toMatchObject({ action: 'propose', id: hut.id });
    expect(proposal.tours).toBeUndefined();
    expect(proposal.comment).toContain('Replaces: Old name');
    const approve = { action: 'labeled', label: 'approved', author: 'someone', sender: OWNER };
    expect(handle(makeEvent(body, approve), [], [], proposal.comment)).toMatchObject({ action: 'save', tours: [hut] });

    const evil = { ...hut, name: 'Evil' };
    // The hash of the other tour in a text that the comment repeats
    const planted = handle(makeEvent(issueBlock(encodeTour({ ...hut, startName: checkLine(evil) })), { author: 'someone' }), []);
    for (const comments of ['', proposal.comment, planted.comment]) {
      const swapped = handle(makeEvent(issueBlock(encodeTour(evil)), approve), [], [], comments);
      expect(swapped.action).toBe('ask-again');
      expect(swapped.tours).toBeUndefined();
    }
  });

  it('counts only the newest comment as shown', () => {
    const other = bodyOf(issueUrl({ ...hut, name: 'Other' }));
    const approve = { action: 'labeled', label: 'approved', author: 'someone', sender: OWNER };
    const first = handle(makeEvent(body, { author: 'someone' }), []).comment!;
    const second = handle(makeEvent(other, approve), [], [], first);
    expect(second.action).toBe('ask-again');
    const comments = `${first}\n${second.comment}`;
    expect(handle(makeEvent(body, approve), [], [], comments).action).toBe('ask-again');
    expect(handle(makeEvent(other, approve), [], [], comments).action).toBe('save');
  });

  it("saves the owner's own issue only when its text shows what the code holds", () => {
    const code = issueBlock(encodeTour(hut));
    for (const text of [`Name: Nice hut\n\n${code}`, code, `Nice hut\n${body}`, `<!--\n${body}`, body.replace('View: ', 'View:  ')]) {
      const result = handle(makeEvent(text), []);
      expect(result.action, text.slice(0, 30)).toBe('propose');
      expect(result.tours).toBeUndefined();
      expect(handle(makeEvent(text, { action: 'labeled', label: 'approved' }), [], [], result.comment).action).toBe('save');
    }
    expect(handle(makeEvent(body.replace(/\n/g, '\r\n')), []).action).toBe('save');
    const withPhoto = body.replace('below this line.', `below this line.\n![a](${PHOTO})`);
    expect(handle(makeEvent(withPhoto), []).tours?.[0].hut?.photo).toBe(PHOTO);
  });

  it('takes the first picture from the issue, and no other address', () => {
    const add = (text: string) => readIssue(`${text}\n${body}`).hut.photo;
    expect(add(`<img width="9" src="${PHOTO}" />\n![b](${PHOTO.replace('0a', 'ff')})`)).toBe(PHOTO);
    expect(add('![a](https://evil.example/user-attachments/assets/x.png)')).toBeUndefined();
    expect(add(`https://evil.example/?${PHOTO.replace('github.com', 'github.com.evil.example')}`)).toBeUndefined();
  });

  it('refuses damaged issues without repeating their text', () => {
    for (const text of [body + body, body.replace('-->', ''), body.replace(/\n1\./, '\n1.x'), issueBlock('$(rm -rf /)')]) {
      const result = handle(makeEvent(text), [hut]);
      expect(result.action).toBe('refuse');
      expect(result.tours).toBeUndefined();
      expect(result.comment).not.toContain('rm -rf');
    }
  });

  it('replaces a tour with the same id and keeps the others', () => {
    const other = { ...hut, id: 'other' };
    const list = putTour([hut, other], { ...hut, name: 'New' });
    expect(list.map((t: CatalogTour) => t.name)).toEqual(['New', hut.name]);
    expect(readTours(writeTours(list))).toEqual(list);
    expect(() => readTours('{"tours":[]}')).toThrow();
    expect(() => readTours('')).toThrow();
  });

  it('runs on files like in the workflow', () => {
    const dir = mkdtempSync(`${tmpdir()}/save-tour-`);
    const run = (event: object) => {
      writeFileSync(`${dir}/event.json`, JSON.stringify(event));
      const files = ['event.json', 'tours.json', 'catalog.json', 'comments.txt', 'comment.md'].map((f) => `${dir}/${f}`);
      return execFileSync('node', ['scripts/save-tour.mjs', ...files], { encoding: 'utf8', stdio: 'pipe' });
    };
    try {
      expect(run(makeEvent(body, { author: 'someone' }))).toBe(`action=propose\nid=${hut.id}\n`);
      expect(existsSync(`${dir}/tours.json`)).toBe(false);
      expect(run(makeEvent(body))).toBe(`action=save\nid=${hut.id}\n`);
      expect(JSON.parse(readFileSync(`${dir}/tours.json`, 'utf8'))).toEqual({ version: 1, tours: [hut] });
      expect(readFileSync(`${dir}/comment.md`, 'utf8')).toContain('Saved');
      writeFileSync(`${dir}/tours.json`, 'broken');
      expect(() => run(makeEvent(body))).toThrow();
      expect(readFileSync(`${dir}/tours.json`, 'utf8')).toBe('broken');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('shared list', () => {
  const answer = (value: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(value), { status })) as unknown as typeof fetch;
  const offline = (async () => {
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;

  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('skips bad entries and keeps the last copy for offline', async () => {
    const file = { version: 1, tours: [null, { id: 'x' }, hut, { ...hut, id: 'b', name: '<b>' }] };
    expect(await loadSharedTours(answer(file))).toEqual([hut]);
    expect(await loadSharedTours(offline)).toEqual([hut]);
    expect(await loadSharedTours(answer({}, 500))).toEqual([hut]);
    expect(await loadSharedTours(answer('nonsense'))).toEqual([hut]);
  });

  it('is empty while nobody saved anything', async () => {
    expect(await loadSharedTours(answer('', 404))).toEqual([]);
    expect(await loadSharedTours(offline)).toEqual([]);
  });

  it('keeps a pending tour until the same content is shared', async () => {
    expect(addPending(longTour)).toBe(true);
    addPending(hut);
    expect(pendingTours()).toEqual([hut]);
    await loadSharedTours(offline);
    await loadSharedTours(answer({ version: 1, tours: [{ ...hut, name: 'Before the edit' }] }));
    expect(pendingTours()).toEqual([hut]);
    const withPhoto = clone(hut);
    withPhoto.hut!.photo = PHOTO;
    await loadSharedTours(answer({ version: 1, tours: [withPhoto] }));
    expect(pendingTours()).toEqual([]);
  });

  it('recognises a shortened tour once it arrives', async () => {
    addPending(longTour);
    await loadSharedTours(answer({ version: 1, tours: [readIssue(bodyOf(issueUrl(longTour)))] }));
    expect(pendingTours()).toEqual([]);
  });

  it('removes a pending tour, and works without storage', () => {
    addPending(hut);
    removePending(hut.id);
    expect(pendingTours()).toEqual([]);
    vi.stubGlobal('localStorage', undefined);
    expect(addPending(hut)).toBe(false);
    expect(pendingTours()).toEqual([]);
  });
});

'use strict';

// Quebec jokes, read from two public pages (no API exists for them):
// - StuneJoke: 100 short jokes on one page (main source, the one with the most jokes).
// - ConneriesQc: the "jokes plates" volumes, read from the category's RSS feed (fallback).
// Each page is fetched at most every 12 h; a joke is picked at random among those not seen yet.

const CACHE_MS = 12 * 3600e3;
const cache = new Map(); // url -> { at, jokes }

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', ndash: '–', mdash: '—', laquo: '«', raquo: '»' };

function decode(html) {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[ \t ]+/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

// Short, stable id from the text, so a joke is never shown twice even if the page is reordered.
function hashId(text) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0;
  return h.toString(36);
}

async function fetchText(url, userAgent) {
  const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

async function cached(url, userAgent, parse) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.jokes;
  const jokes = parse(await fetchText(url, userAgent));
  if (!jokes.length) throw new Error(`${url}: aucune blague trouvée (la page a changé ?)`);
  cache.set(url, { at: Date.now(), jokes });
  return jokes;
}

const STUNEJOKE_URL = 'https://stunejoke.com/blog/100-meilleures-blagues-quebecoises-2026.html';

function parseStuneJoke(html) {
  const re = /<div class="joke-setup">([\s\S]*?)<\/div>\s*<div class="joke-punchline">([\s\S]*?)<\/div>/g;
  return [...html.matchAll(re)].map((m) => `${decode(m[1])}\n${decode(m[2])}`);
}

const CONNERIES_URL = 'https://www.conneriesqc.com/category/jokes-plates/feed/';

// Each joke is a "<p>N- question … réponse</p>" in the posts' content.
function parseConneries(xml) {
  const jokes = [];
  for (const [, content] of xml.matchAll(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]>/g)) {
    for (const [, p] of content.matchAll(/<p>\s*\d+\s*-\s*([\s\S]*?)<\/p>/g)) {
      // A paragraph can hold several numbered jokes, one per line.
      for (let text of decode(p).split(/\n\s*\d+\s*-\s*/)) {
        text = text.split('\n').filter((l) => !/^Tagger /i.test(l)).join('\n')
          .replace(/\s*(Réponse|Rép\.?)\s*:\s*/i, '\n').replace(/\s*(–>|->)\s*/, '\n');
        // One line "Question? Réponse": cut after the first question mark.
        if (!text.includes('\n')) text = text.replace(/\s*\?\s+(?=\S)/, ' ?\n');
        if (text.trim()) jokes.push(text.trim());
      }
    }
  }
  return jokes;
}

function sourceFn(name, label, url, pageUrl, parse) {
  const fn = async function ({ userAgent, isNew }) {
    const jokes = await cached(url, userAgent, parse);
    const fresh = jokes.filter((t) => isNew(`${name}:${hashId(t)}`));
    if (!fresh.length) throw new Error(`${label}: toutes les blagues ont déjà été montrées`);
    const text = fresh[Math.floor(Math.random() * fresh.length)];
    return { id: `${name}:${hashId(text)}`, text, source: label, sourceUrl: pageUrl };
  };
  Object.defineProperty(fn, 'name', { value: name });
  fn.label = label;
  fn.pageUrl = pageUrl;
  // Every joke of the page with its id (for the admin stats).
  fn.list = async (userAgent) => (await cached(url, userAgent, parse)).map((text) => ({ id: `${name}:${hashId(text)}`, text }));
  return fn;
}

module.exports = {
  stuneJoke: sourceFn('stunejoke', 'StuneJoke', STUNEJOKE_URL, STUNEJOKE_URL, parseStuneJoke),
  conneriesQc: sourceFn('conneriesqc', 'ConneriesQc', CONNERIES_URL, 'https://www.conneriesqc.com/category/jokes-plates/', parseConneries),
  _parse: { parseStuneJoke, parseConneries },
};

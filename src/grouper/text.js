// Turns a tab into the short text that gets embedded, and the plain-text
// helpers the grouper uses for site matching and naming.

const STOPWORDS = new Set(
  `a about above after again all also am an and any are as at be because been before being below between both but by can
  could did do does doing down during each few for from further had has have having he her here hers him his how i if in
  into is it its itself just me more most my no nor not now of off on once only or other our ours out over own same she
  should so some such than that the their them then there these they this those through to too under until up very was
  we were what when where which while who whom why will with would you your yours vs via new get got use using best top
  how-to guide official home page site welcome login sign log free online review reviews com www http https html htm php
  index search results result watch video videos read more next prev previous untitled tab loading`
    .split(/\s+/)
    .filter(Boolean),
);

// Hosts where the first label is generic rather than the site's name.
const MULTI_PART_TLDS = new Set(['co.uk', 'com.au', 'co.jp', 'co.nz', 'com.br', 'co.in', 'org.uk', 'ac.uk', 'gov.uk']);

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

// "docs.github.com" and "github.com" are the same site.
function siteOf(url) {
  const host = hostOf(url);
  if (!host || /^[\d.]+$/.test(host)) return host;
  const parts = host.split('.');
  const lastTwo = parts.slice(-2).join('.');
  return MULTI_PART_TLDS.has(lastTwo) ? parts.slice(-3).join('.') : lastTwo;
}

// "github.com" -> "Github"; used only when a page gives no site name.
function prettySite(site) {
  const label = site.split('.')[0] || site;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

const clip = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// Short, information-dense text for the embedding model. Titles carry most
// of the signal; the description and first heading help when titles are terse.
function tabText(tab) {
  const meta = tab.meta || {};
  const title = clip(tab.title && tab.title !== tab.url ? tab.title : '', 160);
  const site = clip(meta.siteName, 40) || hostOf(tab.url);
  const parts = [title, site];
  const h1 = clip(meta.h1, 100);
  if (h1 && !title.toLowerCase().includes(h1.toLowerCase())) parts.push(h1);
  const desc = clip(meta.description, 220);
  if (desc) parts.push(desc);
  if (!title) parts.push(pathWords(tab.url));
  return parts.filter(Boolean).join('. ');
}

function pathWords(url) {
  try {
    return decodeURIComponent(new URL(url).pathname)
      .split(/[/_\-+.]+/)
      .filter((w) => /^[a-z]{3,}$/i.test(w))
      .slice(0, 8)
      .join(' ');
  } catch {
    return '';
  }
}

// Words and two-word phrases for naming a group, keeping the casing the page
// used ("iPhone", "React") so names read naturally.
function phrases(text) {
  const out = new Map();
  const keep = (w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase()) && !/^\d+$/.test(w);
  // Two-word phrases never cross punctuation: "Trail, Colorado" is not a phrase.
  for (const segment of (text || '').split(/[,.;:!?|()[\]{}"“”·–—\/]|\s-\s/)) {
    const words = segment.match(/[\p{L}][\p{L}\p{N}'’+#]*/gu) || [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!keep(w)) continue;
      if (!out.has(w.toLowerCase())) out.set(w.toLowerCase(), w);
      const next = words[i + 1];
      if (next && keep(next)) {
        const bi = `${w} ${next}`;
        if (!out.has(bi.toLowerCase())) out.set(bi.toLowerCase(), bi);
      }
    }
  }
  return out; // lowercase key -> display form
}

module.exports = { hostOf, siteOf, prettySite, tabText, phrases, STOPWORDS };

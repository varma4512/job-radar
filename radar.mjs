#!/usr/bin/env node
// job-radar: reads public ATS job feeds and remote job boards, keeps the jobs
// that fit each person's profile in profiles/, and writes only the NEW ones to
// out/<profile>/new.json for the Claude job scan to judge. Zero dependencies (Node 20+).
//
//   node radar.mjs                 normal run (updates state/ and out/)
//   node radar.mjs --dry-run       fetch and print, write nothing
//   node radar.mjs --only "Deel"   one company or board (with --dry-run to test a slug)
//   node radar.mjs --profile kirtan  one person's profile only (profiles/<id>.json)
//
// Every board is fetched once per run; each profile in profiles/ then judges the same
// jobs and gets its own out/<id>/ files and state/<id>/seen.json memory.
//
// Endpoints are the vendors' documented public job-board APIs (no login, no
// scraping of pages that forbid it). Keka endpoints follow career-ops
// (MIT, github.com/santifer/career-ops, providers/keka.mjs).

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const ONLY = args.includes('--only') ? args[args.indexOf('--only') + 1]?.toLowerCase() : null;
const PROFILE_ONLY = args.includes('--profile') ? args[args.indexOf('--profile') + 1]?.toLowerCase() : null;
const UA = 'job-radar/1.0 (personal job search; github actions)';
const DAY = 86_400_000;

// ---------- text helpers ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export function decodeEntities(s = '') {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z0-9#]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
export function htmlToText(html = '') {
  // Greenhouse escapes its HTML once, so decode, strip, decode again.
  return decodeEntities(
    decodeEntities(String(html))
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|li|div|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/[ \t\f\v]+/g, ' ').replace(/\n\s*/g, '\n').trim();
}
const toMs = (v) => {
  if (v == null || v === '') return undefined;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v; // seconds or ms
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
};

// ---------- profile filters ----------
let P; // profile, loaded in main()
const rx = (list) => new RegExp(`(${list.join('|')})`, 'i');

export function classifyLocation(locText = '', remoteFlag = false, profile = P) {
  const t = ` ${String(locText).toLowerCase()} `;
  const india = rx(profile.location.india).test(t);
  const home = rx(profile.location.home).test(t);
  const global = rx(profile.location.global).test(t);
  const remoteWord = remoteFlag || /remote|work from home|wfh|distributed/.test(t);
  const foreign = rx(profile.location.foreign).test(t);
  if (home) return remoteWord ? 'remote-india' : 'ahmedabad';
  if (india && remoteWord) return 'remote-india';
  if (global && remoteWord) return 'remote-global';
  if (india) return 'india-office';
  if (global) return 'remote-global';
  if (remoteWord && !foreign) {
    // "Remote" alone is unclear; "Remote - Colombia" or "Remote job; Dubai" names a place that is not India.
    const rest = t.replace(/remote|work from home|wfh|distributed|job|jobs|100%|first|only|anywhere|[^a-z]+/g, ' ').trim();
    return rest ? null : 'remote-unclear';
  }
  return null; // foreign-only, or an office abroad
}

export function titleFits(title = '', profile = P) {
  const t = title.toLowerCase();
  if (!rx(profile.title.include).test(t)) return false;
  if (rx(profile.title.exclude).test(t)) return false;
  // "Senior Java Engineer" etc.: another main language and no JS/TS/full-stack word
  if (rx(profile.title.otherLanguages).test(t) && !rx(profile.stack.mine).test(t)) return false;
  return true;
}

// Years of experience asked: the first "N years" / "N-M years" / "N+ yrs" that reads as an
// experience requirement (company history like "60 years of lending" is skipped).
export function yearsAsked(text = '') {
  const re = /(\d{1,2})(?:\.\d)?\s*\+?\s*(?:(?:-|–|to)\s*(\d{1,2})(?:\.\d)?\s*\+?\s*)?(?:years?|yrs?)\b/gi;
  for (const m of String(text).matchAll(re)) {
    const min = Number(m[1]);
    const max = m[2] ? Number(m[2]) : null;
    if (min > 20 || (max !== null && (max > 25 || max < min))) continue;
    const around = text.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80).toLowerCase();
    if (!/experience|\bexp\b|hands[- ]on|professional|industry|working|of (backend|software|full|engineering|development)|building|developing/.test(around)) continue;
    return { min, max, text: m[0].trim() };
  }
  return null;
}

export function stackSignal(text = '', profile = P) {
  const t = text.toLowerCase();
  const mine = [...new Set((t.match(new RegExp(profile.stack.mine.join('|'), 'gi')) || []).map((s) => s.toLowerCase()))];
  const other = [...new Set((t.match(new RegExp(profile.stack.other.join('|'), 'gi')) || []).map((s) => s.toLowerCase().trim()))];
  const y = yearsAsked(text);
  return { mine, other, years: y ? y.text : null, yearsMin: y ? y.min : null, yearsMax: y ? y.max : null };
}

export const experienceYears = (since, now = Date.now()) => (now - Date.parse(since)) / (365.25 * DAY);

// Does the experience the post asks for suit this person?
export function yearsFit(sig, profile = P, now = Date.now()) {
  const y = profile.years || {};
  if (sig.yearsMin === null) return true;
  if (y.floor !== undefined && sig.yearsMin < y.floor) return false;
  if (y.experienceSince) {
    const mine = experienceYears(y.experienceSince, now);
    const tol = y.toleranceYears ?? 0.5;
    if (sig.yearsMin > mine + tol) return false;
    if (sig.yearsMax !== null && sig.yearsMax < mine - tol) return false;
  }
  return true;
}

// A post that says the hire must live in another country, even though its board said "Anywhere".
const RESIDENCY = new RegExp([
  String.raw`\b(must|need to|needs to|required to|should|have to)\s+(be\s+)?(currently\s+)?(based|located|living|reside|residing|resident)\s+(in|within)\s+(the\s+)?(us|u\.s\.|usa|united states|canada|uk|united kingdom|europe|the eu|eu|latam|latin america|north america|the americas|americas|brazil|mexico|colombia|argentina)\b`,
  String.raw`\b(us|u\.s\.|usa|canada|uk)[- ](based|only)\b`,
  String.raw`\bauthori[sz]ed to work in the (us|u\.s\.|united states|uk|united kingdom|canada)\b`,
  String.raw`\b(open|available) (only )?to (candidates|applicants) (in|from) (the\s+)?(us|u\.s\.|usa|united states|canada|uk|europe|latam|americas)\b`,
].join('|'), 'i');
export const residencyLimited = (text = '') => RESIDENCY.test(text);

// "Senior Software Engineer (Mexico)" or "... - Canada": the title names a country that is not India.
export function titleNamesForeignPlace(title = '', profile = P) {
  const t = ` ${title.toLowerCase()} `;
  return rx(profile.location.foreign).test(t) && !rx(profile.location.india).test(t) && !rx(profile.location.home).test(t) && !rx(profile.location.global).test(t);
}

// A short extract the scan can judge without opening the page.
export function snippet(text = '', max = 600) {
  const sentences = text.split(/(?<=[.!?\n])\s+/);
  const keep = sentences.filter((s) => /year|experience|node|typescript|javascript|remote|india|timezone|time zone|ist|utc|salary|lpa|\$|€|backend|must|require/i.test(s));
  return (keep.length ? keep : sentences).join(' ').replace(/\s+/g, ' ').slice(0, max);
}

// ---------- http ----------
export const fixtureName = (url) => url.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '_').slice(0, 150);

async function http(url, { json = true, method = 'GET', body, headers = {} } = {}) {
  if (process.env.RADAR_FIXTURES) {
    // Offline test mode: responses come from files named after the URL.
    const f = path.join(process.env.RADAR_FIXTURES, fixtureName(url));
    if (!existsSync(f)) {
      const e = new Error(`HTTP 404 for ${url} (no fixture ${path.basename(f)})`);
      e.status = 404;
      throw e;
    }
    const txt = await readFile(f, 'utf8');
    return json ? JSON.parse(txt) : txt;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    try {
      const res = await fetch(url, {
        method,
        body,
        signal: ctrl.signal,
        headers: { 'user-agent': UA, accept: json ? 'application/json' : '*/*', ...headers },
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        const e = new Error(`HTTP ${res.status} for ${url}`);
        e.status = res.status;
        throw e;
      }
      return json ? await res.json() : await res.text();
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------- ATS adapters: each returns [{id,title,location,remote,url,postedAt,text}] ----------
const adapters = {
  async greenhouse(c) {
    const d = await http(`https://boards-api.greenhouse.io/v1/boards/${c.slug}/jobs?content=true`);
    return (d.jobs || []).map((j) => ({
      id: j.id,
      title: j.title,
      location: [j.location?.name, ...(j.offices || []).map((o) => o.name)].filter(Boolean).join('; '),
      remote: /remote/i.test(j.location?.name || ''),
      url: j.absolute_url,
      postedAt: toMs(j.first_published || j.updated_at),
      text: htmlToText(j.content),
    }));
  },
  async lever(c) {
    let d;
    try {
      d = await http(`https://api.lever.co/v0/postings/${c.slug}?mode=json`);
    } catch (e) {
      if (e.status !== 404) throw e;
      d = await http(`https://api.eu.lever.co/v0/postings/${c.slug}?mode=json`);
    }
    return (d || []).map((j) => ({
      id: j.id,
      title: j.text,
      location: [...new Set([j.categories?.location, ...(j.categories?.allLocations || [])].filter(Boolean))].join('; '),
      remote: j.workplaceType === 'remote',
      url: j.hostedUrl,
      postedAt: toMs(j.createdAt),
      text: [j.descriptionPlain, ...(j.lists || []).map((l) => `${l.text}: ${htmlToText(l.content)}`), j.additionalPlain].filter(Boolean).join('\n'),
    }));
  },
  async ashby(c) {
    const d = await http(`https://api.ashbyhq.com/posting-api/job-board/${c.slug}?includeCompensation=true`);
    return (d.jobs || []).filter((j) => j.isListed !== false).map((j) => ({
      id: j.id,
      title: j.title,
      location: [j.location, ...(j.secondaryLocations || []).map((s) => s.location), j.address?.postalAddress?.addressCountry].filter(Boolean).join('; '),
      // Ashby sets isRemote=true on many Hybrid office roles (seen 16 Dec 2026: CodeRabbit,
      // Headout, Nightfall Bengaluru), so trust workplaceType when the board gives one.
      remote: j.workplaceType ? j.workplaceType === 'Remote' : j.isRemote === true,
      url: j.jobUrl,
      postedAt: toMs(j.publishedAt),
      text: [j.descriptionPlain, j.compensation?.compensationTierSummary].filter(Boolean).join('\n'),
    }));
  },
  async workable(c) {
    const d = await http(`https://apply.workable.com/api/v1/widget/accounts/${c.slug}?details=true`);
    return (d.jobs || []).map((j) => ({
      id: j.shortcode,
      title: j.title,
      location: [...(j.locations || []).map((l) => [l.city, l.country].filter(Boolean).join(', ')), [j.city, j.country].filter(Boolean).join(', ')].filter(Boolean).join('; '),
      remote: j.telecommuting === true,
      url: j.url || `https://apply.workable.com/${c.slug}/j/${j.shortcode}/`,
      postedAt: toMs(j.published_on || j.created_at),
      text: htmlToText(j.description),
    }));
  },
  async recruitee(c) {
    const d = await http(`https://${c.slug}.recruitee.com/api/offers/`);
    return (d.offers || []).map((j) => ({
      id: j.id,
      title: j.title,
      location: [j.location, j.city, j.country].filter(Boolean).join('; '),
      remote: j.remote === true,
      url: j.careers_url,
      postedAt: toMs(j.published_at),
      text: htmlToText(`${j.description || ''} ${j.requirements || ''}`),
    }));
  },
  async smartrecruiters(c) {
    const out = [];
    for (let offset = 0; offset < 500; offset += 100) {
      const d = await http(`https://api.smartrecruiters.com/v1/companies/${c.slug}/postings?limit=100&offset=${offset}`);
      for (const j of d.content || []) {
        out.push({
          id: j.id,
          title: j.name,
          location: j.location?.fullLocation || [j.location?.city, j.location?.country].filter(Boolean).join(', '),
          remote: j.location?.remote === true,
          url: `https://jobs.smartrecruiters.com/${c.slug}/${j.id}`,
          postedAt: toMs(j.releasedDate),
          text: '',
        });
      }
      if (!d.content || d.content.length < 100) break;
    }
    return out;
  },
  async workday(c) {
    // slug = "<tenant>/<wdN>/<site>", e.g. "postman/wd108/careers". List only (no descriptions).
    const [tenant, wd, site] = c.slug.split('/');
    const base = `https://${tenant}.${wd}.myworkdayjobs.com`;
    const out = [];
    for (let offset = 0; offset < 400; offset += 20) {
      const d = await http(`${base}/wday/cxs/${tenant}/${site}/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: '' }),
      });
      for (const j of d.jobPostings || []) {
        out.push({
          id: j.externalPath, title: j.title, location: j.locationsText || '', remote: /remote/i.test(j.locationsText || ''),
          url: `${base}/${site}${j.externalPath}`, postedAt: undefined, text: '',
        });
      }
      if (!d.jobPostings || d.jobPostings.length < 20 || out.length >= (d.total || 0)) break;
    }
    return out;
  },
  async keka(c) {
    const origin = `https://${c.slug}.keka.com`;
    let d;
    try {
      d = await http(`${origin}/careers/api/jobs/default/active`);
    } catch {
      const shell = await http(`${origin}/careers`, { json: false });
      const m = shell.match(/\/ats\/documents\/([0-9a-f-]{36})\/careerportal\//i);
      if (!m) throw new Error('keka: no job list endpoint and no embedjobs identifier');
      d = await http(`${origin}/careers/api/embedjobs/default/active/${m[1].toLowerCase()}`);
    }
    return (Array.isArray(d) ? d : []).map((j) => ({
      id: j.id,
      title: j.title,
      location: (j.jobLocations || []).map((l) => [l.city, l.countryName].filter(Boolean).join(', ') || l.name).filter(Boolean).join('; '),
      remote: /remote/i.test(JSON.stringify(j.jobLocations || [])) || j.isRemote === true,
      url: `${origin}/careers/jobdetails/${j.id}`,
      postedAt: toMs(j.publishedOn),
      text: htmlToText(j.description),
    }));
  },
};

// ---------- remote boards: return the same shape plus company ----------
const boards = {
  async remotive() {
    const d = await http('https://remotive.com/api/remote-jobs?category=software-dev');
    return (d.jobs || []).map((j) => ({
      id: j.id, company: j.company_name, title: j.title, location: j.candidate_required_location || '',
      remote: true, url: j.url, postedAt: toMs(j.publication_date), text: `${(j.tags || []).join(' ')} ${htmlToText(j.description)}`,
    }));
  },
  async remoteok() {
    const d = await http('https://remoteok.com/api');
    return (Array.isArray(d) ? d : []).filter((j) => j && j.id && j.position).map((j) => ({
      id: j.id, company: j.company, title: j.position, location: j.location || '',
      remote: true, url: j.url, postedAt: toMs(j.date), text: `${(j.tags || []).join(' ')} ${htmlToText(j.description)}`,
    }));
  },
  async wwr(b) {
    const xml = await http(b.url, { json: false });
    const tag = (s, n) => decodeEntities((s.match(new RegExp(`<${n}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${n}>`)) || [])[1] || '').trim();
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
      const full = tag(it, 'title');
      const i = full.indexOf(':');
      return {
        id: tag(it, 'guid') || tag(it, 'link'), company: i > 0 ? full.slice(0, i).trim() : '', title: i > 0 ? full.slice(i + 1).trim() : full,
        location: tag(it, 'region'), remote: true, url: tag(it, 'link'), postedAt: toMs(tag(it, 'pubDate')), text: htmlToText(tag(it, 'description')),
      };
    });
  },
  async himalayas() {
    // The API returns at most 20 jobs a page whatever limit asks, so page by what came back.
    const out = [];
    for (let offset = 0, page = 0; offset < 300 && page < 20; page++) {
      const d = await http(`https://himalayas.app/jobs/api?limit=100&offset=${offset}`);
      const got = (d.jobs || []).length;
      for (const j of d.jobs || []) {
        const restr = j.locationRestrictions || [];
        out.push({
          id: j.guid || j.applicationLink, company: j.companyName, title: j.title,
          location: restr.length ? restr.join('; ') : 'Anywhere', remote: true,
          url: j.applicationLink || j.guid, postedAt: toMs(j.pubDate), text: `${(j.categories || []).join(' ')} ${htmlToText(j.description)}`,
        });
      }
      if (!got) break;
      offset += got;
    }
    return out;
  },
};

// ---------- discovery: companies from the Iris remote-jobs sheet ----------
// The Iris sheet (public Google Sheet, updated daily) lists remote roles by country. Its
// company names are mostly the companies' own job-board names (tilthq, firstwork, kantiv),
// so each name is tried on Greenhouse, Ashby, Lever and Workable and, when one has jobs,
// that board is read like any company in companies.json. Iris's own links and "remote"
// label are never used: jobs come only from the company's board.
export const normName = (s = '') => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

export function parseCsv(text = '') {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Companies in an Iris tab with at least one role in the wanted domains and levels.
// Columns: Company | Role | Country | Domain | Experience | Apply | Added.
export function irisCompanies(rows, d) {
  const domains = new Set(d.domains), levels = new Set(d.levels);
  const role = new RegExp(d.roleWords.join('|'), 'i');
  const skip = new RegExp(`^(${d.exclude.map(normName).join('|')})$`);
  const out = new Map();
  for (const r of rows) {
    const [company, title, , domain, level] = r.map((c) => (c || '').replace(/[‎‏]/g, '').trim());
    if (!company || !title || company === 'Company' || !domains.has(domain) || !levels.has(level) || !role.test(title)) continue;
    if (d.exclude.length && skip.test(normName(company))) continue;
    if (!out.has(company)) out.set(company, []);
    out.get(company).push(title);
  }
  return out;
}

// Board names worth trying for one Iris company name: "Hinge Health" -> hingehealth, hinge-health.
export function slugGuesses(name = '') {
  const base = name.replace(/[‎‏]/g, '').trim().toLowerCase()
    .replace(/\.(com|io|ai|co|in)$/, '').replace(/[-\s]*(careers?(-page)?|jobs)$/, '').trim();
  return [...new Set([base.replace(/[^a-z0-9-]+/g, ''), base.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), normName(base)].filter(Boolean))];
}

const PROBE_ORDER = ['greenhouse', 'ashby', 'lever', 'workable'];
// First board (in PROBE_ORDER, over each slug guess) that answers with at least one job.
// null = no board found; throws only if every probe failed for a reason other than "not found".
export async function detectBoard(name) {
  let realError = null, anyAnswer = false;
  for (const slug of slugGuesses(name)) {
    for (const ats of PROBE_ORDER) {
      try {
        const jobs = await adapters[ats]({ slug });
        anyAnswer = true;
        if (jobs.length) return { ats, slug };
      } catch (e) {
        if (e.status === 404 || e.status === 410 || e.status === 400) anyAnswer = true;
        else realError = e;
      }
    }
  }
  if (!anyAnswer && realError) throw realError;
  return null;
}

// Returns ATS sources for Iris companies not already in companies.json, and a report.
// state/discovery.json remembers what each name resolved to, so a name is probed once
// (names with no board are tried again after recheckDays). If the sheet does not load,
// the companies found before are still read.
export async function discover(cfg, root = ROOT, now = Date.now()) {
  const d = cfg.discover;
  if (!d) return { sources: [], report: null };
  const statePath = path.join(root, 'state', 'discovery.json');
  const cache = await readJson(statePath, {});
  const known = new Set();
  for (const c of cfg.companies) { known.add(normName(c.name)); known.add(normName(String(c.slug).split('/')[0])); }
  for (const c of cfg.notCovered || []) known.add(normName(c.name));
  const covered = (n) => { const k = normName(n); return known.has(k) || [...known].some((x) => x.length > 4 && k.length > 4 && (x.includes(k) || k.includes(x))); };

  const report = { generatedAt: new Date(now).toISOString(), sheet: d.name, ok: false, picked: 0, alreadyCovered: 0, resolved: [], unresolved: [], failedProbes: [] };
  let picked = new Map();
  try {
    const csv = await http(`https://docs.google.com/spreadsheets/d/${d.sheetId}/export?format=csv&gid=${d.gid}`, { json: false });
    if (!/Company,Role/.test(csv)) throw new Error('sheet loaded but has no "Company,Role" header (not public, or layout changed)');
    picked = irisCompanies(parseCsv(csv), d);
    report.ok = true;
  } catch (e) {
    report.error = String(e.message || e).slice(0, 200);
  }
  const today = new Date(now).toISOString().slice(0, 10);
  const todo = [];
  for (const [name, roles] of picked) {
    if (covered(name)) { report.alreadyCovered++; continue; }
    report.picked++;
    const c = cache[name] || (cache[name] = { firstSeen: today });
    c.lastInSheet = today;
    c.roles = roles.slice(0, 3);
    const stale = !c.checked || (!c.ats && now - Date.parse(c.checked) > (d.recheckDays || 14) * DAY);
    if (stale) todo.push(name);
  }
  // Cap new probes per run so one run stays quick; the rest follow on later runs.
  const batch = todo.slice(0, d.maxProbesPerRun || 60);
  await pool(batch, 6, async (name) => {
    try {
      const hit = await detectBoard(name);
      Object.assign(cache[name], hit ? { ats: hit.ats, slug: hit.slug } : { ats: null, slug: null }, { checked: today });
    } catch (e) {
      report.failedProbes.push(`${name}: ${String(e.message || e).slice(0, 80)}`);
    }
  });
  report.waitingForProbe = todo.length - batch.length;

  const sources = [];
  for (const [name, c] of Object.entries(cache)) {
    if (covered(name)) continue;
    // Keep reading a company for 30 days after it leaves the sheet (or longer while the sheet fails).
    const inSheet = report.ok ? now - Date.parse(c.lastInSheet || c.firstSeen) <= 30 * DAY : true;
    if (c.ats && inSheet) {
      sources.push({ name, ats: c.ats, slug: c.slug, tier: d.tier || 'I', via: 'iris', allowEmpty: true, kind: 'ats' });
      report.resolved.push({ name, ats: c.ats, slug: c.slug, board: boardUrl(c.ats, c.slug) });
    } else if (c.checked && !c.ats && inSheet) report.unresolved.push({ name, roles: c.roles || [] });
  }
  return { sources, report, cache, statePath };
}

export const boardUrl = (ats, slug) => ({
  greenhouse: `https://job-boards.greenhouse.io/${slug}`,
  ashby: `https://jobs.ashbyhq.com/${slug}`,
  lever: `https://jobs.lever.co/${slug}`,
  workable: `https://apply.workable.com/${slug}/`,
}[ats] || slug);

// ---------- pipeline ----------
async function pool(items, n, fn) {
  const results = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      results[k] = await fn(items[k], k);
    }
  }));
  return results;
}

export const keyOf = (source, job) => `${source.ats || source.type}:${source.slug || source.name}:${job.id}`;
export const sourceId = (source) => (source.kind === 'board' ? source.name : `${source.ats}:${source.slug}`);

export function evaluate(job, source, profile = P, now = Date.now()) {
  if (!titleFits(job.title, profile)) return null;
  if (titleNamesForeignPlace(job.title, profile)) return null;
  const where = classifyLocation(job.location, job.remote, profile);
  if (!where) return null;
  const sig = stackSignal(`${job.title}\n${job.text || ''}`, profile);
  if (!yearsFit(sig, profile, now)) return null;
  if ((where === 'remote-global' || where === 'remote-unclear') && residencyLimited(job.text || '')) return null;
  if (source.kind === 'ats' && !sig.mine.length && (job.text || '').length > 300) return null;
  if (source.kind === 'board') {
    // Boards carry every remote job on earth: keep only fresh ones with our stack and India-eligible locations.
    if (!sig.mine.length) return null;
    if (where === 'remote-unclear') return null;
    if (job.postedAt && now - job.postedAt > profile.boardMaxAgeDays * DAY) return null;
  }
  let score = { A: 30, W: 20, I: 15, B: 10 }[source.tier] ?? 15;
  score += { 'remote-india': 40, ahmedabad: 35, 'remote-global': 30, 'remote-unclear': 15, 'india-office': 5 }[where];
  score += Math.min(sig.mine.length, 3) * 8;
  if (sig.other.length && !sig.mine.length) score -= 15;
  return {
    key: keyOf(source, job),
    company: job.company || source.name,
    title: job.title,
    location: job.location || '(not stated)',
    where,
    url: job.url,
    postedAt: job.postedAt ? new Date(job.postedAt).toISOString().slice(0, 10) : null,
    source: sourceId(source),
    ...(source.via ? { via: source.via } : {}),
    tier: source.tier || 'board',
    stack: sig.mine,
    otherStack: sig.other,
    years: sig.years,
    snippet: snippet(job.text || ''),
    score,
  };
}

async function readJson(f, fallback) {
  return existsSync(f) ? JSON.parse(await readFile(f, 'utf8')) : fallback;
}

export async function loadProfiles(root = ROOT) {
  const dir = path.join(root, 'profiles');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  const list = [];
  for (const f of files) {
    const p = JSON.parse(await readFile(path.join(dir, f), 'utf8'));
    p.id = p.id || f.replace(/\.json$/, '');
    if (!PROFILE_ONLY || p.id === PROFILE_ONLY) list.push(p);
  }
  if (!list.length) throw new Error('no profiles found in profiles/');
  return list;
}

// One person's pass over the jobs fetched this run.
async function runProfile(profile, fetched, now, write) {
  const today = new Date(now).toISOString().slice(0, 10);
  const runAt = new Date(now).toISOString();
  const statePath = path.join(ROOT, 'state', profile.id, 'seen.json');
  const legacyState = path.join(ROOT, 'state', 'seen.json');
  let seen = await readJson(statePath, null);
  if (!seen && profile.legacyOutput) seen = await readJson(legacyState, null); // first run after the split keeps the old memory
  seen = seen || {};
  const baseline = Object.keys(seen).length === 0;

  const matching = [];
  const matchedBySource = {};
  for (const { source, jobs } of fetched) {
    if (!jobs) continue;
    const kept = jobs.map((j) => evaluate(j, source, profile, now)).filter(Boolean);
    matchedBySource[source.name] = kept.length;
    matching.push(...kept);
  }

  // de-duplicate (same company + title can appear on several boards)
  const byKey = new Map();
  for (const j of matching) if (!byKey.has(j.key)) byKey.set(j.key, j);
  const byTitle = new Map();
  for (const j of [...byKey.values()].sort((a, b) => b.score - a.score)) {
    const k = `${j.company}|${j.title}`.toLowerCase();
    if (!byTitle.has(k)) byTitle.set(k, j);
    else if (!byTitle.get(k).location.includes(j.location)) byTitle.get(k).location += ` | ${j.location}`;
  }
  const current = [...byTitle.values()].sort((a, b) => b.score - a.score);

  const fresh = [];
  for (const j of current) {
    if (!seen[j.key]) {
      seen[j.key] = { firstSeen: today, lastSeen: runAt, company: j.company, title: j.title, url: j.url, source: j.source };
      fresh.push(j);
    }
  }
  // A job is closed only when its board loaded fine and the job is no longer on it at all
  // (not when it merely stopped matching, e.g. a board post older than boardMaxAgeDays).
  // Only complete company feeds (ATS) can say a job is closed. Boards are read in part (newest
  // few hundred, an RSS window), so a job that slips past that window is not closed.
  const okSources = new Map(fetched.filter((f) => f.jobs && f.source.kind === 'ats').map((f) => [sourceId(f.source), f.rawKeys]));
  const boardsOk = new Set(fetched.filter((f) => f.jobs && f.source.kind === 'board').map((f) => sourceId(f.source)));
  const closed = [];
  for (const [key, v] of Object.entries(seen)) {
    const raw = okSources.get(v.source);
    if (!raw && boardsOk.has(v.source) && current.some((j) => j.key === key)) v.lastSeen = runAt;
    if (raw) {
      if (raw.has(key)) {
        v.lastSeen = runAt;
        delete v.closedOn;
      } else if (!v.closedOn) {
        v.closedOn = today;
        closed.push({ key, ...v });
      }
    }
    if (now - Date.parse(v.lastSeen) > 60 * DAY) delete seen[key];
  }

  const health = fetched.map(({ source, jobs, error, ms }) => {
    const h = { name: source.name, source: source.ats || source.type, ok: !!jobs, ms };
    if (jobs) {
      h.total = jobs.length;
      h.matched = matchedBySource[source.name] || 0;
      if (!jobs.length && !source.allowEmpty) h.warning = 'loaded but has 0 jobs: check the slug, or the company may post elsewhere';
    } else h.error = error;
    return h;
  }).sort((a, b) => Number(a.ok) - Number(b.ok) || Number(!a.warning) - Number(!b.warning) || a.name.localeCompare(b.name));
  const failed = health.filter((h) => !h.ok);
  const empty = health.filter((h) => h.warning);
  const meta = {
    profile: profile.id, name: profile.name, generatedAt: runAt, baseline, sources: health.length,
    failedSources: failed.length, emptySources: empty.length, matchingNow: current.length, newCount: fresh.length, closedCount: closed.length,
  };

  const md = [
    `# Job radar for ${profile.name || profile.id}: ${meta.generatedAt}`,
    baseline ? '\n**First run (baseline):** every matching job is listed as new.\n' : '',
    `New: ${fresh.length} · Matching now: ${current.length} · Closed since last run: ${closed.length} · Sources failing: ${failed.length}/${health.length} · Loaded but empty: ${empty.length}`,
    '',
    '| Score | Company | Role | Where | Stack | Years | Posted | Link |',
    '|---|---|---|---|---|---|---|---|',
    ...fresh.map((j) => `| ${j.score} | ${j.company} | ${j.title.replace(/\|/g, '/')} | ${j.where} | ${j.stack.join(', ') || '-'} | ${j.years || '-'} | ${j.postedAt || '-'} | [open](${j.url}) |`),
    '',
    failed.length ? '## Failing sources\n' + failed.map((f) => `- ${f.name} (${f.source}): ${f.error}`).join('\n') : '',
    empty.length ? '\n## Loaded but empty (check the slug)\n' + empty.map((f) => `- ${f.name} (${f.source})`).join('\n') : '',
  ].join('\n');

  if (!write) {
    console.log(md);
    return meta;
  }
  const outDirs = [path.join(ROOT, 'out', profile.id)];
  if (profile.legacyOutput) outDirs.push(path.join(ROOT, 'out')); // old path, kept until every reader uses out/<id>/
  for (const dir of outDirs) {
    await mkdir(dir, { recursive: true });
    const w = (f, d) => writeFile(path.join(dir, f), typeof d === 'string' ? d : JSON.stringify(d, null, 1) + '\n');
    await w('new.json', { ...meta, jobs: fresh });
    await w('matching.json', { ...meta, jobs: current });
    await w('closed.json', { ...meta, jobs: closed });
    await w('health.json', { ...meta, sources: health });
    await w('summary.md', md + '\n');
  }
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(seen, null, 1) + '\n');
  console.log(md);
  return meta;
}

async function main() {
  const profiles = await loadProfiles();
  P = profiles[0];
  const cfg = JSON.parse(await readFile(path.join(ROOT, 'companies.json'), 'utf8'));
  const disc = ONLY ? { sources: [] } : await discover(cfg);
  const sources = [
    ...cfg.companies.map((c) => ({ ...c, kind: 'ats' })),
    ...disc.sources,
    ...cfg.boards.map((b) => ({ ...b, kind: 'board' })),
  ].filter((s) => !ONLY || s.name.toLowerCase().includes(ONLY) || (s.slug || '').toLowerCase() === ONLY);

  // Fetch every board once; each profile then judges the same jobs.
  const fetched = await pool(sources, 6, async (source) => {
    const t0 = Date.now();
    try {
      const jobs = source.kind === 'ats' ? await adapters[source.ats](source) : await boards[source.type](source);
      return { source, jobs, rawKeys: new Set(jobs.map((j) => keyOf(source, j))), ms: Date.now() - t0 };
    } catch (e) {
      return { source, jobs: null, error: String(e.message || e).slice(0, 200), ms: Date.now() - t0 };
    }
  });

  const now = Date.now();
  const metas = [];
  for (const p of profiles) {
    P = p;
    metas.push(await runProfile(p, fetched, now, !DRY));
  }
  if (disc.report) {
    const r = disc.report;
    console.log(`Iris discovery: sheet ${r.ok ? 'ok' : `FAILED (${r.error})`}, ${r.picked} new companies, ${r.resolved.length} with a board, ${r.unresolved.length} without, ${r.waitingForProbe} waiting`);
    if (!DRY) {
      await mkdir(path.join(ROOT, 'out'), { recursive: true });
      await writeFile(path.join(ROOT, 'out', 'discovery.json'), JSON.stringify(r, null, 1) + '\n');
      await mkdir(path.dirname(disc.statePath), { recursive: true });
      await writeFile(disc.statePath, JSON.stringify(disc.cache, null, 1) + '\n');
    }
  }
  const commitMsg = metas.map((m) => `${m.profile}: ${m.newCount} new, ${m.matchingNow} matching`).join('; ')
    + `; ${metas[0].failedSources} failing, ${metas[0].emptySources} empty`
    + (disc.report ? `; iris: ${disc.report.resolved.length} boards${disc.report.ok ? '' : ' (sheet failed)'}` : '');
  if (!DRY) await writeFile(path.join(ROOT, 'out', 'commit-message.txt'), `radar: ${commitMsg}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
export const _internal = { adapters, boards, setProfile: (p) => (P = p) };

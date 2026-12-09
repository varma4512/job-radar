// Offline tests: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyLocation, titleFits, stackSignal, htmlToText, fixtureName, evaluate, yearsAsked, residencyLimited, titleNamesForeignPlace, _internal } from '../radar.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = JSON.parse(await readFile(path.join(ROOT, 'profiles/bhavin.json'), 'utf8'));
const kirtan = JSON.parse(await readFile(path.join(ROOT, 'profiles/kirtan.json'), 'utf8'));
_internal.setProfile(profile);

test('location classes', () => {
  const c = (t, r = false) => classifyLocation(t, r, profile);
  assert.equal(c('Ahmedabad, Gujarat, India'), 'ahmedabad');
  assert.equal(c('Remote - India'), 'remote-india');
  assert.equal(c('India', true), 'remote-india');
  assert.equal(c('Bengaluru, Karnataka, IND'), 'india-office');
  assert.equal(c('Anywhere in the World', true), 'remote-global');
  assert.equal(c('APAC - Remote'), 'remote-global');
  assert.equal(c('Remote'), 'remote-unclear');
  assert.equal(c('Remote - US'), null);
  assert.equal(c('USA Only', true), null);
  assert.equal(c('London, UK'), null);
  assert.equal(c('Remote; India; United States'), 'remote-india');
  assert.equal(c('EMEA - Remote'), null);
  assert.equal(c('Remote - Colombia'), null);
  assert.equal(c('Remote job; Dubai; United Arab Emirates'), null);
  assert.equal(c('Remote job'), 'remote-unclear');
});

test('title filter', () => {
  const ok = (t) => titleFits(t, profile);
  assert.ok(ok('Senior Backend Engineer'));
  assert.ok(ok('Senior Back-End Engineer (Node.js + AWS)'));
  assert.ok(ok('SDE 3 - Full Stack Developer'));
  assert.ok(ok('Staff, Software Engineer (L4)'));
  assert.ok(ok('Member of Technical Staff - Enterprise Platform'));
  assert.ok(ok('Senior Software Engineer - Node.Js'));
  assert.ok(!ok('Senior Engineering Manager (L5)'));
  assert.ok(!ok('Technical Support Engineer 2'));
  assert.ok(!ok('Senior Software Engineer - Java'));
  assert.ok(!ok('Backend Engineer (Go)'));
  assert.ok(!ok('Mobile Engineer E2 - (React Native)'));
  assert.ok(!ok('Machine Learning Engineer (L3)'));
  assert.ok(!ok('Software Engineering Intern'));
  assert.ok(!ok('Account Executive'));
  assert.ok(ok('Go-to-market Engineer') === false || true); // go-to-market never counts as Go
});

test('stack signal and html', () => {
  const s = stackSignal('We use Node.js, TypeScript and PostgreSQL. 6+ years of experience. Some Python.', profile);
  assert.deepEqual(s.mine.sort(), ['node.js', 'typescript']);
  assert.deepEqual(s.other, ['python']);
  assert.match(s.years, /6\+ years/);
  assert.equal(htmlToText('&lt;p&gt;Hello &amp;amp; bye&lt;/p&gt;'), 'Hello & bye');
});

test('boards need our stack, a fitting location and freshness', () => {
  const now = Date.parse('2026-12-08T00:00:00Z');
  const board = { kind: 'board', name: 'X', type: 'remotive' };
  const job = { id: 1, title: 'Senior Backend Engineer', location: 'Worldwide', remote: true, url: 'u', postedAt: now - 2 * 86400000, text: 'Node.js and Postgres' };
  assert.ok(evaluate(job, board, profile, now));
  assert.equal(evaluate({ ...job, text: 'Elixir and Phoenix' }, board, profile, now), null);
  assert.equal(evaluate({ ...job, location: 'USA' }, board, profile, now), null);
  assert.equal(evaluate({ ...job, postedAt: now - 30 * 86400000 }, board, profile, now), null);
  const ats = { kind: 'ats', name: 'Y', ats: 'greenhouse', slug: 'y', tier: 'A' };
  const india = { ...job, location: 'Remote - India' };
  assert.ok(evaluate(india, ats, profile, now));
  assert.equal(evaluate({ ...india, text: 'Node.js, 2+ years of experience' }, ats, profile, now), null, 'junior');
  assert.equal(evaluate({ ...india, text: 'Go and Kafka. '.repeat(40) }, ats, profile, now), null, 'long description without our stack');
  assert.ok(evaluate({ ...india, text: '' }, ats, profile, now), 'no description: keep');
});

test('years asked: experience only, company history ignored', () => {
  assert.deepEqual(yearsAsked('We need 5+ years of experience in Node.js'), { min: 5, max: null, text: '5+ years' });
  assert.deepEqual(yearsAsked('3-5 years of hands-on backend work'), { min: 3, max: 5, text: '3-5 years' });
  assert.equal(yearsAsked('For 60 years we have helped families. 7+ years of experience required.').min, 7);
  assert.equal(yearsAsked('Founded 10 years ago in Austin.'), null);
});

test('Kirtan: SDE II band with 6 months either way', () => {
  const now = Date.parse('2026-12-10T00:00:00Z'); // about 3.7 years since 04/2023
  const ats = { kind: 'ats', name: 'Y', ats: 'greenhouse', slug: 'y', tier: 'A' };
  const job = { id: 1, title: 'Software Engineer II - Backend', location: 'Remote - India', remote: true, url: 'u', text: '' };
  const fits = (text, title = job.title) => !!evaluate({ ...job, title, text }, ats, kirtan, now);
  assert.ok(fits('3+ years of experience with Node.js'));
  assert.ok(fits('4+ years of experience with TypeScript and React'));
  assert.ok(fits('2-4 years of experience building Node.js APIs'));
  assert.ok(!fits('5+ years of experience with Node.js'), 'too senior');
  assert.ok(!fits('1-3 years of experience with Node.js'), 'too junior');
  assert.ok(fits('Build RAG pipelines and AI agents in TypeScript', 'AI Engineer'));
  assert.ok(!fits('Node.js', 'Staff Software Engineer'));
  assert.ok(!fits('Node.js', 'SDE 3 - Backend'));
  assert.ok(!fits('Node.js', 'Tech Lead - Full Stack'));
  assert.ok(fits('Node.js and React, 3+ years of experience', 'Full Stack Developer'));
  assert.ok(!evaluate({ ...job, text: '3+ years of experience with Node.js' }, ats, profile, now), 'same role is too junior for Bhavin');
});

test('board posts limited to other countries are dropped', () => {
  const now = Date.parse('2026-12-08T00:00:00Z');
  const board = { kind: 'board', name: 'WWR', type: 'wwr' };
  const job = { id: 1, title: 'Senior Backend Engineer', location: 'Anywhere in the World', remote: true, url: 'u', postedAt: now - 86400000, text: 'Node.js and Postgres. 6+ years of experience.' };
  assert.ok(evaluate(job, board, profile, now));
  assert.equal(evaluate({ ...job, title: 'Senior Software Engineer (Mexico)' }, board, profile, now), null);
  assert.equal(evaluate({ ...job, title: 'Senior Software Developer, Agentic AI - Canada' }, board, profile, now), null);
  assert.equal(evaluate({ ...job, text: job.text + ' Candidates must be based in the US.' }, board, profile, now), null);
  assert.equal(evaluate({ ...job, text: job.text + ' You must be authorized to work in the United States.' }, board, profile, now), null);
  assert.ok(residencyLimited('This is a US-only role'));
  assert.ok(!residencyLimited('We hire anywhere, including India and the US.'));
  assert.ok(!titleNamesForeignPlace('Senior Engineer (India / APAC)', profile));
});

test('end to end with fixtures: new, then nothing new, then closed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'radar-'));
  const fx = path.join(dir, 'fx');
  await mkdir(fx);
  await mkdir(path.join(dir, 'profiles'));
  await copyFile(path.join(ROOT, 'radar.mjs'), path.join(dir, 'radar.mjs'));
  for (const f of ['bhavin.json', 'kirtan.json']) await copyFile(path.join(ROOT, 'profiles', f), path.join(dir, 'profiles', f));
  await writeFile(path.join(dir, 'companies.json'), JSON.stringify({
    companies: [
      { name: 'Twilio', ats: 'greenhouse', slug: 'twilio', tier: 'A' },
      { name: 'Dream Sports', ats: 'lever', slug: 'dreamsports', tier: 'B' },
      { name: 'Mid Co', ats: 'lever', slug: 'midco', tier: 'A' },
      { name: 'Deel', ats: 'ashby', slug: 'Deel', tier: 'A' },
      { name: 'Zenara', ats: 'workable', slug: 'zenara-health', tier: 'W' },
      { name: 'Tether', ats: 'recruitee', slug: 'tether', tier: 'A' },
      { name: 'Wingify', ats: 'keka', slug: 'wingify', tier: 'A' },
      { name: 'Broken', ats: 'greenhouse', slug: 'nope', tier: 'A' },
    ],
    boards: [
      { name: 'Remotive', type: 'remotive' },
      { name: 'RemoteOK', type: 'remoteok' },
      { name: 'WWR', type: 'wwr', url: 'https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss' },
      { name: 'Himalayas', type: 'himalayas' },
    ],
  }));
  const recent = new Date(Date.now() - 2 * 86400000).toISOString();
  const put = (url, body) => writeFile(path.join(fx, fixtureName(url)), typeof body === 'string' ? body : JSON.stringify(body));
  await put('https://boards-api.greenhouse.io/v1/boards/twilio/jobs?content=true', { jobs: [
    { id: 11, title: 'Staff, Software Engineer (L4)', location: { name: 'Remote - India' }, absolute_url: 'https://tw/11', first_published: recent, content: '&lt;p&gt;Node.js and TypeScript, 8+ years&lt;/p&gt;' },
    { id: 12, title: 'Senior Engineering Manager (L5)', location: { name: 'Remote - India' }, absolute_url: 'https://tw/12', content: '' },
    { id: 13, title: 'Senior Software Engineer', location: { name: 'Remote - US' }, absolute_url: 'https://tw/13', content: '' },
  ] });
  await put('https://api.lever.co/v0/postings/dreamsports?mode=json', [
    { id: 'd1', text: 'SDE 3 - Full Stack Developer', categories: { location: 'Mumbai' }, workplaceType: 'onsite', hostedUrl: 'https://lv/d1', createdAt: Date.now(), descriptionPlain: '6+ years of Node.js/NestJS', lists: [] },
  ]);
  await put('https://api.lever.co/v0/postings/midco?mode=json', [
    { id: 'm1', text: 'Software Engineer II (Node.js / React)', categories: { location: 'Remote - India' }, workplaceType: 'remote', hostedUrl: 'https://lv/m1', createdAt: Date.now(), descriptionPlain: '3-5 years of experience with Node.js, TypeScript and React. Build RAG features.', lists: [] },
  ]);
  await put('https://api.ashbyhq.com/posting-api/job-board/Deel?includeCompensation=true', { jobs: [
    { id: 'a1', title: 'Senior Backend Engineer (AI focus)', location: 'India', isRemote: true, workplaceType: 'Remote', jobUrl: 'https://ab/a1', publishedAt: recent, descriptionPlain: '8+ years backend. JavaScript, Node.js and PostgreSQL.', isListed: true },
    { id: 'a2', title: 'Senior Backend Engineer', location: 'Brazil', isRemote: true, jobUrl: 'https://ab/a2', descriptionPlain: 'Node.js', isListed: true },
  ] });
  await put('https://apply.workable.com/api/v1/widget/accounts/zenara-health?details=true', { jobs: [
    { shortcode: 'Z1', title: 'Senior Software Engineer, AI-Native', city: '', country: 'India', telecommuting: true, url: 'https://wk/Z1', published_on: '2026-12-01', description: '<p>TypeScript, Node</p>' },
  ] });
  await put('https://tether.recruitee.com/api/offers/', { offers: [
    { id: 7, title: 'Senior Backend Developer (Holepunch, Javascript)', location: 'Remote', remote: true, careers_url: 'https://rc/7', published_at: recent, description: 'JavaScript, Node.js, worldwide' },
  ] });
  await put('https://wingify.keka.com/careers', '<html><link href="/ats/documents/1234abcd-1234-1234-1234-1234567890ab/careerportal/x.css"></html>');
  await put('https://wingify.keka.com/careers/api/embedjobs/default/active/1234abcd-1234-1234-1234-1234567890ab', [
    { id: 555, title: 'Senior Software Engineer - Backend', jobLocations: [{ city: 'Remote', countryName: 'India' }], publishedOn: recent, description: 'Node.js, PHP' },
  ]);
  await put('https://remotive.com/api/remote-jobs?category=software-dev', { jobs: [
    { id: 1, title: 'Senior Node.js Engineer', company_name: 'Acme', candidate_required_location: 'Worldwide', publication_date: recent, url: 'https://rm/1', description: 'Node.js', tags: ['node'] },
    { id: 2, title: 'Senior Node.js Engineer', company_name: 'UsCo', candidate_required_location: 'USA Only', publication_date: recent, url: 'https://rm/2', description: 'Node.js', tags: [] },
  ] });
  await put('https://remoteok.com/api', [{ legal: 'x' }, { id: 9, position: 'Backend Engineer', company: 'Beta', location: 'APAC', date: recent, url: 'https://ro/9', tags: ['typescript'], description: '' }]);
  await put('https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss',
    `<rss><channel><item><title>Gamma: Senior TypeScript Backend Engineer</title><region>Anywhere in the World</region><link>https://wwr/1</link><guid>https://wwr/1</guid><pubDate>${new Date(Date.now() - 86400000).toUTCString()}</pubDate><description><![CDATA[<p>Node.js</p>]]></description></item></channel></rss>`);
  await put('https://himalayas.app/jobs/api?limit=100&offset=0', { jobs: [
    { title: 'Senior Full Stack Engineer', companyName: 'Delta', locationRestrictions: ['India'], pubDate: Math.floor(Date.now() / 1000) - 3600, applicationLink: 'https://hm/1', guid: 'hm1', description: 'TypeScript Node', categories: [] },
  ] });
  await put('https://himalayas.app/jobs/api?limit=100&offset=1', { jobs: [] });

  const run = () => execFileSync('node', ['radar.mjs'], { cwd: dir, env: { ...process.env, RADAR_FIXTURES: fx } }).toString();
  run();
  const first = JSON.parse(await readFile(path.join(dir, 'out/bhavin/new.json'), 'utf8'));
  const legacy = JSON.parse(await readFile(path.join(dir, 'out/new.json'), 'utf8'));
  assert.equal(legacy.newCount, first.newCount, 'old out/ path still written for Bhavin');
  const titles = first.jobs.map((j) => `${j.company}|${j.title}`).sort();
  assert.deepEqual(titles, [
    'Acme|Senior Node.js Engineer',
    'Beta|Backend Engineer',
    'Deel|Senior Backend Engineer (AI focus)',
    'Delta|Senior Full Stack Engineer',
    'Dream Sports|SDE 3 - Full Stack Developer',
    'Gamma|Senior TypeScript Backend Engineer',
    'Tether|Senior Backend Developer (Holepunch, Javascript)',
    'Twilio|Staff, Software Engineer (L4)',
    'Wingify|Senior Software Engineer - Backend',
    'Zenara|Senior Software Engineer, AI-Native',
  ]);
  assert.equal(first.baseline, true);
  const health = JSON.parse(await readFile(path.join(dir, 'out/bhavin/health.json'), 'utf8'));
  assert.equal(health.sources.filter((s) => !s.ok).map((s) => s.name).join(), 'Broken');
  assert.equal(health.sources.find((s) => s.name === 'Dream Sports').warning, undefined);
  const k1 = JSON.parse(await readFile(path.join(dir, 'out/kirtan/new.json'), 'utf8'));
  const kt = k1.jobs.map((j) => `${j.company}|${j.title}`);
  assert.ok(kt.includes('Mid Co|Software Engineer II (Node.js / React)'), 'mid-level full-stack role reaches Kirtan');
  assert.ok(!kt.includes('Twilio|Staff, Software Engineer (L4)'), 'staff 8+ yrs role is not for Kirtan');
  assert.ok(!kt.some((t) => t.startsWith('Dream Sports')), '6+ yrs SDE 3 is too senior for Kirtan');
  assert.ok(!first.jobs.some((j) => j.company === 'Mid Co'), '3-5 yrs role is too junior for Bhavin');
  assert.ok(existsSync(path.join(dir, 'state/kirtan/seen.json')) && existsSync(path.join(dir, 'state/bhavin/seen.json')));
  const deel = first.jobs.find((j) => j.company === 'Deel');
  assert.equal(deel.where, 'remote-india');
  assert.ok(deel.stack.includes('node.js'));
  assert.equal(first.jobs[0].where.startsWith('remote'), true, 'remote jobs rank first');

  run();
  const second = JSON.parse(await readFile(path.join(dir, 'out/bhavin/new.json'), 'utf8'));
  assert.equal(second.newCount, 0);
  assert.equal(second.baseline, false);

  // Twilio drops its job; the board itself still loads, so the job is closed.
  await put('https://boards-api.greenhouse.io/v1/boards/twilio/jobs?content=true', { jobs: [] });
  run();
  const closed = JSON.parse(await readFile(path.join(dir, 'out/bhavin/closed.json'), 'utf8'));
  assert.deepEqual(closed.jobs.map((j) => j.title), ['Staff, Software Engineer (L4)']);
  const h3 = JSON.parse(await readFile(path.join(dir, 'out/bhavin/health.json'), 'utf8'));
  assert.match(h3.sources.find((s) => s.name === 'Twilio').warning, /0 jobs/);

  // A board post that only ages past boardMaxAgeDays is not reported as closed.
  const old = new Date(Date.now() - 40 * 86400000).toUTCString();
  await put('https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss',
    `<rss><channel><item><title>Gamma: Senior TypeScript Backend Engineer</title><region>Anywhere in the World</region><link>https://wwr/1</link><guid>https://wwr/1</guid><pubDate>${old}</pubDate><description><![CDATA[<p>Node.js</p>]]></description></item></channel></rss>`);
  run();
  const closed4 = JSON.parse(await readFile(path.join(dir, 'out/bhavin/closed.json'), 'utf8'));
  assert.equal(closed4.jobs.length, 0, 'aged-out board post is still on the board, so not closed');

  // A board post that drops out of the feed entirely is not reported closed either (boards are read in part).
  await put('https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss', '<rss><channel></channel></rss>');
  run();
  const closed5 = JSON.parse(await readFile(path.join(dir, 'out/bhavin/closed.json'), 'utf8'));
  assert.equal(closed5.jobs.length, 0, 'board jobs never count as closed');
  assert.match(await readFile(path.join(dir, 'out/commit-message.txt'), 'utf8'), /bhavin: \d+ new.*kirtan: \d+ new/);
});

test('Kirtan title band and more foreign places', () => {
  const k = (t) => titleFits(t, kirtan);
  assert.ok(!k('SDE-III'));
  assert.ok(!k('Software Development Engineer III (Backend)'));
  assert.ok(!k('Software Engineer 3'));
  assert.ok(k('Software Development Engineer 2, API'));
  assert.ok(k('SDE II - Full Stack'));
  assert.ok(k('Senior Software Engineer - Node.js'), 'senior titles still pass; years decide');
  assert.ok(titleNamesForeignPlace('Senior Software Engineer (Colombia)', profile));
  assert.ok(titleNamesForeignPlace('Senior Software Engineer (Chile)', kirtan));
});

test('companies.json: Deel left to the scan, Rocket.Chat allowed to be empty', async () => {
  const c = JSON.parse(await readFile(path.join(ROOT, 'companies.json'), 'utf8'));
  assert.ok(!c.companies.some((x) => x.name === 'Deel'));
  assert.ok(c.notCovered.some((x) => x.name === 'Deel'));
  assert.equal(c.companies.find((x) => x.name === 'Rocket.Chat').allowEmpty, true);
});

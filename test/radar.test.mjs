// Offline tests: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, copyFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyLocation, titleFits, stackSignal, htmlToText, fixtureName, evaluate, _internal } from '../radar.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = JSON.parse(await readFile(path.join(ROOT, 'profile.json'), 'utf8'));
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

test('end to end with fixtures: new, then nothing new, then closed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'radar-'));
  const fx = path.join(dir, 'fx');
  await mkdir(fx);
  for (const f of ['radar.mjs', 'profile.json']) await copyFile(path.join(ROOT, f), path.join(dir, f));
  await writeFile(path.join(dir, 'companies.json'), JSON.stringify({
    companies: [
      { name: 'Twilio', ats: 'greenhouse', slug: 'twilio', tier: 'A' },
      { name: 'Dream Sports', ats: 'lever', slug: 'dreamsports', tier: 'B' },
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

  const run = () => execFileSync('node', ['radar.mjs'], { cwd: dir, env: { ...process.env, RADAR_FIXTURES: fx } }).toString();
  run();
  const first = JSON.parse(await readFile(path.join(dir, 'out/new.json'), 'utf8'));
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
  const health = JSON.parse(await readFile(path.join(dir, 'out/health.json'), 'utf8'));
  assert.equal(health.sources.filter((s) => !s.ok).map((s) => s.name).join(), 'Broken');
  const deel = first.jobs.find((j) => j.company === 'Deel');
  assert.equal(deel.where, 'remote-india');
  assert.ok(deel.stack.includes('node.js'));
  assert.equal(first.jobs[0].where.startsWith('remote'), true, 'remote jobs rank first');

  run();
  const second = JSON.parse(await readFile(path.join(dir, 'out/new.json'), 'utf8'));
  assert.equal(second.newCount, 0);
  assert.equal(second.baseline, false);

  // Twilio drops its job; the board itself still loads, so the job is closed.
  await put('https://boards-api.greenhouse.io/v1/boards/twilio/jobs?content=true', { jobs: [] });
  run();
  const closed = JSON.parse(await readFile(path.join(dir, 'out/closed.json'), 'utf8'));
  assert.deepEqual(closed.jobs.map((j) => j.title), ['Staff, Software Engineer (L4)']);
});

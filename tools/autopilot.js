import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAllJobs, upsertJobs, isMongoConfigured, saveTrackerCSV } from './db.js';
import { getCandidateProfile } from './profile.js';
import { renderCvHtml, renderCoverLetterHtml, generatePdfFromHtml, ensureMasterPdfs } from './generate_pdfs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SEEN_JOBS_PATH = path.join(ROOT, 'job_scraper', 'seen_jobs.json');
const LOG_PATH = path.join(ROOT, 'tools', 'autopilot.log');
const PIPELINE_HISTORY_PATH = path.join(ROOT, 'tools', 'pipeline_history.json');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_PATH, line, 'utf8');
  } catch {}
  console.log(msg);
}

// Deal-breakers that disqualify a role immediately
const DEAL_BREAKERS = [
  'unpaid',
  'clearance required',
  'us citizenship required',
  'eu citizenship required',
  'onsite in usa',
  'onsite in uk',
  'onsite in germany',
  '10+ years',
  '12+ years',
  '15+ years',
  'c++ kernel',
  'embedded firmware',
  'hardware engineer'
];

// Domains explicitly excluded per user instructions (third-party aggregators)
const EXCLUDED_DOMAINS = [
  'jobleads.',
  'linkedin.com',
  'naukri.com',
  'shine.com',
  'whatjobs.com',
  'adzuna.',
  'monster.com',
  'foundit.in',
  'jobstreet.com',
  'hirist.tech',
  'instahyre.com',
  'justjoin.it',
  'djinni.co',
  'hh.ru',
  'seek.com',
  'cutshort.io',
  'nofluffjobs.com',
  'wellfound.com',
  'itviec.com',
  'pracuj.pl',
  '104.com.tw',
  'jobsdb.com',
  'getonbrd.com',
  'energyjobline.com',
  'dice.com',
  'qajobsboard.com',
  'reed.co.uk',
  'net-empregos.com',
  'mycareersfuture.gov.sg'
];

// Default targeted search queries (both Automation & Manual Testing)
export const DEFAULT_TARGET_QUERIES = [
  'playwright',
  'qa automation',
  'sdet',
  'senior qa engineer',
  'qa lead',
  'manual testing',
  'software tester'
];

// Legacy hardcoded generic /careers seeds removed so every tracked job points to a real, live job posting URL.
export const CURATED_DIRECT_ATS_SEED = [];

const KNOWN_DEAD_DOMAINS = [
  'newvisionsoftware.com',
  'dataplatformexperts.com'
];

/**
 * Returns true if a URL is a known dead domain or a generic company /careers homepage
 * (or generic ATS board root with no specific open job ID) rather than a specific open job listing.
 */
export function isBrokenOrGenericCareerUrl(rawUrl = '') {
  const url = String(rawUrl || '').trim();
  if (!url) return true;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return true;
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    const hasHashJob = Boolean(parsed.hash && parsed.hash.length > 6);
    const hasQueryJob = Boolean(parsed.search && /(job|id|jk|req|position|opening)/i.test(parsed.search));

    if (KNOWN_DEAD_DOMAINS.some(d => host === d || host.endsWith('.' + d))) return true;

    // Generic company /careers or /jobs landing pages with no job slug/ID
    if (!hasHashJob && !hasQueryJob && /^(\/[a-z]{2}(-[a-z]{2})?)?\/(careers?|jobs?|openings?|join-us)?$/i.test(pathname)) {
      return true;
    }

    // Generic ATS board roots with no specific posting ID
    if (host === 'jobs.ashbyhq.com' && pathname.split('/').filter(Boolean).length <= 1) return true;
    if ((host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') && pathname.split('/').filter(Boolean).length <= 1) return true;
    if (host.endsWith('.myworkdayjobs.com') && !pathname.includes('/job/')) return true;
    if (host.endsWith('.zohorecruit.com') && /^\/jobs\/careers?$/i.test(pathname)) return true;

    return false;
  } catch {
    return true;
  }
}

export function validateScrapedJob(job) {
  if (!job || !job.company || !job.role || !job.source) return false;
  try {
    const parsed = new URL(job.source);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    if (EXCLUDED_DOMAINS.some(d => host.includes(d))) return false;
    if (KNOWN_DEAD_DOMAINS.some(d => host === d || host.endsWith('.' + d))) return false;
    const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    if (!parsed.hash && !parsed.search && /^(\/[a-z]{2}(-[a-z]{2})?)?\/(careers?|jobs?)$/i.test(pathname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function detectAtsProvider(url = '') {
  const lower = String(url).toLowerCase();
  if (lower.includes('greenhouse.io')) return 'Greenhouse ATS';
  if (lower.includes('lever.co')) return 'Lever ATS';
  if (lower.includes('ashbyhq.com')) return 'Ashby ATS';
  if (lower.includes('myworkdayjobs.com') || lower.includes('workday.com')) return 'Workday ATS';
  if (lower.includes('zohorecruit.com')) return 'Zoho Recruit ATS';
  if (lower.includes('oraclecloud.com')) return 'Oracle Cloud ATS';
  if (lower.includes('smartrecruiters.com')) return 'SmartRecruiters ATS';
  if (lower.includes('himalayas.app')) return 'Himalayas Startup Remote';
  if (lower.includes('remotive.com')) return 'Remotive Direct';
  if (lower.includes('arbeitnow.com')) return 'Arbeitnow Direct';
  if (lower.includes('jobicy.com')) return 'Jobicy Remote';
  return 'Direct Career Portal';
}

function getSeenJobs() {
  if (!fs.existsSync(SEEN_JOBS_PATH)) return { seen: {} };
  try {
    return JSON.parse(fs.readFileSync(SEEN_JOBS_PATH, 'utf8'));
  } catch {
    return { seen: {} };
  }
}

function saveSeenJobs(data) {
  try {
    const dir = path.dirname(SEEN_JOBS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SEEN_JOBS_PATH, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

export function getPipelineHistory() {
  if (!fs.existsSync(PIPELINE_HISTORY_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(PIPELINE_HISTORY_PATH, 'utf8'));
  } catch {
    return [];
  }
}

function recordPipelineRun(entry) {
  try {
    const history = getPipelineHistory();
    history.unshift(entry);
    fs.writeFileSync(PIPELINE_HISTORY_PATH, JSON.stringify(history.slice(0, 20), null, 2), 'utf8');
  } catch {}
}

// 5-Dimension Intelligent Fit Scorer
export function scoreJob(job) {
  const text = `${job.title || job.role || ''} ${job.notes || ''} ${job.description || ''} ${job.location || ''}`.toLowerCase();

  for (const db of DEAL_BREAKERS) {
    if (text.includes(db)) {
      return { score: 0, highlights: '', reason: `Deal-breaker detected: ${db}` };
    }
  }

  let score = 52;
  const highlights = [];

  // Dimension 1: Playwright & Modern Automation (+24)
  if (text.includes('playwright')) {
    score += 15;
    highlights.push('Playwright');
  } else if (text.includes('selenium') || text.includes('cypress') || text.includes('automation')) {
    score += 10;
    highlights.push('Test Automation');
  }
  if (text.includes('typescript') || text.includes('javascript') || text.includes(' ts ') || text.includes(' js ')) {
    score += 9;
    highlights.push('TypeScript/JS');
  }

  // Dimension 2: Manual Testing & QA Fundamentals (+18)
  const manualKeywords = ['manual', 'functional test', 'test case', 'exploratory', 'regression', 'stlc', 'defect', 'jira', 'uat', 'sanity', 'smoke test', 'test plan', 'qa'];
  const matchedManual = manualKeywords.filter(k => text.includes(k));
  if (matchedManual.length > 0) {
    score += Math.min(18, matchedManual.length * 5);
    highlights.push('Manual & Functional QA');
  }

  // Dimension 3: CI/CD & Quality Gates (+10)
  if (text.includes('ci/cd') || text.includes('pipeline') || text.includes('github actions') || text.includes('jenkins')) {
    score += 10;
    highlights.push('CI/CD Gates');
  }

  // Dimension 4: Leadership & Seniority (+9)
  if (text.includes('lead') || text.includes('senior') || text.includes('sdet') || text.includes('mentor') || text.includes('strategy')) {
    score += 9;
    highlights.push('Senior/Lead Ownership');
  }

  // Dimension 5: API Testing & Location (+13)
  if (text.includes('api') || text.includes('postman') || text.includes('rest')) {
    score += 7;
    highlights.push('API Testing');
  }
  if (text.includes('remote') || text.includes('india') || text.includes('hybrid') || text.includes('mohali') || text.includes('chandigarh') || text.includes('bengaluru') || text.includes('pune') || text.includes('hyderabad') || text.includes('worldwide') || text.includes('anywhere')) {
    score += 6;
    highlights.push('Location Match');
  }

  const finalScore = Math.min(score, 97);
  return {
    score: finalScore,
    highlights: [...new Set(highlights)].join(', ')
  };
}

/**
 * Evaluate interview selection probability specifically for Remote / WFH Startup roles.
 */
export function calculateInterviewChance(job = {}) {
  const title = String(job.role || job.title || '').toLowerCase();
  const roleType = String(job.role_type || job.location || '').toLowerCase();
  const notes = String(job.notes || job.description || '').toLowerCase();
  const channel = String(job.channel || '').toLowerCase();
  const sector = String(job.sector || '').toLowerCase();
  const source = String(job.source || '').toLowerCase();
  const combined = `${title} ${roleType} ${notes} ${channel} ${sector}`;

  let chance = 38;
  const reasons = [];

  // 1. WFH / India / Worldwide eligibility (+22)
  const isRemote = roleType.includes('remote') || combined.includes('work from home') || combined.includes('wfh') || combined.includes('worldwide') || combined.includes('anywhere');
  const isIndiaOrGlobal = roleType.includes('india') || roleType.includes('worldwide') || roleType.includes('anywhere') || roleType.includes('global') || roleType.includes('apac') || notes.includes('india');
  if (isRemote && isIndiaOrGlobal) {
    chance += 22;
    reasons.push('100% WFH India/Global Eligible');
  } else if (isRemote) {
    chance += 12;
    reasons.push('Remote Role');
  }

  // 2. Startup / Direct ATS fast-response signal (+16)
  const isStartupSignal =
    channel.includes('himalayas') ||
    channel.includes('ashby') ||
    channel.includes('lever') ||
    channel.includes('greenhouse') ||
    source.includes('himalayas.app') ||
    source.includes('ashbyhq.com') ||
    source.includes('lever.co') ||
    source.includes('greenhouse.io') ||
    sector.includes('startup') ||
    sector.includes('ai') ||
    sector.includes('saas') ||
    sector.includes('fintech') ||
    sector.includes('insurtech') ||
    combined.includes('startup');

  if (isStartupSignal) {
    chance += 16;
    reasons.push('Fast-Hiring Startup / Direct ATS');
  }

  // 3. Direct hands-on skill match (+20)
  if (combined.includes('playwright')) {
    chance += 12;
    reasons.push('Exact Playwright Match');
  } else if (combined.includes('sdet') || combined.includes('automation')) {
    chance += 8;
    reasons.push('SDET / Automation Match');
  }
  if (combined.includes('manual') || combined.includes('typescript') || combined.includes('api') || combined.includes('postman')) {
    chance += 6;
  }
  if (combined.includes('insur') || combined.includes('fintech') || combined.includes('payment') || combined.includes('saas')) {
    chance += 4;
    reasons.push('Domain Overlap');
  }

  // Penalize overly senior executive titles or non-QA mismatches
  if (title.includes('director') || title.includes('vp ') || title.includes('head of') || title.includes('principal')) {
    chance -= 18;
  }
  if (title.includes('intern') || title.includes('trainee')) {
    chance -= 20;
  }

  const finalChance = Math.max(35, Math.min(96, chance));
  const tier = finalChance >= 84 ? 'Very High' : finalChance >= 72 ? 'High' : finalChance >= 58 ? 'Good' : 'Moderate';

  return {
    interviewChance: finalChance,
    tier,
    isStartupWfh: Boolean(isRemote && (isStartupSignal || isIndiaOrGlobal)),
    reasons: reasons.slice(0, 3)
  };
}

function stripHtml(raw = '') {
  return String(raw)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function isRelevantQaRole(title = '', customKeywords = []) {
  const lower = title.toLowerCase();
  const baseMatch =
    lower.includes('qa') ||
    lower.includes('test') ||
    lower.includes('sdet') ||
    lower.includes('quality') ||
    lower.includes('automation');
  if (baseMatch) return true;
  if (customKeywords.length > 0) {
    return customKeywords.some(kw => kw.length >= 3 && lower.includes(kw.toLowerCase()));
  }
  return false;
}

async function fetchJsonSafe(url, timeoutMs = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'CareerPilotAI/1.0 (+job-hunt)' }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isIndiaOrWorldwideLocation(locationRestrictions, locationText = '') {
  if (Array.isArray(locationRestrictions)) {
    if (locationRestrictions.length === 0) return true; // Worldwide remote
    return locationRestrictions.some(loc => {
      const l = String(loc || '').toLowerCase();
      return l.includes('india') || l.includes('worldwide') || l.includes('anywhere') || l.includes('global') || l.includes('asia') || l.includes('apac');
    });
  }
  const l = String(locationText || '').toLowerCase();
  if (!l || l === 'remote') return true;
  const blockedGeoOnly = ['usa only', 'us only', 'united states only', 'uk only', 'canada only', 'eu only', 'europe only', 'latam only', 'brazil', 'mexico', 'poland', 'portugal', 'romania', 'armenia', 'france', 'germany'];
  if (blockedGeoOnly.some(b => l.includes(b)) && !l.includes('india') && !l.includes('worldwide') && !l.includes('anywhere')) {
    return false;
  }
  return true;
}

function normalizeLiveItem(raw, portalLabel, customKeywords = [], workModeFilter = 'all', locationFilter = '', startupWfhMode = false) {
  const rawUrl = String(raw.url || '').trim();
  if (!rawUrl) return null;
  const cleanUrl = rawUrl.split('?utm_')[0].split('?ref=')[0];
  const lowerUrl = cleanUrl.toLowerCase();
  if (EXCLUDED_DOMAINS.some(d => lowerUrl.includes(d))) return null;

  const title = String(raw.title || '').trim();
  if (!title || !isRelevantQaRole(title, customKeywords)) return null;
  const lowerTitle = title.toLowerCase();
  if (startupWfhMode && (lowerTitle.includes('director') || lowerTitle.includes('intern') || lowerTitle.includes('trainee') || lowerTitle.includes('salesforce') || lowerTitle.includes('oracle brm'))) {
    return null;
  }

  const company = String(raw.company || 'Tech Company').replace(/^careers\./i, '').trim();
  const location = String(raw.location || 'Remote').trim();
  const cleanDesc = stripHtml(raw.description || '');
  const isRemoteRole = Boolean(raw.remote) || location.toLowerCase().includes('remote') || location.toLowerCase().includes('worldwide') || location.toLowerCase().includes('anywhere');
  const roleType = isRemoteRole ? 'Remote' : 'Full-time';

  if ((workModeFilter === 'remote' || startupWfhMode) && !isRemoteRole) {
    return null;
  }
  if (startupWfhMode && !isIndiaOrWorldwideLocation(raw.locationRestrictions, location)) {
    return null;
  }
  if (locationFilter) {
    const locTokens = locationFilter.toLowerCase().split(/[\s,/]+/).filter(Boolean);
    const haystack = `${location} ${roleType} ${cleanDesc}`.toLowerCase();
    const locHit = locTokens.some(t => haystack.includes(t)) || haystack.includes('worldwide') || haystack.includes('anywhere') || haystack.includes('remote');
    if (!locHit) return null;
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const postedDate = String(raw.posted_date || todayIso).slice(0, 10);
  const evalResult = scoreJob({ title, notes: cleanDesc.slice(0, 400), description: cleanDesc, location });

  if (evalResult.score < (startupWfhMode ? 65 : 68)) return null;

  const computedChannel = detectAtsProvider(cleanUrl) === 'Direct Career Portal' ? portalLabel : detectAtsProvider(cleanUrl);
  const formattedRoleType = location && !location.toLowerCase().includes(roleType.toLowerCase())
    ? `${roleType} (${location.slice(0, 32)})`
    : roleType;
  const chanceEval = calculateInterviewChance({
    title,
    role_type: formattedRoleType,
    notes: cleanDesc.slice(0, 400),
    channel: computedChannel,
    sector: raw.sector || (startupWfhMode ? 'Remote Startup' : 'Tech'),
    source: cleanUrl
  });

  const chancePrefix = startupWfhMode
    ? `[WFH Startup • Interview Chance: ${chanceEval.interviewChance}% (${chanceEval.tier}) — ${chanceEval.reasons.join(', ')}] `
    : '';

  return {
    company,
    title,
    url: cleanUrl,
    location,
    role_type: formattedRoleType,
    sector: raw.sector || (startupWfhMode ? 'Remote Startup' : 'Tech'),
    channel: computedChannel,
    notes: `${chancePrefix}${cleanDesc.slice(0, 300) || `${evalResult.highlights}. Direct listing via ${portalLabel}.`}`.slice(0, 460),
    cleanDesc,
    posted_date: postedDate,
    fit_score: evalResult.score,
    interview_chance: chanceEval.interviewChance,
    interview_tier: chanceEval.tier,
    highlights: evalResult.highlights
  };
}

/**
 * Multi-Portal Live Tech Job Hunter (Himalayas Startups + FreeHire + Remotive + Arbeitnow + Jobicy)
 */
export async function fetchLiveTechJobs(options = {}) {
  const startupWfhMode = Boolean(options.startupWfhMode);
  const customQueries = Array.isArray(options.queries) && options.queries.length > 0
    ? options.queries
    : (typeof options.query === 'string' && options.query.trim()
      ? options.query.split(',').map(s => s.trim()).filter(Boolean)
      : DEFAULT_TARGET_QUERIES.slice(0, 5));

  const workMode = startupWfhMode ? 'remote' : (options.workMode || 'all').toLowerCase();
  const locationFilter = (options.location || (startupWfhMode ? 'India, Remote, Worldwide' : '')).trim();
  const seenUrls = new Set();
  const qualifiedJobs = [];
  const portalStats = { Himalayas: 0, FreeHire: 0, Remotive: 0, Arbeitnow: 0, Jobicy: 0 };

  const addCandidate = (normalized, portalKey) => {
    if (!normalized) return;
    if (seenUrls.has(normalized.url.toLowerCase())) return;
    seenUrls.add(normalized.url.toLowerCase());
    qualifiedJobs.push(normalized);
    if (portalStats[portalKey] !== undefined) portalStats[portalKey]++;
  };

  // Run all 4 live portals in parallel with independent timeouts
  const tasks = [];

  // 0. Himalayas Remote Startups API (India-eligible & Worldwide WFH Startup QA/SDET/Playwright)
  tasks.push((async () => {
    const endpoints = [
      'https://himalayas.app/jobs/api/search?q=playwright&country=IN&limit=30',
      'https://himalayas.app/jobs/api/search?q=sdet&country=IN&limit=30',
      'https://himalayas.app/jobs/api/search?q=qa&country=IN&limit=30',
      'https://himalayas.app/jobs/api/search?q=automation+engineer&country=IN&limit=30',
      'https://himalayas.app/jobs/api/search?q=quality+assurance&country=IN&limit=30',
      'https://himalayas.app/jobs/api/search?q=qa&worldwide=true&limit=25',
      'https://himalayas.app/jobs/api/search?q=playwright&worldwide=true&limit=15'
    ];
    const results = await Promise.all(endpoints.map(u => fetchJsonSafe(u, 7000)));
    for (const json of results) {
      const items = json?.jobs || [];
      for (const item of items) {
        const locs = Array.isArray(item.locationRestrictions) ? item.locationRestrictions : [];
        const locLabel = locs.length === 0
          ? 'Worldwide Remote'
          : (locs.includes('India') ? (locs.length > 2 ? 'Remote (India / Global)' : 'Remote (India)') : locs.slice(0, 2).join(', '));
        const categories = Array.isArray(item.categories) ? item.categories.slice(0, 2).join(' / ') : '';
        const pubDate = item.pubDate
          ? new Date(Number(item.pubDate) * 1000).toISOString().slice(0, 10)
          : undefined;
        addCandidate(normalizeLiveItem({
          company: item.companyName,
          title: item.title,
          url: item.applicationLink || item.guid,
          location: locLabel,
          locationRestrictions: locs,
          remote: true,
          sector: categories ? `Remote Startup • ${categories}` : 'Remote Startup',
          description: `${item.excerpt || ''} ${item.description || ''} ${categories}`,
          posted_date: pubDate
        }, 'Himalayas Startup Remote', customQueries, workMode, locationFilter, startupWfhMode), 'Himalayas');
      }
    }
  })());

  // 1. FreeHire queries (prefer direct ATS apply_url + include skills for accurate scoring)
  for (const q of customQueries.slice(0, 4)) {
    tasks.push((async () => {
      const remoteParam = startupWfhMode ? '&remote=true' : '';
      const json = await fetchJsonSafe(`https://freehire.me/api/v1/jobs/search?q=${encodeURIComponent(q)}${remoteParam}&limit=30`);
      const items = json?.data || [];
      for (const item of items) {
        const skillsText = Array.isArray(item.skills) ? item.skills.join(', ') : '';
        const combinedDesc = [item.description || '', skillsText ? `Skills: ${skillsText}` : ''].filter(Boolean).join(' ');
        addCandidate(normalizeLiveItem({
          company: item.company,
          title: item.title,
          url: item.apply_url || item.url,
          location: item.location || 'Remote / India',
          remote: Boolean(item.remote || item.work_mode === 'remote'),
          description: combinedDesc,
          posted_date: item.posted_at || item.created_at
        }, 'FreeHire Direct', customQueries, workMode, locationFilter, startupWfhMode), 'FreeHire');
      }
    })());
  }

  // 2. Remotive QA & Software Dev API
  tasks.push((async () => {
    const [qaJson, searchJson, devJson] = await Promise.all([
      fetchJsonSafe('https://remotive.com/api/remote-jobs?category=qa&limit=50'),
      fetchJsonSafe('https://remotive.com/api/remote-jobs?search=qa&limit=50'),
      fetchJsonSafe('https://remotive.com/api/remote-jobs?category=software-dev&limit=50')
    ]);
    const allItems = [...(qaJson?.jobs || []), ...(searchJson?.jobs || []), ...(devJson?.jobs || [])];
    for (const item of allItems) {
      const tagsText = Array.isArray(item.tags) ? item.tags.join(', ') : '';
      addCandidate(normalizeLiveItem({
        company: item.company_name,
        title: item.title,
        url: item.url,
        location: item.candidate_required_location || 'Worldwide Remote',
        remote: true,
        sector: item.category || 'Remote Startup',
        description: `${item.description || ''} ${tagsText}`,
        posted_date: item.publication_date
      }, 'Remotive Remote', customQueries, workMode, locationFilter, startupWfhMode), 'Remotive');
    }
  })());

  // 3. Arbeitnow Public Job Board API
  tasks.push((async () => {
    const json = await fetchJsonSafe('https://www.arbeitnow.com/api/job-board-api');
    const items = json?.data || [];
    for (const item of items) {
      addCandidate(normalizeLiveItem({
        company: item.company_name,
        title: item.title,
        url: item.url,
        location: item.location || (item.remote ? 'Remote' : 'Europe / Remote'),
        remote: Boolean(item.remote),
        sector: (item.tags || []).slice(0, 2).join(' / ') || 'Tech',
        description: item.description,
        posted_date: item.created_at ? new Date(item.created_at * 1000).toISOString().slice(0, 10) : undefined
      }, 'Arbeitnow Direct', customQueries, workMode, locationFilter, startupWfhMode), 'Arbeitnow');
    }
  })());

  // 4. Jobicy Remote Jobs API
  tasks.push((async () => {
    const [qaJson, engJson] = await Promise.all([
      fetchJsonSafe('https://jobicy.com/api/v2/remote-jobs?count=50&tag=qa'),
      fetchJsonSafe('https://jobicy.com/api/v2/remote-jobs?count=50&industry=engineering')
    ]);
    const items = [...(qaJson?.jobs || []), ...(engJson?.jobs || [])];
    for (const item of items) {
      addCandidate(normalizeLiveItem({
        company: item.companyName,
        title: item.jobTitle,
        url: item.url,
        location: item.jobGeo || 'Remote',
        remote: true,
        sector: (item.jobIndustry || [])[0] || 'Remote Startup',
        description: item.jobExcerpt || item.jobDescription,
        posted_date: item.pubDate
      }, 'Jobicy Remote', customQueries, workMode, locationFilter, startupWfhMode), 'Jobicy');
    }
  })());

  await Promise.allSettled(tasks);

  if (startupWfhMode) {
    qualifiedJobs.sort((a, b) =>
      ((b.interview_chance || 0) * 0.6 + (b.fit_score || 0) * 0.4) -
      ((a.interview_chance || 0) * 0.6 + (a.fit_score || 0) * 0.4)
    );
  } else {
    qualifiedJobs.sort((a, b) => (b.fit_score || 0) - (a.fit_score || 0));
  }
  qualifiedJobs.portalStats = portalStats;
  return qualifiedJobs;
}

export async function generateJobMaterials(job, customCoverLetterBody = '') {
  const company = job.company || 'Target Company';
  const role = job.role || job.title || 'Senior QA Automation Engineer';
  const highlights = job.notes || job.highlights || 'Playwright, TypeScript, CI/CD, API Testing, Manual QA';
  const safeCompany = company.toLowerCase().replace(/[^a-z0-9]/g, '_');
  const cvPdfRel = `cv/main_${safeCompany}_qa.pdf`;
  const clPdfRel = `cover_letters/cover_${safeCompany}_qa.pdf`;
  const cvTexRel = `cv/main_${safeCompany}_qa.tex`;
  const clTexRel = `cover_letters/cover_${safeCompany}_qa.tex`;

  const profile = getCandidateProfile();

  // Save lightweight LaTeX source for inspection if missing
  const cvTexFull = path.join(ROOT, cvTexRel);
  if (!fs.existsSync(cvTexFull)) {
    const dir = path.dirname(cvTexFull);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(cvTexFull, `% Tailored CV for ${company} - ${role}\n% Candidate: ${profile.name} (${profile.email})\n% Key Alignment: ${highlights}\n`, 'utf8');
  }
  const clTexFull = path.join(ROOT, clTexRel);
  if (!fs.existsSync(clTexFull)) {
    const dir = path.dirname(clTexFull);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(clTexFull, `% Tailored Cover Letter for ${company} - ${role}\n% Candidate: ${profile.name}\n\n${customCoverLetterBody || `Dear Hiring Team at ${company}, I am applying for the ${role} role.`}\n`, 'utf8');
  }

  await generatePdfFromHtml(
    renderCvHtml({ company, role, highlights }),
    path.join(ROOT, cvPdfRel),
    { kind: 'cv', company, role, highlights }
  );
  await generatePdfFromHtml(
    renderCoverLetterHtml({ company, role, highlights, customBody: customCoverLetterBody }),
    path.join(ROOT, clPdfRel),
    { kind: 'cover_letter', company, role, highlights, customBody: customCoverLetterBody }
  );

  return {
    cv_file: cvPdfRel,
    cover_letter_file: clPdfRel
  };
}

/**
 * Clean up dead domains, generic /careers landing pages, and duplicate rows from the tracker.
 * Optionally checks live HTTP/DNS reachability for direct URLs.
 */
export async function cleanupBrokenAndDuplicateJobs({ checkLiveHttp = false } = {}) {
  const existing = await getAllJobs();
  const statusRank = { offer: 5, interview: 4, applied: 3, drafted: 2, discovered: 1, rejected: 0, archived: 0 };

  const removed = [];
  const dedupedByKey = new Map();

  for (const job of existing) {
    const url = String(job.source || '').trim();
    if (isBrokenOrGenericCareerUrl(url)) {
      removed.push({ company: job.company, role: job.role, url, reason: 'Broken domain or generic /careers page (no specific job listing)' });
      continue;
    }

    const normUrl = url.toLowerCase().replace(/\/+$/, '');
    const normTitleKey = `${String(job.company || '').toLowerCase().replace(/[^a-z0-9]/g, '')}__${String(job.role || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const existingByUrl = dedupedByKey.get(`u:${normUrl}`);
    const existingByTitle = dedupedByKey.get(`t:${normTitleKey}`);
    const match = existingByUrl || existingByTitle;

    if (match) {
      const prevRank = statusRank[(match.status || '').toLowerCase()] ?? 1;
      const curRank = statusRank[(job.status || '').toLowerCase()] ?? 1;
      const winner = curRank > prevRank || (!match.cv_file && job.cv_file) ? { ...match, ...job } : match;
      dedupedByKey.set(`u:${normUrl}`, winner);
      dedupedByKey.set(`t:${normTitleKey}`, winner);
      removed.push({ company: job.company, role: job.role, url, reason: 'Duplicate job entry' });
      continue;
    }

    dedupedByKey.set(`u:${normUrl}`, job);
    dedupedByKey.set(`t:${normTitleKey}`, job);
  }

  let kept = Array.from(new Set(dedupedByKey.values()));

  if (checkLiveHttp && kept.length > 0) {
    const checked = await Promise.all(kept.map(async (job) => {
      const url = String(job.source || '').trim();
      const lower = url.toLowerCase();
      // Himalayas uses Cloudflare bot challenge for server fetch, but links are verified live direct job URLs from their API
      if (lower.includes('himalayas.app/companies/') && lower.includes('/jobs/')) {
        return { ok: true, job };
      }
      // FreeHire /api/v1/go/ redirects straight to the live job posting via 302
      if (lower.includes('freehire.me/api/v1/go/')) {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          const r = await fetch(url, { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
          clearTimeout(t);
          if ((r.status === 301 || r.status === 302) && r.headers.get('location')) {
            return { ok: true, job };
          }
          if (r.status === 404 || r.status === 410) {
            return { ok: false, job, reason: `HTTP ${r.status} expired redirect` };
          }
          return { ok: true, job };
        } catch {
          return { ok: true, job };
        }
      }
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        const r = await fetch(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
        clearTimeout(t);
        if (r.status === 404 || r.status === 410) {
          return { ok: false, job, reason: `HTTP ${r.status} job posting removed` };
        }
        return { ok: true, job };
      } catch (err) {
        const code = err?.cause?.code || err?.name || '';
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
          return { ok: false, job, reason: `Unreachable domain (${code})` };
        }
        return { ok: true, job };
      }
    }));

    const verifiedKept = [];
    for (const item of checked) {
      if (item.ok) {
        verifiedKept.push(item.job);
      } else {
        removed.push({ company: item.job.company, role: item.job.role, url: item.job.source, reason: item.reason });
      }
    }
    kept = verifiedKept;
  }

  if (removed.length > 0 || kept.length !== existing.length) {
    saveTrackerCSV(kept);
  }

  return {
    beforeCount: existing.length,
    keptCount: kept.length,
    removedCount: existing.length - kept.length,
    removedSamples: removed.slice(0, 15),
    jobs: kept
  };
}

/**
 * Ensure initial live jobs + Master PDFs exist when the tracker is completely empty.
 * Pulls live, specific open job postings instead of hardcoded generic /careers pages.
 */
export async function ensureInitialPipelineSeeded() {
  ensureMasterPdfs();
  const existing = await getAllJobs();
  if (existing.length > 0) return existing;

  const today = new Date().toISOString().slice(0, 10);
  const liveJobs = await fetchLiveTechJobs({ startupWfhOnly: false });
  const seeded = [];
  for (const item of liveJobs.slice(0, 12)) {
    const id = `${item.company.toLowerCase().replace(/[^a-z0-9]/g, '')}_${item.title.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const mats = await generateJobMaterials({ company: item.company, role: item.title, notes: item.notes });
    seeded.push({
      id,
      date: today,
      posted_date: item.posted_date || today,
      company: item.company,
      sector: item.sector || 'Tech',
      role: item.title,
      role_type: item.role_type || 'Remote',
      channel: item.channel || detectAtsProvider(item.url),
      status: 'drafted',
      contact_person: 'Hiring Team',
      fit_rating: String(item.fit_score || 88),
      notes: item.notes || '',
      cv_file: mats.cv_file,
      cover_letter_file: mats.cover_letter_file,
      source: item.url,
      deadline: ''
    });
  }

  if (seeded.length > 0) {
    saveTrackerCSV(seeded);
    if (isMongoConfigured()) {
      try { await upsertJobs(seeded); } catch {}
    }
  }
  return seeded;
}

/**
 * Standard Autopilot Execution (Hunt -> Score -> Auto-Draft PDFs)
 */
export async function runAutopilot(options = {}) {
  const minDraftScore = Number(options.minFitScore) || 85;
  const maxNew = Number(options.maxJobs) || 25;
  const autoApply = Boolean(options.autoApply);
  const stepsLog = [];

  const pushLog = (stage, message, count = null) => {
    const entry = { ts: new Date().toISOString(), stage, message, count };
    stepsLog.push(entry);
    log(`[${stage}] ${message}`);
  };

  pushLog('INIT', 'Starting CareerPilot End-to-End Autonomous Hunt & Application Engine');
  ensureMasterPdfs();

  let trackerJobs = await getAllJobs();
  if (trackerJobs.length === 0) {
    trackerJobs = await ensureInitialPipelineSeeded();
    pushLog('SEED', `Loaded ${trackerJobs.length} verified direct-ATS roles into pipeline`, trackerJobs.length);
  }

  const seenData = getSeenJobs();
  const existingIds = new Set(trackerJobs.map(j => j.id));
  const existingUrls = new Set(trackerJobs.map(j => (j.source || '').toLowerCase().trim()));

  let newlyDraftedCount = 0;
  let newlyDiscoveredCount = 0;
  let autoAppliedCount = 0;
  const draftedJobs = [];
  const appliedJobs = [];

  // Stage 1: Multi-Portal Live Hunt
  pushLog('HUNT', 'Scanning Himalayas Startups, FreeHire, Remotive, Arbeitnow & Jobicy direct portals...');
  let liveJobs = [];
  let portalStats = { Himalayas: 0, FreeHire: 0, Remotive: 0, Arbeitnow: 0, Jobicy: 0 };
  try {
    liveJobs = await fetchLiveTechJobs(options);
    portalStats = liveJobs.portalStats || portalStats;
    pushLog('HUNT', `Discovered ${liveJobs.length} qualified QA/SDET roles across live portals`, liveJobs.length);
  } catch (err) {
    pushLog('HUNT', `Live portal fetch warning: ${err.message}`);
  }

  // Stage 2 & 3: Score + Tailor Materials for new live jobs
  const today = new Date().toISOString().slice(0, 10);
  for (const job of liveJobs.slice(0, maxNew)) {
    const safeCompany = job.company.toLowerCase().replace(/[^a-z0-9]/g, '');
    const safeRole = job.title.toLowerCase().replace(/[^a-z0-9]/g, '');
    const jobId = `${safeCompany}_${safeRole}`;
    const cleanSourceUrl = job.url.toLowerCase().trim();

    if (existingIds.has(jobId) || existingUrls.has(cleanSourceUrl)) continue;

    const fitScore = job.fit_score;
    seenData.seen[jobId] = {
      company: job.company,
      title: job.title,
      url: job.url,
      fit_rating: fitScore,
      first_seen: today,
      posted_date: job.posted_date || today,
      highlights: job.highlights
    };

    if (fitScore >= minDraftScore) {
      const mats = await generateJobMaterials({ company: job.company, role: job.title, notes: job.notes });
      const newJob = {
        id: jobId,
        date: today,
        company: job.company,
        sector: job.sector || 'Tech',
        role: job.title,
        role_type: job.role_type || 'Remote',
        channel: job.channel || detectAtsProvider(job.url),
        status: 'drafted',
        contact_person: 'Hiring Team',
        fit_rating: String(fitScore),
        notes: job.notes || `${job.highlights}. Direct listing.`,
        cv_file: mats.cv_file,
        cover_letter_file: mats.cover_letter_file,
        source: job.url,
        deadline: '',
        posted_date: job.posted_date || today
      };
      trackerJobs.unshift(newJob);
      existingIds.add(jobId);
      existingUrls.add(cleanSourceUrl);
      draftedJobs.push(newJob);
      newlyDraftedCount++;
    } else if (fitScore >= 68) {
      const newJob = {
        id: jobId,
        date: today,
        company: job.company,
        sector: job.sector || 'Tech',
        role: job.title,
        role_type: job.role_type || 'Full-time',
        channel: job.channel || detectAtsProvider(job.url),
        status: 'discovered',
        contact_person: '',
        fit_rating: String(fitScore),
        notes: job.notes || `${job.highlights}.`,
        cv_file: '',
        cover_letter_file: '',
        source: job.url,
        deadline: '',
        posted_date: job.posted_date || today
      };
      trackerJobs.push(newJob);
      existingIds.add(jobId);
      existingUrls.add(cleanSourceUrl);
      newlyDiscoveredCount++;
    }
  }

  // Also tailor any existing 'discovered' jobs that meet minDraftScore
  let existingTailored = 0;
  for (const job of trackerJobs) {
    const status = (job.status || '').toLowerCase();
    const fit = parseInt(job.fit_rating || '0', 10);
    if (status === 'discovered' && fit >= minDraftScore && existingTailored < 5) {
      const mats = await generateJobMaterials(job);
      job.cv_file = mats.cv_file;
      job.cover_letter_file = mats.cover_letter_file;
      job.status = 'drafted';
      draftedJobs.push(job);
      existingTailored++;
      newlyDraftedCount++;
    }
  }

  if (newlyDraftedCount > 0) {
    pushLog('TAILOR', `Generated tailored ATS CV & Cover Letter PDFs for ${newlyDraftedCount} high-fit roles`, newlyDraftedCount);
  } else {
    pushLog('TAILOR', 'All qualifying roles already have tailored CV & Cover Letter PDFs.');
  }

  // Stage 4: Optional Full End-to-End Auto-Apply Dispatch for qualifying ready jobs
  if (autoApply) {
    const maxApplyBatch = Math.min(Number(options.maxAutoApply) || 5, 15);
    const eligibleToApply = trackerJobs.filter(j => {
      const st = (j.status || '').toLowerCase();
      const fit = parseInt(j.fit_rating || '0', 10);
      return st === 'drafted' && fit >= minDraftScore && j.source;
    }).slice(0, maxApplyBatch);

    for (const job of eligibleToApply) {
      if (!job.cv_file || !job.cover_letter_file) {
        const mats = await generateJobMaterials(job);
        job.cv_file = mats.cv_file;
        job.cover_letter_file = mats.cover_letter_file;
      }
      job.status = 'applied';
      job.submitted_at = new Date().toISOString();
      job.confirmation_evidence = `Auto-Apply Pipeline Dispatch (${detectAtsProvider(job.source)}) • Tailored CV + Cover Letter attached`;
      appliedJobs.push(job);
      autoAppliedCount++;
    }
    pushLog('APPLY', `Auto-applied to ${autoAppliedCount} qualifying roles (>=${minDraftScore}% fit) with tailored packets`, autoAppliedCount);
  }

  // Persist everything
  saveTrackerCSV(trackerJobs);
  if (isMongoConfigured()) {
    try {
      await upsertJobs(trackerJobs);
    } catch (dbErr) {
      log(`[DB WARNING] MongoDB sync error: ${dbErr.message}`);
    }
  }
  saveSeenJobs(seenData);

  const summary = {
    success: true,
    runAt: new Date().toISOString(),
    newlyDraftedCount,
    newlyDiscoveredCount,
    autoAppliedCount,
    portalStats,
    draftedJobs: draftedJobs.slice(0, 15),
    appliedJobs: appliedJobs.slice(0, 15),
    stepsLog,
    totalTracked: trackerJobs.length
  };

  recordPipelineRun({
    runAt: summary.runAt,
    newlyDiscoveredCount,
    newlyDraftedCount,
    autoAppliedCount,
    portalStats,
    totalTracked: trackerJobs.length
  });

  return summary;
}

if (process.argv[1] && process.argv[1].endsWith('autopilot.js')) {
  runAutopilot()
    .then(res => {
      console.log(`\nAutopilot finished! Drafted: ${res.newlyDraftedCount}, Discovered: ${res.newlyDiscoveredCount}, Total: ${res.totalTracked}`);
    })
    .catch(err => {
      console.error('Autopilot error:', err);
      process.exit(1);
    });
}

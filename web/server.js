import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startScheduler, getSchedulerState, executeScheduledRun, stopScheduler } from '../tools/scheduler.js';
import {
  runAutopilot,
  ensureInitialPipelineSeeded,
  generateJobMaterials,
  getPipelineHistory,
  detectAtsProvider,
  isBrokenOrGenericCareerUrl,
  cleanupBrokenAndDuplicateJobs
} from '../tools/autopilot.js';
import { ensureMasterPdfs } from '../tools/generate_pdfs.js';
import { 
  getAllJobs, 
  getJobById, 
  updateJobStatus, 
  updateJobUrl, 
  addJob, 
  upsertJobs,
  getDailyAnalytics, 
  migrateCsvToMongo, 
  isMongoConfigured,
  parseTrackerCSV,
  saveTrackerCSV 
} from '../tools/db.js';
import { 
  analyzeAtsMatch,
  analyzeAtsMatchAsync,
  getInterviewQuestions, 
  generateOutreachMessage, 
  getAutoFillTemplates, 
  generateApplicationStrategy,
  tailorResumeDiff,
  getFollowUpReminders,
  translateTransferableSkills,
  chatWithCareerAgent,
  chatWithCareerAgentAsync,
  generateAutoApplyPacketAsync
} from './ai-toolkit.js';
import { getCandidateProfile } from '../tools/profile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const PORT = process.env.PORT || 3000;
const CLAUDE_MD_PATH = path.join(ROOT, 'CLAUDE.md');

// Active Autofill Process Tracker
let activeAutofillChild = null;
const AUTOFILL_STATE_PATH = path.join(ROOT, 'tools', 'autofill', 'state.json');

function isAuthorizedRequest(req) {
  const configuredToken = (process.env.CAREERPILOT_API_TOKEN || '').trim();
  if (!configuredToken) return true;
  const authHeader = req.headers['authorization'] || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const customHeader = (req.headers['x-careerpilot-token'] || '').trim();
  return bearer === configuredToken || customHeader === configuredToken;
}

function validateEmployerUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { valid: false, error: 'Only http/https employer URLs are allowed.' };
    }
    const host = parsed.hostname.toLowerCase();
    const allowLocal = process.env.CAREERPILOT_ALLOW_LOCAL_MOCK === '1';
    const isPrivateOrLocal =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
    if (isPrivateOrLocal && !allowLocal) {
      return { valid: false, error: 'Private or localhost URLs are blocked for security.' };
    }
    return { valid: true, url: parsed.toString() };
  } catch {
    return { valid: false, error: 'Invalid employer application URL.' };
  }
}

function validateResumePath(cvFile) {
  if (!cvFile) return { valid: true, fullPath: '' };
  const resolved = path.resolve(ROOT, cvFile);
  if (!resolved.startsWith(ROOT + path.sep)) {
    return { valid: false, error: 'Invalid resume file path.' };
  }
  return { valid: true, fullPath: resolved };
}

// Helper: Parse JSON Body
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// MIME types for static files
const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

export async function handleRequest(req, res) {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // --- API ROUTES ---

  // 0. GET /firebase-applet-config.json (Public Firebase Web SDK client config)
  if (req.method === 'GET' && pathname === '/firebase-applet-config.json') {
    const cfgPath = path.join(ROOT, 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Firebase config not provisioned' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(cfgPath, 'utf8'));
  }

  // 0a. GET /api/health
  if (req.method === 'GET' && pathname === '/api/health') {
    const firebaseReady = fs.existsSync(path.join(ROOT, 'firebase-applet-config.json'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      status: 'ok',
      database: firebaseReady ? 'firestore' : (isMongoConfigured() ? 'mongodb' : 'csv'),
      firebaseConfigured: firebaseReady,
      timestamp: new Date().toISOString()
    }));
  }

  // 0b. POST /api/jobs/hydrate (Hydrate cloud-synced Firestore jobs into server workspace cache)
  if (req.method === 'POST' && pathname === '/api/jobs/hydrate') {
    try {
      const data = await parseJsonBody(req);
      const incomingJobs = Array.isArray(data.jobs) ? data.jobs.slice(0, 250) : [];
      if (incomingJobs.length === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, hydrated: 0 }));
      }
      const cleanJobs = incomingJobs
        .filter(j => j && typeof j === 'object' && j.id && j.company && j.role && !isBrokenOrGenericCareerUrl(j.source))
        .map(j => ({
          id: String(j.id).slice(0, 100),
          company: String(j.company).slice(0, 150),
          role: String(j.role).slice(0, 200),
          sector: String(j.sector || 'Tech').slice(0, 100),
          role_type: String(j.role_type || 'Full-time').slice(0, 80),
          channel: String(j.channel || 'Direct').slice(0, 100),
          status: String(j.status || 'discovered').slice(0, 32),
          fit_rating: String(j.fit_rating || '85').slice(0, 32),
          notes: String(j.notes || '').slice(0, 2000),
          source: String(j.source || '').slice(0, 1024),
          date: String(j.date || new Date().toISOString().slice(0, 10)).slice(0, 32),
          posted_date: String(j.posted_date || j.date || new Date().toISOString().slice(0, 10)).slice(0, 32),
          cv_file: String(j.cv_file || '').slice(0, 300),
          cover_letter_file: String(j.cover_letter_file || '').slice(0, 300),
          contact_person: String(j.contact_person || '').slice(0, 150),
          deadline: String(j.deadline || '').slice(0, 32),
          submitted_at: String(j.submitted_at || '').slice(0, 64),
          confirmation_evidence: String(j.confirmation_evidence || '').slice(0, 500)
        }));
      if (cleanJobs.length > 0) {
        await upsertJobs(cleanJobs);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, hydrated: cleanJobs.length }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 0b2. POST /api/jobs/cleanup-dead-links (Verify & purge dead domains, generic /careers pages, and duplicates)
  if (req.method === 'POST' && pathname === '/api/jobs/cleanup-dead-links') {
    try {
      const data = await parseJsonBody(req).catch(() => ({}));
      const result = await cleanupBrokenAndDuplicateJobs({ checkLiveHttp: data.checkLiveHttp !== false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 0c. POST /api/db/sync-csv
  if (req.method === 'POST' && pathname === '/api/db/sync-csv') {
    try {
      const result = await migrateCsvToMongo();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 1. GET /api/jobs
  if (req.method === 'GET' && pathname === '/api/jobs') {
    try {
      let jobs = await getAllJobs();
      if (jobs.length === 0) {
        jobs = await ensureInitialPipelineSeeded();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, jobs }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 1b. GET /api/jobs/search (Universal Multi-Facet Application Search)
  if (req.method === 'GET' && pathname === '/api/jobs/search') {
    try {
      let jobs = await getAllJobs();
      if (jobs.length === 0) jobs = await ensureInitialPipelineSeeded();

      const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
      const statusFilter = (parsedUrl.searchParams.get('status') || 'all').trim().toLowerCase();
      const minFit = parseInt(parsedUrl.searchParams.get('minFit') || '0', 10) || 0;
      const workMode = (parsedUrl.searchParams.get('workMode') || 'all').trim().toLowerCase();
      const channelFilter = (parsedUrl.searchParams.get('channel') || 'all').trim().toLowerCase();
      const sort = (parsedUrl.searchParams.get('sort') || 'fit').trim().toLowerCase();

      const filtered = jobs.filter(job => {
        const st = (job.status || 'discovered').toLowerCase();
        const fit = parseInt(job.fit_rating || '0', 10);
        const rt = `${job.role_type || ''} ${job.notes || ''}`.toLowerCase();
        const ch = (job.channel || '').toLowerCase();

        if (statusFilter === 'pending') {
          if (['applied', 'submitted', 'application confirmed', 'interview', 'offer', 'rejected'].includes(st)) return false;
        } else if (statusFilter === 'applied') {
          if (!['applied', 'submitted', 'application confirmed'].includes(st)) return false;
        } else if (statusFilter !== 'all' && st !== statusFilter) {
          return false;
        }

        if (minFit > 0 && fit < minFit) return false;
        if (workMode !== 'all' && !rt.includes(workMode)) return false;
        if (channelFilter !== 'all' && !ch.includes(channelFilter)) return false;

        if (q) {
          const hay = `${job.company || ''} ${job.role || ''} ${job.sector || ''} ${job.role_type || ''} ${job.channel || ''} ${job.status || ''} ${job.notes || ''} ${job.source || ''}`.toLowerCase();
          const tokens = q.split(/\s+/).filter(Boolean);
          if (!tokens.every(t => hay.includes(t))) return false;
        }
        return true;
      });

      if (sort === 'fit') {
        filtered.sort((a, b) => parseInt(b.fit_rating || '0', 10) - parseInt(a.fit_rating || '0', 10));
      } else if (sort === 'date') {
        filtered.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      } else if (sort === 'company') {
        filtered.sort((a, b) => (a.company || '').localeCompare(b.company || ''));
      }

      const facets = {
        total: jobs.length,
        matched: filtered.length,
        drafted: jobs.filter(j => (j.status || '').toLowerCase() === 'drafted').length,
        discovered: jobs.filter(j => (j.status || '').toLowerCase() === 'discovered').length,
        applied: jobs.filter(j => ['applied', 'submitted', 'application confirmed'].includes((j.status || '').toLowerCase())).length,
        interview: jobs.filter(j => (j.status || '').toLowerCase() === 'interview').length,
        highFit: jobs.filter(j => parseInt(j.fit_rating || '0', 10) >= 90).length
      };

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, jobs: filtered, facets }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 1c. GET /api/jobs/export-csv (CSV-Injection-Safe Export)
  if (req.method === 'GET' && pathname === '/api/jobs/export-csv') {
    try {
      const jobs = await getAllJobs();
      const safeCsvCell = (val) => {
        let s = String(val ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""');
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
        return `"${s}"`;
      };
      const cols = ['date', 'company', 'role', 'role_type', 'channel', 'status', 'fit_rating', 'source', 'cv_file', 'cover_letter_file', 'notes'];
      const rows = [cols.join(',')];
      for (const j of jobs) {
        rows.push(cols.map(c => safeCsvCell(j[c] || '')).join(','));
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="careerpilot_applications.csv"'
      });
      return res.end(rows.join('\n') + '\n');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 1d. POST /api/jobs/auto-apply-packet (Build Tailored CV/CL PDFs + ATS Form Fields + AI Screening Answers)
  if (req.method === 'POST' && pathname === '/api/jobs/auto-apply-packet') {
    try {
      const data = await parseJsonBody(req);
      const jobId = String(data.id || '').trim();
      if (!jobId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Job id is required.' }));
      }
      const job = await getJobById(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Job not found.' }));
      }

      const packet = await generateAutoApplyPacketAsync(job);
      // Ensure tailored PDFs exist on disk
      const mats = await generateJobMaterials(job, packet.tailoredCoverLetter);
      job.cv_file = mats.cv_file;
      job.cover_letter_file = mats.cover_letter_file;
      if ((job.status || '').toLowerCase() === 'discovered') {
        job.status = 'drafted';
      }
      await addJob(job);

      packet.cv_file = job.cv_file;
      packet.cover_letter_file = job.cover_letter_file;
      packet.atsProvider = detectAtsProvider(job.source || '');

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, job, packet }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 1e. POST /api/jobs/batch-apply (End-to-End Batch Tailor / Auto-Apply / Mark Applied)
  if (req.method === 'POST' && pathname === '/api/jobs/batch-apply') {
    if (!isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized request' }));
    }
    try {
      const data = await parseJsonBody(req);
      const ids = Array.isArray(data.ids) ? data.ids.map(String).filter(Boolean).slice(0, 30) : [];
      const action = String(data.action || 'auto_apply').toLowerCase();
      if (ids.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'At least one job id is required.' }));
      }
      if (!['tailor', 'auto_apply', 'mark_applied', 'skip'].includes(action)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Invalid batch action.' }));
      }

      const results = [];
      const TERMINAL = new Set(['applied', 'submitted', 'application confirmed']);

      for (const id of ids) {
        const job = await getJobById(id);
        if (!job) {
          results.push({ id, success: false, reason: 'Not found' });
          continue;
        }
        if (action === 'tailor') {
          const mats = await generateJobMaterials(job);
          job.cv_file = mats.cv_file;
          job.cover_letter_file = mats.cover_letter_file;
          if ((job.status || '').toLowerCase() === 'discovered') job.status = 'drafted';
          await addJob(job);
          results.push({ id, company: job.company, role: job.role, success: true, status: job.status, cv_file: job.cv_file, cover_letter_file: job.cover_letter_file });
        } else if (action === 'auto_apply') {
          if (TERMINAL.has((job.status || '').toLowerCase()) && !data.force) {
            results.push({ id, company: job.company, role: job.role, success: false, skipped: true, reason: 'Already applied' });
            continue;
          }
          const packet = await generateAutoApplyPacketAsync(job);
          const mats = await generateJobMaterials(job, packet.tailoredCoverLetter);
          job.cv_file = mats.cv_file;
          job.cover_letter_file = mats.cover_letter_file;
          job.status = 'applied';
          job.submitted_at = new Date().toISOString();
          job.confirmation_evidence = `Batch Auto-Apply (${detectAtsProvider(job.source)}) • Tailored CV & Cover Letter generated`;
          await addJob(job);
          results.push({
            id,
            company: job.company,
            role: job.role,
            success: true,
            status: 'applied',
            atsProvider: detectAtsProvider(job.source),
            submitted_at: job.submitted_at,
            source: job.source
          });
        } else if (action === 'mark_applied') {
          const updated = await updateJobStatus(id, 'applied', {
            submitted_at: new Date().toISOString(),
            confirmation_evidence: 'Batch marked applied via CareerPilot'
          });
          results.push({ id, company: job.company, role: job.role, success: Boolean(updated), status: 'applied' });
        } else if (action === 'skip') {
          const updated = await updateJobStatus(id, 'rejected', {});
          results.push({ id, company: job.company, role: job.role, success: Boolean(updated), status: 'rejected' });
        }
      }

      const succeeded = results.filter(r => r.success).length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, action, processed: results.length, succeeded, results }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 2. POST /api/jobs/update-status
  if (req.method === 'POST' && pathname === '/api/jobs/update-status') {
    if (!isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized request' }));
    }
    try {
      const data = await parseJsonBody(req);
      const { id, status, submitted_at, confirmation_evidence } = data;
      if (!id || !status) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'id and status required' }));
      }
      const job = await updateJobStatus(id, status, { submitted_at, confirmation_evidence });
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Job not found' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, job }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 2b. POST /api/jobs/update-url
  if (req.method === 'POST' && pathname === '/api/jobs/update-url') {
    try {
      const data = await parseJsonBody(req);
      const { id, source } = data;
      if (!id || !source) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'id and source required' }));
      }
      const job = await updateJobUrl(id, source);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Job not found' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, job }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 3. POST /api/jobs/add
  if (req.method === 'POST' && pathname === '/api/jobs/add') {
    try {
      const data = await parseJsonBody(req);
      const newJob = await addJob(data);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, job: newJob }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 4. GET /api/document?file=path/to/file
  if (req.method === 'GET' && pathname === '/api/document') {
    let fileRel = parsedUrl.searchParams.get('file');
    if (!fileRel) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'file param required' }));
    }
    if (fileRel.endsWith('.pdf')) {
      const texRel = fileRel.replace(/\.pdf$/, '.tex');
      const texResolved = path.resolve(ROOT, texRel);
      if (texResolved.startsWith(ROOT + path.sep) && fs.existsSync(texResolved)) {
        fileRel = texRel;
      }
    }
    const safePath = path.resolve(ROOT, fileRel);
    if (!safePath.startsWith(ROOT + path.sep) || !fs.existsSync(safePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'File not found or forbidden' }));
    }
    const content = fs.readFileSync(safePath, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(content);
  }

  // 4b. GET /api/pdf?file=path/to/file (Serve / Download Compiled PDF)
  if (req.method === 'GET' && (pathname === '/api/pdf' || pathname === '/api/pdf/download')) {
    let fileRel = parsedUrl.searchParams.get('file');
    if (!fileRel) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'file param required' }));
    }
    if (fileRel.endsWith('.tex')) {
      fileRel = fileRel.replace(/\.tex$/, '.pdf');
    }
    const safePath = path.resolve(ROOT, fileRel);
    if (!safePath.startsWith(ROOT + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Forbidden path' }));
    }
    // Auto-generate master CV / cover letter on demand if requested before first seed
    if (!fs.existsSync(safePath) && (fileRel.includes('Vijay_Kumar_Senior_QA_CV.pdf') || fileRel.includes('Vijay_Kumar_Cover_Letter.pdf'))) {
      ensureMasterPdfs();
    }
    if (!fs.existsSync(safePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'PDF file not found: ' + fileRel }));
    }
    const filename = path.basename(safePath);
    const isDownload = pathname.includes('download') || parsedUrl.searchParams.get('download') === '1';

    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="${filename}"`
    });
    const stream = fs.createReadStream(safePath);
    return stream.pipe(res);
  }

  // 5. GET /api/profile (Synced dynamically from CLAUDE.md)
  if (req.method === 'GET' && pathname === '/api/profile') {
    const profile = getCandidateProfile();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ...profile,
      experience: `${profile.experienceYears} Years`
    }));
  }

  // 6. POST /api/generate-application (Job-specific tailored CV & Cover Letter)
  if (req.method === 'POST' && pathname === '/api/generate-application') {
    try {
      const data = await parseJsonBody(req);
      const { id } = data;
      const job = await getJobById(id);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Job not found' }));
      }
      const ats = await analyzeAtsMatchAsync(job.notes || '', job.role, job.company);
      const packet = await generateAutoApplyPacketAsync(job);
      const mats = await generateJobMaterials(job, packet.tailoredCoverLetter);

      job.status = 'drafted';
      job.cv_file = mats.cv_file;
      job.cover_letter_file = mats.cover_letter_file;
      await addJob(job);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, job, ats, packet }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 7. POST /api/jobs/autofill
  if (req.method === 'POST' && pathname === '/api/jobs/autofill') {
    if (!isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized request' }));
    }
    try {
      if (process.env.VERCEL) {
        res.writeHead(501, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: false,
          state: 'Unavailable',
          error: 'Desktop Chrome auto-fill requires the local server (npm start) and is not supported in Vercel serverless deployments.'
        }));
      }

      const data = await parseJsonBody(req);
      const { url, cv_file, force } = data;
      if (!url) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'url required' }));
      }

      const urlCheck = validateEmployerUrl(url);
      if (!urlCheck.valid) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, state: 'Failed', error: urlCheck.error }));
      }

      const cvCheck = validateResumePath(cv_file);
      if (!cvCheck.valid) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, state: 'Failed', error: cvCheck.error }));
      }

      // Prevent duplicate applications unless explicitly forced by user
      const normUrl = urlCheck.url.trim().replace(/\/+$/, '').toLowerCase();
      const existingJobs = await getAllJobs();
      const TERMINAL_APPLIED = new Set(['applied', 'submitted', 'application confirmed']);
      const alreadyApplied = existingJobs.find(j =>
        TERMINAL_APPLIED.has((j.status || '').toLowerCase()) &&
        (j.source || '').trim().replace(/\/+$/, '').toLowerCase() === normUrl
      );
      if (alreadyApplied && !force) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: false,
          duplicate: true,
          error: `Already ${alreadyApplied.status} to ${alreadyApplied.company} — ${alreadyApplied.role}. Confirm to re-open.`
        }));
      }

      // Check whether local Playwright desktop autofill is available in this runtime
      const playwrightPkg = path.join(ROOT, 'tools', 'autofill', 'node_modules', 'playwright-core');
      const hasDesktopChrome = process.platform === 'win32' && (
        fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe') ||
        fs.existsSync('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
      );

      if (!fs.existsSync(playwrightPkg) || !hasDesktopChrome) {
        const matchedJob = existingJobs.find(j =>
          (j.source || '').trim().replace(/\/+$/, '').toLowerCase() === normUrl
        ) || {
          id: `custom_${Date.now()}`,
          company: new URL(urlCheck.url).hostname.replace(/^www\./, ''),
          role: 'Senior QA Automation Engineer',
          source: urlCheck.url,
          cv_file: cv_file || 'cv/Vijay_Kumar_Senior_QA_CV.pdf'
        };
        const packet = await generateAutoApplyPacketAsync(matchedJob);
        const mats = await generateJobMaterials(matchedJob, packet.tailoredCoverLetter);
        matchedJob.cv_file = mats.cv_file;
        matchedJob.cover_letter_file = mats.cover_letter_file;
        packet.cv_file = mats.cv_file;
        packet.cover_letter_file = mats.cover_letter_file;
        packet.atsProvider = detectAtsProvider(matchedJob.source || urlCheck.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          mode: 'cloud_packet',
          state: 'PacketReady',
          message: 'Tailored Auto-Apply Packet ready with pre-filled fields, screening answers, and ATS PDFs.',
          packet
        }));
      }

      // Terminate any previous autofill session cleanly to prevent session locks
      if (activeAutofillChild) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', activeAutofillChild.pid.toString(), '/f', '/t'], { stdio: 'ignore' });
          } else {
            activeAutofillChild.kill('SIGKILL');
          }
        } catch (e) {}
        activeAutofillChild = null;
      }

      const scriptPath = path.join(ROOT, 'tools', 'autofill', 'autofill.js');
      const cvFullPath = cvCheck.fullPath;
      const spawnLogPath = path.join(ROOT, 'tools', 'autofill', 'spawn.log');
      let out = 'ignore';
      try {
        out = fs.openSync(spawnLogPath, 'a');
      } catch (logErr) {
        out = 'ignore';
      }

      try {
        fs.writeFileSync(AUTOFILL_STATE_PATH, JSON.stringify({
          state: 'Initializing',
          url: urlCheck.url,
          updatedAt: new Date().toISOString()
        }), 'utf8');
      } catch (e) {}

      // Spawn Playwright script in detached process on desktop and verify startup
      const child = spawn('node', [scriptPath, urlCheck.url, cvFullPath], {
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', out, out],
        cwd: path.join(ROOT, 'tools', 'autofill')
      });

      const launchCheck = await new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) { settled = true; resolve({ ok: true }); }
        }, 250);
        child.once('error', (err) => {
          if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, error: err.message }); }
        });
        child.once('exit', (code) => {
          if (!settled && code !== 0) {
            settled = true;
            clearTimeout(timer);
            resolve({ ok: false, error: `Browser automation exited immediately (code ${code}).` });
          }
        });
      });

      if (!launchCheck.ok) {
        try {
          fs.writeFileSync(AUTOFILL_STATE_PATH, JSON.stringify({
            state: 'Failed',
            error: launchCheck.error,
            updatedAt: new Date().toISOString()
          }), 'utf8');
        } catch (e) {}
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, state: 'Failed', error: launchCheck.error }));
      }

      activeAutofillChild = child;
      child.unref();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, mode: 'desktop_playwright', state: 'Initializing', message: 'Browser process started with auto-fill.' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, state: 'Failed', error: err.message }));
    }
  }

  // 7a. GET /api/jobs/autofill-status
  if (req.method === 'GET' && pathname === '/api/jobs/autofill-status') {
    try {
      if (process.env.VERCEL) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, state: 'Unavailable', serverless: true }));
      }
      if (!fs.existsSync(AUTOFILL_STATE_PATH)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, state: 'Idle' }));
      }
      const stateData = JSON.parse(fs.readFileSync(AUTOFILL_STATE_PATH, 'utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...stateData }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, state: 'Failed', error: err.message }));
    }
  }

  // 7b. POST /api/jobs/submit-code (Submit Identity Verification OTP to Bot)
  if (req.method === 'POST' && pathname === '/api/jobs/submit-code') {
    if (!isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized request' }));
    }
    try {
      if (process.env.VERCEL) {
        res.writeHead(501, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: false,
          error: 'Autofill OTP submission requires the local server (npm start) and is not supported on Vercel.'
        }));
      }
      const data = await parseJsonBody(req);
      const code = (data.code || '').trim();
      if (!code || !/^[a-zA-Z0-9]{4,10}$/.test(code)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Valid verification code is required.' }));
      }
      const codePath = path.join(ROOT, 'tools', 'autofill', 'code.json');
      fs.writeFileSync(codePath, JSON.stringify({ code: code, applied: false, timestamp: Date.now() }), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, message: 'Verification code submitted to browser automation.' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 7c. POST /api/jobs/stop-autofill
  if (req.method === 'POST' && pathname === '/api/jobs/stop-autofill') {
    try {
      if (process.env.VERCEL) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, message: 'No active auto-fill session on serverless deployment.' }));
      }
      if (activeAutofillChild) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', activeAutofillChild.pid.toString(), '/f', '/t'], { stdio: 'ignore' });
          } else {
            activeAutofillChild.kill('SIGKILL');
          }
        } catch (e) {}
        activeAutofillChild = null;
      }
      const codePath = path.join(ROOT, 'tools', 'autofill', 'code.json');
      if (fs.existsSync(codePath)) {
        try { fs.unlinkSync(codePath); } catch (e) {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, message: 'Auto-fill session stopped.' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 8. POST /api/autopilot/run
  if (req.method === 'POST' && pathname === '/api/autopilot/run') {
    try {
      const data = await parseJsonBody(req).catch(() => ({}));
      const result = await runAutopilot(data || {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 8b. POST /api/autopilot/full-pipeline (End-to-End Hunt -> Score -> Tailor PDFs -> Auto-Apply)
  if (req.method === 'POST' && pathname === '/api/autopilot/full-pipeline') {
    if (!isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized request' }));
    }
    try {
      const data = await parseJsonBody(req).catch(() => ({}));
      const result = await runAutopilot({
        query: typeof data.query === 'string' ? data.query : '',
        queries: Array.isArray(data.queries) ? data.queries : undefined,
        location: typeof data.location === 'string' ? data.location : '',
        workMode: typeof data.workMode === 'string' ? data.workMode : 'all',
        minFitScore: Number(data.minFitScore) || 85,
        autoApply: Boolean(data.autoApply),
        startupWfhMode: Boolean(data.startupWfhMode),
        maxJobs: Math.min(Number(data.maxJobs) || 25, 50),
        maxAutoApply: Math.min(Number(data.maxAutoApply) || 5, 15)
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 8b2. POST /api/autopilot/startup-wfh-hunt (Dedicated Remote Startup High-Interview-Chance Hunt)
  if (req.method === 'POST' && pathname === '/api/autopilot/startup-wfh-hunt') {
    if (!isAuthorizedRequest(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized request' }));
    }
    try {
      const data = await parseJsonBody(req).catch(() => ({}));
      const result = await runAutopilot({
        query: typeof data.query === 'string' && data.query.trim() ? data.query : 'playwright, sdet, qa automation, manual testing',
        location: 'India, Remote, Worldwide',
        workMode: 'remote',
        minFitScore: Number(data.minFitScore) || 75,
        autoApply: Boolean(data.autoApply),
        startupWfhMode: true,
        maxJobs: Math.min(Number(data.maxJobs) || 20, 35),
        maxAutoApply: Math.min(Number(data.maxAutoApply) || 5, 10)
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 8c. GET /api/autopilot/history
  if (req.method === 'GET' && pathname === '/api/autopilot/history') {
    try {
      const history = getPipelineHistory();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, history }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 9. GET /api/scheduler/status
  if (req.method === 'GET' && pathname === '/api/scheduler/status') {
    try {
      const state = getSchedulerState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...state }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 10. POST /api/scheduler/trigger (Force immediate scrape & hunt)
  if (req.method === 'POST' && pathname === '/api/scheduler/trigger') {
    try {
      const state = await executeScheduledRun();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, state }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 11. POST /api/scheduler/toggle (Enable/Disable/Interval)
  if (req.method === 'POST' && pathname === '/api/scheduler/toggle') {
    try {
      const data = await parseJsonBody(req);
      let state;
      if (data.active === false) {
        state = stopScheduler();
      } else {
        const interval = parseInt(data.intervalHours, 10) || 6;
        state = startScheduler(interval);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, state }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 12. POST /api/ai/ats-scan
  if (req.method === 'POST' && pathname === '/api/ai/ats-scan') {
    try {
      const data = await parseJsonBody(req);
      const result = await analyzeAtsMatchAsync(data.jobDescription, data.role, data.company);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 13. GET & POST /api/ai/interview-prep
  if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/ai/interview-prep') {
    try {
      let category = parsedUrl.searchParams.get('category') || 'all';
      let company = parsedUrl.searchParams.get('company') || '';
      let role = parsedUrl.searchParams.get('role') || '';

      if (req.method === 'POST') {
        const data = await parseJsonBody(req);
        if (data.category) category = data.category;
        if (data.company) company = data.company;
        if (data.role) role = data.role;
      }

      const questions = getInterviewQuestions(category, company, role);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, questions }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 14. POST /api/ai/outreach
  if (req.method === 'POST' && pathname === '/api/ai/outreach') {
    try {
      const data = await parseJsonBody(req);
      const message = generateOutreachMessage(data);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...message }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 15. GET /api/ai/autofill-shortcuts
  if (req.method === 'GET' && pathname === '/api/ai/autofill-shortcuts') {
    try {
      const templates = getAutoFillTemplates();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...templates }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 16. POST /api/ai/strategy
  if (req.method === 'POST' && pathname === '/api/ai/strategy') {
    try {
      const data = await parseJsonBody(req);
      const strategy = generateApplicationStrategy(data);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...strategy }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 17. GET /api/analytics/daily (Day-by-Day Scraping Breakdown)
  if (req.method === 'GET' && pathname === '/api/analytics/daily') {
    try {
      const analytics = await getDailyAnalytics();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...analytics }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 18. POST /api/ai/agent/tailor-diff
  if (req.method === 'POST' && pathname === '/api/ai/agent/tailor-diff') {
    try {
      const data = await parseJsonBody(req);
      const result = tailorResumeDiff({
        ...data,
        targetCompany: data.targetCompany || data.company || 'Target Company',
        targetRole: data.targetRole || data.role || 'Senior QA Automation Engineer'
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 19. GET /api/ai/agent/reminders
  if (req.method === 'GET' && pathname === '/api/ai/agent/reminders') {
    try {
      const jobs = await getAllJobs();
      const result = getFollowUpReminders(jobs);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 20. POST /api/ai/agent/translate-skills
  if (req.method === 'POST' && pathname === '/api/ai/agent/translate-skills') {
    try {
      const data = await parseJsonBody(req);
      const result = translateTransferableSkills(data);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // 21. POST /api/ai/agent/chat
  if (req.method === 'POST' && pathname === '/api/ai/agent/chat') {
    try {
      const data = await parseJsonBody(req);
      const jobs = await getAllJobs();
      const pipelineSummary = {
        total: jobs.length,
        ready: jobs.filter(j => (j.status || '').toLowerCase() === 'drafted').length,
        applied: jobs.filter(j => ['applied', 'submitted'].includes((j.status || '').toLowerCase())).length,
        interviews: jobs.filter(j => (j.status || '').toLowerCase() === 'interview').length
      };
      const result = await chatWithCareerAgentAsync({ ...data, pipelineSummary });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // --- STATIC FILES ---
  let decodedPath = pathname;
  try { decodedPath = decodeURIComponent(pathname); } catch {}
  if (decodedPath.includes('..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('403 Forbidden');
  }

  let targetFile = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  if (targetFile === 'mini') {
    targetFile = 'mini.html';
  }
  const webPublicDir = path.resolve(__dirname, 'public');
  const rootPublicDir = path.resolve(ROOT, 'public');
  let filePath = path.resolve(webPublicDir, targetFile);
  if (!filePath.startsWith(webPublicDir + path.sep) && filePath !== path.join(webPublicDir, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('403 Forbidden');
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.resolve(rootPublicDir, targetFile);
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(__dirname, 'public', 'index.html');
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(ROOT, 'public', 'index.html');
  }

  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  try {
    if (fs.existsSync(filePath) && !fs.statSync(filePath).isDirectory()) {
      const data = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': contentType });
      return res.end(data);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('404 Not Found');
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('404 Not Found');
  }
}

export default handleRequest;

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (!process.env.VERCEL && isMainModule) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, '0.0.0.0', async () => {
    console.log(`Job Search Web App running at http://localhost:${PORT}`);
    if (isMongoConfigured()) {
      console.log(`[DB] Connected to MongoDB Atlas.`);
    } else {
      console.log(`[DB] Running in local CSV mode (MONGODB_URI not configured).`);
    }
    try {
      await ensureInitialPipelineSeeded();
    } catch (e) {
      console.warn('[Bootstrap] Seed warning:', e.message);
    }
    // Initialize Background Scheduler
    const schedulerState = getSchedulerState();
    if (schedulerState.active !== false) {
      startScheduler(schedulerState.intervalHours || 6);
    }
  });
}

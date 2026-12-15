import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getCandidateProfile } from './profile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
];

function getBrowserExecutable() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function escapePdfText(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapLines(text, maxChars = 88) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!word) continue;
    if ((current + ' ' + word).trim().length > maxChars) {
      if (current) lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Pure-Node ATS-parseable PDF 1.4 generator.
 * Guarantees crisp selectable text layers even in headless/cloud containers without Chromium.
 */
export function buildAtsPdfBuffer({ title, subtitle, contactLine, sections = [] }) {
  const ops = [];
  let y = 795;

  const pushText = (text, size = 9.5, font = 'F1', x = 48, color = '0.12 0.16 0.23') => {
    if (y < 46) return;
    ops.push(`BT /${font} ${size} Tf ${color} rg 1 0 0 1 ${x} ${y.toFixed(1)} Tm (${escapePdfText(text)}) Tj ET`);
    y -= size * 1.42;
  };

  // Header
  pushText(title, 20, 'F2', 48, '0.11 0.31 0.85');
  if (subtitle) {
    pushText(subtitle, 10.5, 'F2', 48, '0.20 0.26 0.33');
  }
  if (contactLine) {
    pushText(contactLine, 8.8, 'F1', 48, '0.35 0.42 0.51');
  }

  // Divider rule
  y -= 2;
  ops.push(`0.11 0.31 0.85 RG 1.2 w 48 ${y.toFixed(1)} m 547 ${y.toFixed(1)} l S`);
  y -= 14;

  for (const section of sections) {
    if (y < 70) break;
    if (section.heading) {
      y -= 4;
      pushText(section.heading.toUpperCase(), 10, 'F2', 48, '0.11 0.31 0.85');
      ops.push(`0.80 0.84 0.88 RG 0.6 w 48 ${(y + 6).toFixed(1)} m 547 ${(y + 6).toFixed(1)} l S`);
      y -= 4;
    }
    for (const para of section.paragraphs || []) {
      const wrapped = wrapLines(para, 90);
      for (const line of wrapped) {
        pushText(line, 9.2, 'F1', 48, '0.18 0.23 0.30');
      }
      y -= 3;
    }
    for (const bullet of section.bullets || []) {
      const wrapped = wrapLines(bullet, 86);
      wrapped.forEach((line, idx) => {
        pushText(idx === 0 ? `- ${line}` : `  ${line}`, 9.0, 'F1', 54, '0.18 0.23 0.30');
      });
      y -= 2;
    }
  }

  const streamBody = ops.join('\n');
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj',
    `6 0 obj << /Length ${Buffer.byteLength(streamBody, 'utf8')} >> stream\n${streamBody}\nendstream endobj`
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj + '\n';
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

export function renderCvHtml({ company, role, highlights }) {
  const profile = getCandidateProfile();
  const targetCompany = company || 'Target Company';
  const targetRole = role || 'Senior QA Automation Engineer';
  const targetHighlights = highlights || 'Playwright, TypeScript, CI/CD Integration, Manual Testing, QA Leadership';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${profile.name} - CV (${targetCompany})</title>
  <style>
    @page { size: A4; margin: 10mm 15mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #1e293b; font-size: 8.8pt; line-height: 1.36; background: #fff; }
    a { color: #1d4ed8; text-decoration: none; }
    .header { text-align: center; margin-bottom: 8px; border-bottom: 1.5px solid #1d4ed8; padding-bottom: 6px; }
    .name { font-size: 22pt; font-weight: 700; color: #1d4ed8; letter-spacing: -0.4px; margin-bottom: 3px; }
    .contact-line { font-size: 8.8pt; color: #475569; }
    .section-title { font-size: 9.8pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: #1d4ed8; margin-top: 8px; margin-bottom: 4px; padding-bottom: 2px; border-bottom: 1px solid #cbd5e1; }
    .profile-statement { font-size: 8.8pt; color: #334155; margin-bottom: 6px; }
    ul { margin-left: 15px; margin-bottom: 4px; }
    li { margin-bottom: 2px; font-size: 8.7pt; color: #334155; }
    .exp-entry { margin-bottom: 6px; page-break-inside: avoid; }
    .exp-header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 1px; }
    .exp-role { font-size: 9.3pt; font-weight: 700; color: #0f172a; }
    .exp-date { font-size: 8.5pt; font-weight: 600; color: #64748b; }
    .exp-sub { display: flex; justify-content: space-between; font-size: 8.8pt; color: #1d4ed8; font-weight: 600; margin-bottom: 2px; }
  </style>
</head>
<body>
  <div class="header">
    <div class="name">${profile.name}</div>
    <div class="contact-line">
      ${profile.location} | ${profile.phone} | ${profile.email} | ${profile.linkedin} | ${profile.github}
    </div>
  </div>
  <div class="profile-statement">
    Senior QA Engineer &amp; QA Lead with <strong>${profile.experienceYears} years</strong> of experience combining manual testing (STLC, exploratory &amp; regression suites) with scalable test automation (<strong>Playwright, TypeScript, JavaScript, CI/CD</strong>). Tailored for <strong>${targetCompany}</strong>'s <strong>${targetRole}</strong> role.
  </div>
  <div class="section-title">Core Competencies</div>
  <ul>
    <li><strong>Manual &amp; Functional QA:</strong> STLC, Test Case Architecture, Exploratory &amp; Smoke/Sanity Testing, Boundary Value Analysis, JIRA Defect Lifecycle, UAT.</li>
    <li><strong>Playwright &amp; Automation:</strong> Modular Playwright frameworks, Page Object Model (POM), TypeScript, JavaScript, Java Selenium, BrowserStack.</li>
    <li><strong>CI/CD &amp; API Quality Gates:</strong> GitHub Actions, Jenkins, Postman, REST API automation, continuous regression testing.</li>
    <li><strong>Target Focus for ${targetCompany}:</strong> ${targetHighlights}.</li>
  </ul>
  <div class="section-title">Professional Experience</div>
  <div class="exp-entry">
    <div class="exp-header"><span class="exp-role">Senior QA Automation Engineer</span><span class="exp-date">Nov 2024 - Present</span></div>
    <div class="exp-sub"><span>XianInfotech LLP</span><span>India</span></div>
    <ul>
      <li>Architected and scaled modular Playwright + TypeScript test automation suites, achieving 90%+ automation coverage on core regression flows.</li>
      <li>Executed manual exploratory, functional, and boundary testing across web &amp; mobile platforms, uncovering 65+ critical edge-case defects prior to release.</li>
      <li>Spearheaded JIRA defect triage and Postman API verification, cutting developer fix turnaround time by 40%.</li>
    </ul>
  </div>
  <div class="exp-entry">
    <div class="exp-header"><span class="exp-role">Senior QA Engineer &amp; Automation Lead</span><span class="exp-date">May 2021 - May 2024</span></div>
    <div class="exp-sub"><span>Devkraft Technologies</span><span>India</span></div>
    <ul>
      <li>Implemented a Playwright + TypeScript automation framework integrated into CI/CD pipelines, slashing regression execution time by 60%.</li>
      <li>Led and mentored a team of 5 QA technicians across mission-critical enterprise releases including HDFC Life Insurance and TVS Motor.</li>
      <li>Authored comprehensive test strategies and coordinated User Acceptance Testing (UAT) with product stakeholders.</li>
    </ul>
  </div>
  <div class="section-title">Education</div>
  <div class="exp-entry">
    <div class="exp-header"><span class="exp-role">B.Tech in Computer Science &amp; Engineering</span><span class="exp-date">CT Group of Institutions, India</span></div>
  </div>
</body>
</html>`;
}

export function renderCoverLetterHtml({ company, role, highlights, customBody }) {
  const profile = getCandidateProfile();
  const targetCompany = company || 'Hiring Team';
  const targetRole = role || 'Senior QA Automation Engineer';
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const bodyHtml = customBody
    ? customBody.split(/\n\n+/).map(p => `<p style="margin-bottom:10px;">${p.replace(/\n/g, '<br>')}</p>`).join('')
    : `
      <p style="margin-bottom:10px;">Dear Hiring Team at ${targetCompany},</p>
      <p style="margin-bottom:10px;">I am writing to express my strong interest in the <strong>${targetRole}</strong> position at <strong>${targetCompany}</strong>. With ${profile.experienceYears} years of quality engineering experience spanning Playwright, TypeScript, CI/CD quality gates, and meticulous manual/functional testing, I am eager to help your engineering team ship reliable software faster.</p>
      <p style="margin-bottom:10px;">At Devkraft Technologies and XianInfotech LLP, I architected a modular Playwright + TypeScript Page Object Model framework that reduced regression execution cycles by 60%, led a team of 5 QA technicians for enterprise clients (HDFC Life, TVS Motor), and cut defect turnaround times by 40% through structured JIRA triage and Postman API verification.</p>
      <p style="margin-bottom:10px;">Key alignment for ${targetCompany}: ${highlights || 'Playwright, TypeScript, API testing, CI/CD pipelines, and collaborative QA leadership.'}</p>
      <p style="margin-bottom:10px;">I am available on a ${profile.noticePeriod} notice period and would welcome the opportunity to discuss how I can support ${targetCompany}'s release velocity.</p>
      <p>Kind regards,<br><strong>${profile.name}</strong><br>${profile.phone} | ${profile.email}</p>
    `;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${profile.name} - Cover Letter (${targetCompany})</title>
  <style>
    @page { size: A4; margin: 16mm 18mm; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #1e293b; font-size: 10pt; line-height: 1.55; }
    .header { border-bottom: 1.5px solid #1d4ed8; padding-bottom: 8px; margin-bottom: 16px; }
    .name { font-size: 18pt; font-weight: 700; color: #1d4ed8; }
    .contact { font-size: 8.8pt; color: #475569; margin-top: 2px; }
    .date { font-size: 9pt; color: #64748b; margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="header">
    <div class="name">${profile.name}</div>
    <div class="contact">${profile.email} | ${profile.phone} | ${profile.linkedin} | ${profile.github}</div>
  </div>
  <div class="date">${today}</div>
  ${bodyHtml}
</body>
</html>`;
}

export function generateAtsCvPdf({ company, role, highlights }, outputPath) {
  const profile = getCandidateProfile();
  const targetCompany = company || 'Target Company';
  const targetRole = role || 'Senior QA Automation Engineer';
  const targetHighlights = highlights || 'Playwright, TypeScript, CI/CD Integration, API Testing, Manual QA';

  const buffer = buildAtsPdfBuffer({
    title: profile.name,
    subtitle: `${targetRole} | ${profile.experienceYears} Years Experience | Notice: ${profile.noticePeriod}`,
    contactLine: `${profile.location} | ${profile.phone} | ${profile.email} | ${profile.linkedin}`,
    sections: [
      {
        heading: 'Executive Summary',
        paragraphs: [
          `Senior QA Engineer & QA Lead with ${profile.experienceYears} years of experience combining manual/functional testing (STLC, exploratory, regression, UAT) with scalable Playwright & TypeScript automation. Proven track record reducing regression time by 60%, leading 5 QA engineers, and enforcing CI/CD quality gates. Tailored for ${targetCompany} (${targetRole}).`
        ]
      },
      {
        heading: 'Core Competencies & Target Alignment',
        bullets: [
          `Target Alignment for ${targetCompany}: ${targetHighlights}`,
          'Automation Stack: Playwright, TypeScript, JavaScript, Java Selenium, Page Object Model (POM), BrowserStack.',
          'Manual & Functional QA: STLC, Test Case Design, Exploratory Testing, Regression, Boundary Value Analysis, JIRA, UAT.',
          'CI/CD & API Testing: GitHub Actions, Jenkins, Postman, REST API Validation, Quality Gates, Prompt Engineering in QA.'
        ]
      },
      {
        heading: 'Professional Experience',
        paragraphs: ['Senior QA Automation Engineer - XianInfotech LLP, India (Nov 2024 - Present)'],
        bullets: [
          'Architected and scaled modular Playwright + TypeScript automation suites, achieving 90%+ automation coverage on core regression flows.',
          'Executed manual exploratory, functional, and boundary testing across web and mobile platforms, uncovering 65+ critical edge-case defects.',
          'Spearheaded JIRA defect triage, reproduction telemetry, and Postman API verification, cutting dev-fix turnaround time by 40%.'
        ]
      },
      {
        paragraphs: ['Senior QA Engineer & QA Lead - Devkraft Technologies, India (May 2021 - May 2024)'],
        bullets: [
          'Implemented Playwright + TypeScript automation framework integrated into CI/CD pipelines, slashing regression execution time by 60%.',
          'Led and mentored a team of 5 QA technicians across mission-critical enterprise releases for HDFC Life Insurance and TVS Motor.',
          'Authored Test Strategies and coordinated User Acceptance Testing (UAT) with product stakeholders for zero-defect releases.'
        ]
      },
      {
        paragraphs: ['QA Trainee - Xornor Software Technologies, India (Jul 2020 - Dec 2020)'],
        bullets: [
          'Executed functional and boundary value test cases across multi-tier applications in fast-paced Agile sprint cycles.'
        ]
      },
      {
        heading: 'Projects & Education',
        bullets: [
          `Playwright Automation Demo (${profile.demoRepo}): Open-source TypeScript POM framework with parallel workers and GitHub Actions CI.`,
          'B.Tech in Computer Science & Engineering - CT Group of Institutions, India.'
        ]
      }
    ]
  });

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  return outputPath;
}

export function generateAtsCoverLetterPdf({ company, role, highlights, customBody }, outputPath) {
  const profile = getCandidateProfile();
  const targetCompany = company || 'Target Company';
  const targetRole = role || 'Senior QA Automation Engineer';
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

  const paragraphs = customBody
    ? customBody.split(/\n\n+/).map(s => s.trim()).filter(Boolean)
    : [
        `Date: ${today}`,
        `Dear Hiring Team at ${targetCompany},`,
        `I am writing to express my strong enthusiasm for the ${targetRole} position at ${targetCompany}. With ${profile.experienceYears} years of hands-on QA leadership spanning Playwright + TypeScript test automation, CI/CD quality gates, API validation, and thorough manual/exploratory testing, I am eager to accelerate ${targetCompany}'s release confidence.`,
        `At Devkraft Technologies and XianInfotech LLP, I built a modular Playwright + TypeScript Page Object Model framework that reduced regression cycles by 60%, expanded core automation coverage to 90%+, and mentored a team of 5 QA engineers delivering zero-defect launches for HDFC Life and TVS Motor.`,
        `Target technical alignment for ${targetCompany}: ${highlights || 'Playwright, TypeScript, CI/CD pipelines, API testing, and Agile QA leadership.'}`,
        `I am available on a ${profile.noticePeriod} notice period and fully equipped for remote or hybrid collaboration. You can review my open-source Playwright demo at ${profile.demoRepo}.`,
        `Kind regards, ${profile.name} (${profile.phone} | ${profile.email})`
      ];

  const buffer = buildAtsPdfBuffer({
    title: profile.name,
    subtitle: `Cover Letter - ${targetRole} at ${targetCompany}`,
    contactLine: `${profile.email} | ${profile.phone} | ${profile.linkedin} | ${profile.github}`,
    sections: [{ heading: `Application for ${targetRole}`, paragraphs }]
  });

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  return outputPath;
}

/**
 * Generate a PDF from HTML using Chromium/Playwright if available,
 * otherwise automatically fall back to pure-Node ATS-parseable PDF generation.
 */
export async function generatePdfFromHtml(htmlContent, outputPath, meta = {}) {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const browserPath = getBrowserExecutable();
  if (browserPath) {
    try {
      const playwrightMod = await import('./autofill/node_modules/playwright-core/index.js').catch(() => null);
      if (playwrightMod?.default?.chromium || playwrightMod?.chromium) {
        const chromium = playwrightMod.default?.chromium || playwrightMod.chromium;
        const sessionDir = path.join(os.tmpdir(), `cp_pdf_${Date.now()}_${Math.floor(Math.random() * 10000)}`);
        const context = await chromium.launchPersistentContext(sessionDir, {
          executablePath: browserPath,
          headless: true,
          args: ['--no-sandbox', '--disable-setuid-sandbox']
        });
        try {
          const page = context.pages()[0] || await context.newPage();
          await page.setContent(htmlContent, { waitUntil: 'networkidle' });
          await page.pdf({
            path: outputPath,
            format: 'A4',
            printBackground: true,
            margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' }
          });
          return outputPath;
        } finally {
          await context.close();
          try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
        }
      }
    } catch {
      // Fall through to pure-Node ATS PDF generator
    }
  }

  if (meta.kind === 'cover_letter') {
    return generateAtsCoverLetterPdf(meta, outputPath);
  }
  return generateAtsCvPdf(meta, outputPath);
}

export function ensureMasterPdfs() {
  const masterCv = path.join(ROOT, 'cv', 'Vijay_Kumar_Senior_QA_CV.pdf');
  const masterCl = path.join(ROOT, 'cover_letters', 'Vijay_Kumar_Cover_Letter.pdf');
  if (!fs.existsSync(masterCv)) {
    generateAtsCvPdf({ company: 'General Application', role: 'Senior QA Automation Engineer / QA Lead' }, masterCv);
  }
  if (!fs.existsSync(masterCl)) {
    generateAtsCoverLetterPdf({ company: 'Hiring Team', role: 'Senior QA Automation Engineer / QA Lead' }, masterCl);
  }
}

export async function generateAllPdfs() {
  ensureMasterPdfs();
  const TRACKER_PATH = path.join(ROOT, 'job_search_tracker.csv');
  if (!fs.existsSync(TRACKER_PATH)) return;

  const lines = fs.readFileSync(TRACKER_PATH, 'utf8').trim().split(/\r?\n/);
  if (lines.length <= 1) return;
  const headers = lines[0].split(',').map(h => h.trim());

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const job = {};
    headers.forEach((h, idx) => { job[h] = (cols[idx] || '').trim(); });
    if (!job.company) continue;
    const safeCompany = job.company.toLowerCase().replace(/[^a-z0-9]/g, '_');
    const cvPdfPath = path.join(ROOT, 'cv', `main_${safeCompany}_qa.pdf`);
    const clPdfPath = path.join(ROOT, 'cover_letters', `cover_${safeCompany}_qa.pdf`);
    await generatePdfFromHtml(renderCvHtml({ company: job.company, role: job.role, highlights: job.notes }), cvPdfPath, { kind: 'cv', company: job.company, role: job.role, highlights: job.notes });
    await generatePdfFromHtml(renderCoverLetterHtml({ company: job.company, role: job.role, highlights: job.notes }), clPdfPath, { kind: 'cover_letter', company: job.company, role: job.role, highlights: job.notes });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  generateAllPdfs().catch(err => {
    console.error('Error generating PDFs:', err);
    process.exit(1);
  });
}

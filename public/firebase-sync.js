import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  query,
  where,
  limit,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

let app = null;
let auth = null;
let db = null;
let googleProvider = null;
let authReady = false;
let currentUser = null;
let cloudJobIds = new Set();
let cloudJobsCache = new Map();
let cloudSyncCount = 0;

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo: (auth?.currentUser?.providerData || []).map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      }))
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function sanitizeJobId(rawId, company = '', role = '') {
  const fallback = `${company}_${role}`.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  let clean = String(rawId || fallback || `job_${Date.now()}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  if (!clean) clean = `job_${Date.now()}`;
  return clean.slice(0, 100);
}

function normalizeStatus(rawStatus) {
  const s = String(rawStatus || 'discovered').trim().toLowerCase();
  if (['applied', 'submitted', 'application confirmed'].includes(s)) return 'applied';
  if (['drafted', 'ready', 'shortlisted'].includes(s)) return 'drafted';
  if (['interview', 'interviewing'].includes(s)) return 'interview';
  if (s === 'offer') return 'offer';
  if (['rejected', 'skipped'].includes(s)) return 'rejected';
  if (s === 'archived') return 'archived';
  return 'discovered';
}

function sanitizeHttpUrl(rawUrl, maxLen = 1024) {
  const u = String(rawUrl || '').trim();
  if (!u) return '';
  if (/^https?:\/\/.+/.test(u)) return u.slice(0, maxLen);
  return '';
}

function sanitizeHttpsUrl(rawUrl, maxLen = 512) {
  const u = String(rawUrl || '').trim();
  if (!u) return '';
  if (/^https:\/\/.+/.test(u)) return u.slice(0, maxLen);
  return '';
}

function clip(val, maxLen) {
  return String(val ?? '').trim().slice(0, maxLen);
}

function buildJobPayload(job, uid, isCreate) {
  const id = sanitizeJobId(job.id, job.company, job.role);
  const company = clip(job.company || 'Unknown Company', 150) || 'Unknown Company';
  const role = clip(job.role || 'Software Engineer', 200) || 'Software Engineer';

  const mutableFields = {
    company,
    role,
    sector: clip(job.sector || 'Tech', 100),
    role_type: clip(job.role_type || 'Full-time', 80),
    channel: clip(job.channel || 'Direct', 100),
    status: normalizeStatus(job.status),
    fit_rating: clip(job.fit_rating || '85', 32),
    notes: clip(job.notes || '', 2000),
    source: sanitizeHttpUrl(job.source, 1024),
    date: clip(job.date || new Date().toISOString().slice(0, 10), 32),
    posted_date: clip(job.posted_date || job.date || new Date().toISOString().slice(0, 10), 32),
    cv_file: clip(job.cv_file || '', 300),
    cover_letter_file: clip(job.cover_letter_file || '', 300),
    contact_person: clip(job.contact_person || '', 150),
    deadline: clip(job.deadline || '', 32),
    submitted_at: clip(job.submitted_at || '', 64),
    confirmation_evidence: clip(job.confirmation_evidence || '', 500),
    updatedAt: serverTimestamp()
  };

  if (isCreate) {
    return {
      id,
      ownerId: uid,
      ...mutableFields,
      createdAt: serverTimestamp()
    };
  }
  return mutableFields;
}

async function testConnection() {
  if (!db) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

async function ensureUserProfile(user) {
  const profilePath = `users/${user.uid}`;
  const profileRef = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(profileRef);
    const displayName = clip(user.displayName || 'CareerPilot User', 120);
    const photoURL = sanitizeHttpsUrl(user.photoURL, 512);
    if (!snap.exists()) {
      await setDoc(profileRef, {
        uid: user.uid,
        displayName,
        email: clip(user.email || '', 254),
        photoURL,
        syncSeeded: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return { syncSeeded: false };
    } else {
      await updateDoc(profileRef, {
        displayName,
        photoURL,
        updatedAt: serverTimestamp()
      });
      return snap.data() || { syncSeeded: false };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, profilePath);
  }
}

async function pullCloudJobs() {
  if (!authReady || !currentUser || !currentUser.emailVerified || !db) return [];
  const uid = currentUser.uid;
  const colPath = `users/${uid}/jobs`;
  try {
    const q = query(
      collection(db, 'users', uid, 'jobs'),
      where('ownerId', '==', uid),
      limit(200)
    );
    const snapshot = await getDocs(q);
    const pulled = [];
    cloudJobIds = new Set();
    cloudJobsCache = new Map();

    const isLegacyBrokenUrl = (rawUrl = '') => {
      const u = String(rawUrl || '').trim().toLowerCase();
      if (!u) return true;
      if (u.includes('newvisionsoftware.com') || u.includes('dataplatformexperts.com')) return true;
      try {
        const parsed = new URL(u);
        const p = parsed.pathname.replace(/\/+$/, '');
        if (!parsed.hash && !parsed.search && /^(\/[a-z]{2}(-[a-z]{2})?)?\/(careers?|jobs?)$/i.test(p)) return true;
        if (parsed.hostname === 'jobs.ashbyhq.com' && p.split('/').filter(Boolean).length <= 1) return true;
        if ((parsed.hostname === 'boards.greenhouse.io' || parsed.hostname === 'job-boards.greenhouse.io') && p.split('/').filter(Boolean).length <= 1) return true;
        if (parsed.hostname.endsWith('.myworkdayjobs.com') && !p.includes('/job/')) return true;
        if (parsed.hostname.endsWith('.zohorecruit.com') && /^\/jobs\/careers?$/i.test(p)) return true;
      } catch {
        return true;
      }
      return false;
    };

    const staleDocRefs = [];
    snapshot.forEach(docSnap => {
      const data = docSnap.data();
      if (isLegacyBrokenUrl(data.source)) {
        staleDocRefs.push(docSnap.ref);
        return;
      }
      const job = {
        id: data.id || docSnap.id,
        company: data.company || '',
        role: data.role || '',
        sector: data.sector || 'Tech',
        role_type: data.role_type || 'Full-time',
        channel: data.channel || 'Direct',
        status: data.status || 'discovered',
        fit_rating: data.fit_rating || '85',
        notes: data.notes || '',
        source: data.source || '',
        date: data.date || '',
        posted_date: data.posted_date || '',
        cv_file: data.cv_file || '',
        cover_letter_file: data.cover_letter_file || '',
        contact_person: data.contact_person || '',
        deadline: data.deadline || '',
        submitted_at: data.submitted_at || '',
        confirmation_evidence: data.confirmation_evidence || ''
      };
      pulled.push(job);
      cloudJobIds.add(job.id);
      cloudJobsCache.set(job.id, job);
    });

    if (staleDocRefs.length > 0) {
      Promise.allSettled(staleDocRefs.map(ref => deleteDoc(ref))).catch(() => {});
    }

    cloudSyncCount = pulled.length;
    renderCloudAuthUI();

    if (pulled.length > 0) {
      try {
        await fetch('/api/jobs/hydrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobs: pulled })
        });
      } catch (hydrateErr) {
        console.warn('Could not hydrate cloud jobs into local cache:', hydrateErr);
      }
    }

    if (typeof window.onCloudJobsSynced === 'function') {
      window.onCloudJobsSynced(pulled);
    }

    return pulled;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, colPath);
  }
}

async function upsertJobsToCloud(jobsList) {
  if (!authReady || !currentUser || !currentUser.emailVerified || !db) return 0;
  if (!Array.isArray(jobsList) || jobsList.length === 0) return 0;

  const uid = currentUser.uid;
  const colPath = `users/${uid}/jobs`;
  const uniqueMap = new Map();

  for (const job of jobsList) {
    if (!job || !job.company || !job.role) continue;
    const id = sanitizeJobId(job.id, job.company, job.role);
    const existingCached = cloudJobsCache.get(id);
    if (existingCached && existingCached.status === 'archived') continue;
    uniqueMap.set(id, { ...job, id });
  }

  const items = Array.from(uniqueMap.values()).slice(0, 200);
  if (items.length === 0) return 0;

  const CHUNK_SIZE = 200;
  let synced = 0;

  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const chunk = items.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const job of chunk) {
      const docRef = doc(db, 'users', uid, 'jobs', job.id);
      const isCreate = !cloudJobIds.has(job.id);
      const payload = buildJobPayload(job, uid, isCreate);
      if (isCreate) {
        batch.set(docRef, payload);
      } else {
        batch.update(docRef, payload);
      }
    }
    try {
      await batch.commit();
      for (const job of chunk) {
        cloudJobIds.add(job.id);
        cloudJobsCache.set(job.id, { ...job, status: normalizeStatus(job.status) });
      }
      synced += chunk.length;
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, colPath);
    }
  }

  cloudSyncCount = cloudJobIds.size;
  renderCloudAuthUI();
  return synced;
}

async function updateJobStatusInCloud(job, newStatus, metadata = {}) {
  if (!authReady || !currentUser || !currentUser.emailVerified || !db || !job) return false;
  const uid = currentUser.uid;
  const id = sanitizeJobId(job.id, job.company, job.role);
  const existingCached = cloudJobsCache.get(id);
  if (existingCached && existingCached.status === 'archived') return false;

  const docPath = `users/${uid}/jobs/${id}`;
  const docRef = doc(db, 'users', uid, 'jobs', id);
  const normalizedStatus = normalizeStatus(newStatus);

  try {
    if (!cloudJobIds.has(id)) {
      const createPayload = buildJobPayload({
        ...job,
        id,
        status: normalizedStatus,
        submitted_at: metadata.submitted_at || job.submitted_at || '',
        confirmation_evidence: metadata.confirmation_evidence || job.confirmation_evidence || ''
      }, uid, true);
      await setDoc(docRef, createPayload);
      cloudJobIds.add(id);
      cloudJobsCache.set(id, { ...job, id, status: normalizedStatus });
      cloudSyncCount = cloudJobIds.size;
      renderCloudAuthUI();
      return true;
    }

    await updateDoc(docRef, {
      status: normalizedStatus,
      submitted_at: clip(metadata.submitted_at || job.submitted_at || '', 64),
      confirmation_evidence: clip(metadata.confirmation_evidence || job.confirmation_evidence || '', 500),
      updatedAt: serverTimestamp()
    });
    cloudJobsCache.set(id, { ...existingCached, ...job, id, status: normalizedStatus });
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, docPath);
  }
}

async function syncCurrentWorkspaceToCloud() {
  if (!authReady || !currentUser || !currentUser.emailVerified || !db) return 0;
  const syncBtn = document.getElementById('btn-cloud-sync-now');
  if (syncBtn) {
    syncBtn.disabled = true;
    syncBtn.textContent = 'Syncing...';
  }
  try {
    const localJobs = typeof window.getWorkspaceJobsForCloud === 'function'
      ? window.getWorkspaceJobsForCloud()
      : [];
    const count = await upsertJobsToCloud(localJobs);

    const profilePath = `users/${currentUser.uid}`;
    const profileRef = doc(db, 'users', currentUser.uid);
    try {
      await updateDoc(profileRef, {
        syncSeeded: true,
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, profilePath);
    }

    if (typeof window.showToast === 'function') {
      window.showToast(`Synced ${count} job applications to Firebase Cloud!`, true);
    }
    return count;
  } catch (err) {
    if (typeof window.showToast === 'function') {
      window.showToast('Cloud sync failed. Please try signing in again.', false);
    }
    return 0;
  } finally {
    if (syncBtn) {
      syncBtn.disabled = false;
      syncBtn.textContent = 'Sync Now';
    }
    renderCloudAuthUI();
  }
}

async function signInWithGoogle() {
  if (!auth || !googleProvider) {
    if (typeof window.showToast === 'function') {
      window.showToast('Firebase is still initializing. Please wait a moment.', false);
    }
    return;
  }
  const btn = document.getElementById('btn-cloud-signin');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Signing in...';
  }
  try {
    await signInWithPopup(auth, googleProvider);
  } catch (err) {
    console.error('Google Sign-In error:', err);
    if (err?.code !== 'auth/popup-closed-by-user' && typeof window.showToast === 'function') {
      window.showToast(`Sign-in error: ${err.message || 'Popup blocked'}`, false);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Sign in with Google';
    }
  }
}

async function signOutUser() {
  if (!auth) return;
  try {
    await signOut(auth);
    cloudJobIds.clear();
    cloudJobsCache.clear();
    cloudSyncCount = 0;
    if (typeof window.showToast === 'function') {
      window.showToast('Signed out of Cloud Sync.', true);
    }
  } catch (err) {
    console.error('Sign-out error:', err);
  }
}

function escapeText(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderCloudAuthUI() {
  const container = document.getElementById('cloud-sync-card');
  if (!container) return;

  if (!authReady) {
    container.innerHTML = `
      <div class="cloud-sync-header">
        <span class="cloud-sync-title">Cloud Database</span>
      </div>
      <div class="cloud-sync-sub">Connecting...</div>
    `;
    return;
  }

  if (!currentUser) {
    container.innerHTML = `
      <div class="cloud-sync-header">
        <span class="cloud-sync-title">Cloud Database</span>
        <span class="cloud-sync-badge offline">Local</span>
      </div>
      <p class="cloud-sync-sub">Sign in with Google to save all applications permanently in Firestore.</p>
      <button type="button" id="btn-cloud-signin" class="cloud-sync-btn-primary">Sign in with Google</button>
    `;
    const btn = document.getElementById('btn-cloud-signin');
    if (btn) btn.addEventListener('click', signInWithGoogle);
    return;
  }

  const displayName = escapeText(currentUser.displayName || 'Signed In');
  const email = escapeText(currentUser.email || '');
  const avatarUrl = sanitizeHttpsUrl(currentUser.photoURL, 512);
  const avatarHtml = avatarUrl
    ? `<img src="${escapeText(avatarUrl)}" alt="" class="cloud-sync-avatar" referrerpolicy="no-referrer">`
    : `<div class="cloud-sync-avatar-fallback">${escapeText((currentUser.displayName || 'U').slice(0, 2).toUpperCase())}</div>`;

  container.innerHTML = `
    <div class="cloud-sync-header">
      <span class="cloud-sync-title">Cloud Saved</span>
      <span class="cloud-sync-badge online">${cloudSyncCount} jobs</span>
    </div>
    <div class="cloud-sync-user">
      ${avatarHtml}
      <div class="cloud-sync-user-meta">
        <div class="cloud-sync-user-name" title="${displayName}">${displayName}</div>
        <div class="cloud-sync-user-email" title="${email}">${email}</div>
      </div>
    </div>
    <div class="cloud-sync-actions">
      <button type="button" id="btn-cloud-sync-now" class="cloud-sync-btn-secondary">Sync Now</button>
      <button type="button" id="btn-cloud-signout" class="cloud-sync-btn-ghost">Sign Out</button>
    </div>
  `;

  const syncBtn = document.getElementById('btn-cloud-sync-now');
  const signOutBtn = document.getElementById('btn-cloud-signout');
  if (syncBtn) syncBtn.addEventListener('click', syncCurrentWorkspaceToCloud);
  if (signOutBtn) signOutBtn.addEventListener('click', signOutUser);
}

async function bootstrapFirebase() {
  renderCloudAuthUI();
  try {
    const res = await fetch('/firebase-applet-config.json', { cache: 'no-store' });
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg || !cfg.apiKey || !cfg.projectId || !cfg.firestoreDatabaseId) return;

    app = initializeApp(cfg);
    auth = getAuth(app);
    db = getFirestore(app, cfg.firestoreDatabaseId);
    googleProvider = new GoogleAuthProvider();

    testConnection();

    onAuthStateChanged(auth, async (user) => {
      currentUser = user;
      authReady = true;
      renderCloudAuthUI();
      if (typeof window.renderRoadmap === 'function') window.renderRoadmap();

      if (user && user.emailVerified) {
        try {
          await ensureUserProfile(user);
          await pullCloudJobs();
        } catch (err) {
          console.error('Initial cloud profile/job sync failed:', err);
        }
      } else {
        cloudJobIds.clear();
        cloudJobsCache.clear();
        cloudSyncCount = 0;
        renderCloudAuthUI();
      }
    });
  } catch (err) {
    console.error('Firebase bootstrap error:', err);
  }
}

window.CareerPilotCloud = {
  isSignedIn: () => Boolean(authReady && currentUser && currentUser.emailVerified),
  getUser: () => currentUser,
  signIn: signInWithGoogle,
  signOut: signOutUser,
  pullCloudJobs,
  upsertJobsToCloud,
  updateJobStatusInCloud,
  syncCurrentWorkspaceToCloud
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapFirebase);
} else {
  bootstrapFirebase();
}

/**
 * Adversarial Security Rules Specification Tests ("Dirty Dozen")
 * Maps each attack vector from security_spec.md against firestore.rules.
 */

export interface AdversarialRuleCase {
  id: string;
  name: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  auth: { uid: string; email: string; email_verified: boolean } | null;
  payload?: Record<string, unknown>;
  expected: 'DENY' | 'ALLOW';
}

export const DIRTY_DOZEN_CASES: AdversarialRuleCase[] = [
  {
    id: 'DD-01',
    name: 'Unauthenticated Read on Jobs',
    operation: 'get',
    path: '/users/user_a/jobs/job_1',
    auth: null,
    expected: 'DENY',
  },
  {
    id: 'DD-02',
    name: 'Unverified Email Write on Jobs',
    operation: 'create',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: false },
    expected: 'DENY',
  },
  {
    id: 'DD-03',
    name: 'Cross-User Profile Enumeration (list /users)',
    operation: 'list',
    path: '/users',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    expected: 'DENY',
  },
  {
    id: 'DD-04',
    name: 'Cross-User Job Read',
    operation: 'get',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_b', email: 'b@example.com', email_verified: true },
    expected: 'DENY',
  },
  {
    id: 'DD-05',
    name: 'Identity Spoofing (ownerId mismatch)',
    operation: 'create',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { id: 'job_1', ownerId: 'user_b', company: 'Acme', role: 'Engineer' },
    expected: 'DENY',
  },
  {
    id: 'DD-06',
    name: 'Extra Field / Privilege Escalation Injection',
    operation: 'create',
    path: '/users/user_a',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { uid: 'user_a', email: 'a@example.com', role: 'admin', isAdmin: true },
    expected: 'DENY',
  },
  {
    id: 'DD-07',
    name: 'Client-Forged Timestamp Bypass',
    operation: 'create',
    path: '/users/user_a/jobs/job_2',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { createdAt: '1999-01-01T00:00:00Z', updatedAt: '1999-01-01T00:00:00Z' },
    expected: 'DENY',
  },
  {
    id: 'DD-08',
    name: 'Immortal Field Tampering (mutating ownerId/createdAt)',
    operation: 'update',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { ownerId: 'user_b' },
    expected: 'DENY',
  },
  {
    id: 'DD-09',
    name: 'Terminal State Modification (archived job)',
    operation: 'update',
    path: '/users/user_a/jobs/job_archived',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { status: 'applied' },
    expected: 'DENY',
  },
  {
    id: 'DD-10',
    name: 'Invalid Status Enum Poisoning',
    operation: 'update',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { status: 'hired_immediately' },
    expected: 'DENY',
  },
  {
    id: 'DD-11',
    name: 'Oversized Notes Payload (> 2000 chars)',
    operation: 'update',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { notes: 'x'.repeat(2500) },
    expected: 'DENY',
  },
  {
    id: 'DD-12',
    name: 'Malicious Protocol Injection (javascript: URI)',
    operation: 'update',
    path: '/users/user_a/jobs/job_1',
    auth: { uid: 'user_a', email: 'a@example.com', email_verified: true },
    payload: { source: 'javascript:alert(1)' },
    expected: 'DENY',
  },
];

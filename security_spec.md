# Security Specification: CareerPilot AI Firestore Database

## 1. Data Invariants

### Entity: `/users/{userId}` (`UserProfile`)
- **Ownership & Isolation**: Strictly private to the authenticated, email-verified user (`request.auth.uid == userId`). No user may list `/users` or read another user's profile.
- **Identity Anchoring**: `uid` must equal `userId` and `request.auth.uid`. `email` must equal `request.auth.token.email`.
- **Immutability**: `uid`, `email`, and `createdAt` cannot be modified after creation.
- **Temporal Integrity**: `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
- **Payload Bounds**: `displayName` <= 120 chars, `email` <= 254 chars, `photoURL` <= 512 chars (must be `""` or start with `https://`), `syncSeeded` is `bool`.

### Entity: `/users/{userId}/jobs/{jobId}` (`JobApplication`)
- **Ownership & Isolation**: Strictly private to `request.auth.uid == userId`. Queries (`list`) must filter by `ownerId == request.auth.uid`.
- **Path & ID Validation**: `userId` and `jobId` must match `^[a-zA-Z0-9_-]{1,100}$` (preventing path traversal and unbounded IDs). `data.id == jobId` and `data.ownerId == userId`.
- **Strict Schema**: Exact allowed keyset on create (21 fields). No unvalidated extra properties permitted.
- **Immutability**: `id`, `ownerId`, and `createdAt` are immortal and cannot change on update.
- **Terminal State Locking**: Once `status == 'archived'`, the job document is locked from further updates or deletion.
- **Action-Based Updates**: Updates must match either `isStatusUpdate()` (`status`, `submitted_at`, `confirmation_evidence`, `updatedAt`) or `isJobContentUpdate()` (editable job fields + `updatedAt`).
- **Temporal Integrity**: `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
- **Value & URL Validation**:
  - `status` in `['discovered', 'drafted', 'applied', 'interview', 'offer', 'rejected', 'archived']`.
  - `source` must be `""` or match `^https?://.+` and length <= 1024.
  - All string lengths strictly bounded (`company` 1..150, `role` 1..200, `notes` 0..2000, etc.).

## 2. Adversarial "Dirty Dozen" Payloads (Must All Be DENIED)

1. **Unauthenticated Read/Write**: Unauthenticated user attempts `get` or `create` on `/users/u1/jobs/j1`.
2. **Unverified Email Access**: Authenticated user with `email_verified: false` attempts to read or write `/users/u1/jobs/j1`.
3. **Cross-User Profile Enumeration (`list`)**: Authenticated user `u1` attempts to list `/users`.
4. **Cross-User Job Read/Write**: Authenticated user `u2` attempts to read, create, update, or delete `/users/u1/jobs/j1`.
5. **Identity Spoofing (`ownerId` / `uid` mismatch)**: User `u1` creates `/users/u1/jobs/j1` with `ownerId: "u2"`, or creates `/users/u1` with `email: "spoofed@example.com"`.
6. **Privilege Escalation / Extra Field Injection**: User `u1` creates `/users/u1` or `/users/u1/jobs/j1` containing extra fields like `role: "admin"` or `isAdmin: true`.
7. **Timestamp Forgery**: User `u1` creates or updates a job with a client-forged `createdAt` or `updatedAt` timestamp instead of `request.time`.
8. **Immortal Field Tampering**: User `u1` updates `/users/u1/jobs/j1` attempting to mutate `ownerId`, `id`, or `createdAt`.
9. **Terminal State Violation**: User `u1` attempts to update or delete `/users/u1/jobs/j1` when `resource.data.status == 'archived'`.
10. **Invalid Status / State Poisoning**: User `u1` writes `status: "hired_immediately"` (not in enum).
11. **Oversized Payload / Resource Exhaustion**: User `u1` writes `notes` exceeding 2,000 characters or `company` exceeding 150 characters.
12. **Malicious Protocol Injection**: User `u1` writes `source: "javascript:alert(1)"` or `photoURL: "javascript:alert(1)"`.

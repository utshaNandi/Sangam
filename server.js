import express from 'express';
import multer from 'multer';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { GoogleGenAI } from '@google/genai';
import fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  getFirebaseAdmin,
  getAdminFirestore,
  getFirebaseAdminMetadata,
  assertValidDemoBackendConfig,
  isVerifiedDemoMode
} from './server/config/firebaseAdmin.js';
import {
  isStagingEnvironment,
  assertValidStagingBackendConfig,
  assertPositiveDeploymentIdentity
} from './server/config/stagingIsolation.js';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from './server/middleware/authMiddleware.js';
import { validateKey } from './server/services/encryptionService.js';
import { normalizeInstitution, isSameInstitution } from './server/utils/academicMatchers.js';
import { isAccountActive, assertStaffPreAuthorized } from './server/utils/accountAuthz.js';
import { validatePdfFile, cleanupTempFiles } from './server/utils/fileValidation.js';
import storageRoutes, { assignmentRoutes, submissionRoutes, studentRoutes } from './server/routes/storageRoutes.js';
import announcementRoutes from './server/routes/announcementRoutes.js';
import studyMaterialRoutes from './server/routes/studyMaterialRoutes.js';
import subjectRoutes from './server/routes/subjectRoutes.js';
import attendanceRoutes from './server/routes/attendanceRoutes.js';
import driveUploadRoutes from './server/routes/driveUploadRoutes.js';
import driveImportRoutes from './server/routes/driveImportRoutes.js';

const isDemoModeRequested = process.env.SANGAM_DEMO_MODE === 'true';
const isIsolatedTestEmulatorMode =
  process.env.NODE_ENV === 'test' && process.env.SANGAM_TEST_EMULATOR_MODE === 'true';
if (isDemoModeRequested) {
  // Fail closed immediately on any invalid demo config before touching any env files or starting Express
  assertValidDemoBackendConfig(process.env);
} else if (!isIsolatedTestEmulatorMode) {
  dotenv.config();
  if (fs.existsSync('.env.local')) {
    dotenv.config({ path: '.env.local' });
  }
}

// Explicit staging mode OR unidentified cloud/production deployment: fail closed immediately
// (Never relies solely on NODE_ENV or VERCEL_ENV.)
if (isStagingEnvironment(process.env)) {
  assertValidStagingBackendConfig(process.env);
} else if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
  assertPositiveDeploymentIdentity(process.env);
}

const app = express();
const isProduction = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

// Reverse-proxy configuration:
// - On Vercel, requests pass through Vercel's single edge proxy which sets x-vercel-forwarded-for / x-forwarded-for.
// - Outside Vercel, do NOT trust x-forwarded-for unless TRUST_PROXY is explicitly configured, preventing IP spoofing.
if (process.env.VERCEL) {
  app.set('trust proxy', 1);
} else if (process.env.TRUST_PROXY !== undefined && process.env.TRUST_PROXY !== '') {
  const parsedTrust = process.env.TRUST_PROXY === 'true'
    ? 1
    : (process.env.TRUST_PROXY === 'false' ? false : Number(process.env.TRUST_PROXY));
  app.set('trust proxy', Number.isNaN(parsedTrust) ? false : parsedTrust);
}

// Validate encryption key on startup (fail fast in production, warn in dev)
let keyValid = false;
if (process.env.TOKEN_ENCRYPTION_KEY) {
  try {
    validateKey(process.env.TOKEN_ENCRYPTION_KEY);
    keyValid = true;
    console.log('[Security] TOKEN_ENCRYPTION_KEY validated (AES-256-GCM ready).');
  } catch (err) {
    console.error('[Security Error] Invalid TOKEN_ENCRYPTION_KEY:', err.message);
    if (isProduction) {
      throw new Error(`FATAL: Invalid TOKEN_ENCRYPTION_KEY in production: ${err.message}`);
    }
  }
} else {
  console.warn('[Security Warning] TOKEN_ENCRYPTION_KEY not set. OAuth token encryption will fail until configured.');
  if (isProduction) {
    throw new Error('FATAL: TOKEN_ENCRYPTION_KEY must be configured in production.');
  }
}

const hasFirebaseAdminCreds = Boolean(
  (!isProduction && process.env.USE_LOCAL_ADC === 'true') ||
  process.env.GOOGLE_APPLICATION_CREDENTIALS ||
  (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) ||
  process.env.K_SERVICE ||
  process.env.GAE_SERVICE
);
if (isProduction && !hasFirebaseAdminCreds) {
  throw new Error(
    'FATAL: Firebase Admin credentials must be configured in production (GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY).'
  );
}

// Security headers compatible with cross-origin SPA, Google OAuth redirects, and Drive PDF downloads
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: false // API returns JSON/PDF binaries; SPA CSP is served at hosting layer
}));

// Minimal, secure CORS configuration preserving local development (non-prod) and configured frontend origins.
// In verified demo mode, allow ONLY the dedicated demo frontend origin (port 5174).
const isDemoRuntime = isDemoModeRequested && isVerifiedDemoMode(process.env);
const defaultAllowedOrigins = isProduction
  ? []
  : (isDemoRuntime
      ? [
          'http://localhost:5174',
          'http://127.0.0.1:5174'
        ]
      : [
          'http://localhost:5173',
          'http://127.0.0.1:5173',
          'http://localhost:3000',
          'http://127.0.0.1:3000'
        ]);

const normalizeOrigin = (raw) => String(raw || '').trim().replace(/\/$/, '');

const configuredOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(normalizeOrigin).filter(Boolean)
  : (process.env.FRONTEND_URL ? [normalizeOrigin(process.env.FRONTEND_URL)] : []);

if (process.env.VERCEL_URL) {
  configuredOrigins.push(`https://${normalizeOrigin(process.env.VERCEL_URL)}`);
}
if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
  configuredOrigins.push(`https://${normalizeOrigin(process.env.VERCEL_PROJECT_PRODUCTION_URL)}`);
}

export const allowedOrigins = [...new Set([...defaultAllowedOrigins, ...configuredOrigins])];

export const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests without Origin header (curl, server-to-server, OAuth callback redirects)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(normalizeOrigin(origin))) {
      return callback(null, true);
    }
    return callback(new Error(`CORS error: Origin '${origin}' is not authorized.`), false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Idempotency-Key',
    'x-idempotency-key',
    'X-Operation-Id',
    'x-operation-id',
    'X-Upload-Offset',
    'x-upload-offset',
    'Range'
  ],
  exposedHeaders: [
    'Content-Range',
    'Accept-Ranges',
    'Content-Length',
    'X-Upload-Offset'
  ],
  optionsSuccessStatus: 204,
  maxAge: 600
};

app.use(cors(corsOptions));

// Client-IP resolver for rate limiting:
// Behind Vercel Edge, prefer the leftmost IP in x-vercel-forwarded-for (set by Vercel, not client-spoofable).
// Always pass through ipKeyGenerator for safe IPv6 subnet normalization.
function getRateLimitKey(req) {
  if (req.userId) return `uid:${req.userId}`;
  if (process.env.VERCEL) {
    const vercelForwarded = req.headers['x-vercel-forwarded-for'];
    if (typeof vercelForwarded === 'string' && vercelForwarded.trim()) {
      const firstIp = vercelForwarded.split(',')[0].trim();
      if (firstIp) return `ip:${ipKeyGenerator(firstIp)}`;
    }
  }
  return `ip:${ipKeyGenerator(req.ip || req.socket?.remoteAddress || '127.0.0.1')}`;
}

// Per-instance in-memory API rate limiter (NOTE: NOT globally distributed across serverless instances;
// provides burst protection per runtime instance without paid external store infrastructure).
const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: parseInt(process.env.RATE_LIMIT_MAX_PER_MIN || '120', 10),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: getRateLimitKey,
  skip: (req) => req.path === '/health' || req.path === '/api/health',
  handler: (_req, res) => {
    return res.status(429).json({
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Too many requests. Please slow down and try again shortly.'
    });
  }
});

app.use('/api', apiRateLimiter);

// Development-only read-only safety guard: blocks all mutating API methods
// when running locally against production data (LOCAL_READ_ONLY_MODE=true).
// Evaluated dynamically per request so ESM-hoisted test suites (which set NODE_ENV=test
// after static imports) are never accidentally blocked by a developer's .env.local.
function checkLocalReadOnlyMode() {
  const isProdNow = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const isTestNow = process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true';
  return !isProdNow && !isTestNow && process.env.LOCAL_READ_ONLY_MODE === 'true';
}

if (!isProduction && process.env.LOCAL_READ_ONLY_MODE === 'true' && process.env.NODE_ENV !== 'test') {
  console.warn(
    '[Safety Notice / FD-044] LOCAL_READ_ONLY_MODE=true blocks mutating /api/* requests only. ' +
    'Direct browser-side Firebase SDK operations are guarded separately by src/firebase/localDevSafety.js and vite.config.js.'
  );
}

app.use('/api', (req, res, next) => {
  if (!checkLocalReadOnlyMode()) {
    return next();
  }
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }
  return res.status(403).json({
    success: false,
    code: 'LOCAL_READ_ONLY_MODE',
    error: 'Forbidden: Local backend is running in read-only mode to protect production data.'
  });
});

// Safe explicit JSON body limit (accommodates current transitional announcement payloads;
// Phase 4 migrates attachments to Google Drive).
app.use(express.json({ limit: '1mb' }));

// Configure multer for file uploads with serverless-safe fallback directory
const uploadsDir = process.env.VERCEL
  ? path.join(os.tmpdir(), 'uploads')
  : path.join(process.cwd(), 'uploads');

try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch {
  // Gracefully handle read-only filesystems
}

export const MAX_SIMILARITY_FILE_SIZE = parseInt(
  process.env.MAX_SIMILARITY_FILE_SIZE || `${15 * 1024 * 1024}`,
  10
);

const SIMILARITY_TIMEOUT_MS = parseInt(
  process.env.SIMILARITY_TIMEOUT_MS || '25000',
  10
);

const SIMILARITY_DISCLAIMER =
  'AI-assisted similarity assessment only. This is not verified plagiarism detection and does not reference an external academic corpus. Always review the original documents directly.';

const upload = multer({
  dest: uploadsDir,
  limits: {
    fileSize: MAX_SIMILARITY_FILE_SIZE,
    files: 2
  }
});

const similarityRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.SIMILARITY_RATE_LIMIT_MAX || '10', 10),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: getRateLimitKey,
  handler: (_req, res) => {
    return res.status(429).json({
      success: false,
      code: 'SIMILARITY_RATE_LIMIT_EXCEEDED',
      error: 'Too many similarity analysis requests. Please wait before trying again.'
    });
  }
});

let testSimilarityProvider = null;
let testSimilarityDb = null;

/**
 * Test-only hook to inject a mock similarity provider without calling Gemini.
 * Strictly forbidden outside test environments.
 */
export function setTestSimilarityProvider(providerFn = null) {
  const isTestEnv = process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true';
  if (!isTestEnv) {
    throw new Error('SECURITY VIOLATION: setTestSimilarityProvider can only be called in test environment.');
  }
  testSimilarityProvider = providerFn;
}

/**
 * Test-only hook to inject a mock Firestore database for similarity authorization checks.
 * Strictly forbidden outside test environments.
 */
export function setSimilarityTestDb(mockDb = null) {
  const isTestEnv = process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true';
  if (!isTestEnv) {
    throw new Error('SECURITY VIOLATION: setSimilarityTestDb can only be called in test environment.');
  }
  testSimilarityDb = mockDb;
}

function getSimilarityDb() {
  if (testSimilarityDb) return testSimilarityDb;
  return getAdminFirestore();
}

function isValidScore(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100;
}

/**
 * Strictly validates an AI-returned similarity report before forwarding it to clients.
 * Throws a 502 error if the payload deviates from the expected schema.
 */
export function validateSimilarityReport(rawReport) {
  if (!rawReport || typeof rawReport !== 'object' || Array.isArray(rawReport)) {
    const err = new Error('Similarity provider returned an invalid report structure.');
    err.statusCode = 502;
    err.code = 'AI_INVALID_RESPONSE';
    throw err;
  }

  const scoreFields = [
    'overallSimilarity',
    'textSimilarity',
    'semanticSimilarity',
    'visualSimilarity',
    'structuralSimilarity'
  ];
  const normalized = {};
  for (const field of scoreFields) {
    const v = rawReport[field];
    if (!isValidScore(v)) {
      const err = new Error(`Similarity provider returned invalid score for '${field}'.`);
      err.statusCode = 502;
      err.code = 'AI_INVALID_RESPONSE';
      throw err;
    }
    normalized[field] = Math.round(v);
  }

  const matchingSections = rawReport.matchingSections;
  if (typeof matchingSections !== 'number' || !Number.isFinite(matchingSections) || matchingSections < 0) {
    const err = new Error('Similarity provider returned invalid matchingSections.');
    err.statusCode = 502;
    err.code = 'AI_INVALID_RESPONSE';
    throw err;
  }

  const matchingPages = typeof rawReport.matchingPages === 'string'
    ? rawReport.matchingPages.trim().slice(0, 120)
    : '';

  if (!Array.isArray(rawReport.evidence)) {
    const err = new Error('Similarity provider returned invalid evidence list.');
    err.statusCode = 502;
    err.code = 'AI_INVALID_RESPONSE';
    throw err;
  }

  const evidence = rawReport.evidence.slice(0, 20).map((item) => {
    if (!item || typeof item !== 'object') {
      const err = new Error('Similarity provider returned malformed evidence entry.');
      err.statusCode = 502;
      err.code = 'AI_INVALID_RESPONSE';
      throw err;
    }
    return {
      sharedPassage: String(item.sharedPassage || '').trim().slice(0, 400),
      contentA: String(item.contentA || '').trim().slice(0, 2000),
      contentB: String(item.contentB || '').trim().slice(0, 2000)
    };
  });

  const recommendation = typeof rawReport.recommendation === 'string' && rawReport.recommendation.trim()
    ? rawReport.recommendation.trim().slice(0, 200)
    : (normalized.overallSimilarity > 50 ? 'Review recommended' : 'Low similarity');

  return {
    ...normalized,
    matchingSections: Math.floor(matchingSections),
    matchingPages,
    evidence,
    recommendation,
    analysisType: 'ai_assisted_similarity',
    isVerifiedPlagiarismDetection: false,
    disclaimer: SIMILARITY_DISCLAIMER
  };
}

/**
 * Authorizes access to the similarity endpoint:
 * - Active faculty/teacher/director role required
 * - Valid non-empty institution required (fail-closed)
 * - Does NOT allow students
 */
async function authorizeSimilarityCaller(req, res, next) {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const db = getSimilarityDb();
    if (!db) {
      return res.status(503).json({
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        error: 'Authorization database is unavailable.'
      });
    }

    const userSnap = await db.collection('users').doc(callerUid).get();
    if (!userSnap.exists) {
      return res.status(403).json({
        success: false,
        code: 'USER_NOT_FOUND',
        error: 'Forbidden: User profile not found.'
      });
    }

    const userData = typeof userSnap.data === 'function' ? userSnap.data() : userSnap;
    if (!isAccountActive(userData)) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_INACTIVE',
        error: 'Forbidden: Account is pending approval or inactive.'
      });
    }

    const role = String(userData?.role || '').toLowerCase().trim();
    const normalizedRole = role === 'admin' ? 'director' : (role === 'teacher' ? 'faculty' : role);
    if (normalizedRole !== 'faculty' && normalizedRole !== 'director') {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_ROLE',
        error: 'Forbidden: Only active faculty members or directors can run similarity analysis.'
      });
    }

    const callerInstitution = normalizeInstitution(userData?.institution);
    if (!callerInstitution) {
      return res.status(403).json({
        success: false,
        code: 'MISSING_INSTITUTION',
        error: 'Forbidden: User profile is missing a valid institution assignment.'
      });
    }

    try {
      await assertStaffPreAuthorized({
        db,
        email: userData?.email || req.userEmail,
        requestedRole: normalizedRole
      });
    } catch (authzErr) {
      const code = Number.isInteger(authzErr?.statusCode) ? authzErr.statusCode : 403;
      return res.status(code).json({
        success: false,
        code: authzErr?.code || 'STAFF_NOT_AUTHORIZED',
        error: code >= 500
          ? 'Unable to verify staff authorization.'
          : authzErr.message
      });
    }

    req.callerProfile = {
      uid: callerUid,
      role: normalizedRole,
      institution: callerInstitution
    };
    return next();
  } catch (err) {
    console.error('[SimilarityAuth] Authorization check failed:', err?.message || err);
    return res.status(503).json({
      success: false,
      code: 'AUTHZ_UNAVAILABLE',
      error: 'Unable to verify permissions for similarity analysis.'
    });
  }
}

/**
 * Verifies assignment / submission ownership and institution isolation when IDs are supplied.
 */
async function verifySimilarityDocumentAccess(callerProfile, body = {}) {
  const db = getSimilarityDb();
  const assignmentId = typeof body.assignmentId === 'string' ? body.assignmentId.trim() : '';
  const submissionIds = [body.submissionIdA, body.submissionIdB]
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => id.trim());

  if (!assignmentId && submissionIds.length === 0) {
    return;
  }

  if (assignmentId) {
    const asgSnap = await db.collection('assignments').doc(assignmentId).get();
    if (!asgSnap.exists) {
      const err = new Error('Referenced assignment was not found.');
      err.statusCode = 404;
      err.code = 'ASSIGNMENT_NOT_FOUND';
      throw err;
    }
    const asg = typeof asgSnap.data === 'function' ? asgSnap.data() : asgSnap;
    if (!isSameInstitution(callerProfile.institution, asg?.institution)) {
      const err = new Error('Forbidden: Cannot analyze documents belonging to another institution.');
      err.statusCode = 403;
      err.code = 'CROSS_INSTITUTION_ACCESS';
      throw err;
    }
    if (callerProfile.role === 'faculty' && (!asg?.teacherUid || asg.teacherUid !== callerProfile.uid)) {
      const err = new Error('Forbidden: You do not have permission to analyze submissions for this assignment.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ASSIGNMENT_ACCESS';
      throw err;
    }
  }

  for (const subId of submissionIds) {
    const subSnap = await db.collection('submissions').doc(subId).get();
    if (!subSnap.exists) {
      const err = new Error('Referenced submission was not found.');
      err.statusCode = 404;
      err.code = 'SUBMISSION_NOT_FOUND';
      throw err;
    }
    const sub = typeof subSnap.data === 'function' ? subSnap.data() : subSnap;
    if (!isSameInstitution(callerProfile.institution, sub?.institution)) {
      const err = new Error('Forbidden: Cannot analyze submissions belonging to another institution.');
      err.statusCode = 403;
      err.code = 'CROSS_INSTITUTION_ACCESS';
      throw err;
    }
    if (assignmentId && sub?.assignmentId && sub.assignmentId !== assignmentId) {
      const err = new Error('Forbidden: Submission does not belong to the specified assignment.');
      err.statusCode = 403;
      err.code = 'SUBMISSION_ASSIGNMENT_MISMATCH';
      throw err;
    }
    if (callerProfile.role === 'faculty' && (!sub?.teacherUid || sub.teacherUid !== callerProfile.uid)) {
      const err = new Error('Forbidden: You do not have permission to analyze this submission.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SUBMISSION_ACCESS';
      throw err;
    }
  }
}

function handleSimilarityFileUpload(req, res, next) {
  upload.fields([{ name: 'fileA', maxCount: 1 }, { name: 'fileB', maxCount: 1 }])(req, res, (err) => {
    if (err) {
      // Ensure any partially written temp files are cleaned up on multer failure
      const files = req.files || {};
      cleanupTempFiles(files.fileA?.[0], files.fileB?.[0]);
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          code: 'FILE_TOO_LARGE',
          error: `Each PDF must not exceed ${Math.round(MAX_SIMILARITY_FILE_SIZE / (1024 * 1024))}MB.`
        });
      }
      return res.status(400).json({
        success: false,
        code: err.code || 'UPLOAD_ERROR',
        error: 'File upload failed. Expected PDF files in fields "fileA" and "fileB".'
      });
    }
    return next();
  });
}

// Modular Similarity Engine Class (fail-closed: zero mock/fallback scores in production)
export class SimilarityEngine {
  async analyze(fileAPath, fileBPath) {
    const fileABuffer = await fs.promises.readFile(fileAPath);
    const fileBBuffer = await fs.promises.readFile(fileBPath);

    // 1. Test-only provider double (strictly blocked outside test env by setter)
    if (testSimilarityProvider) {
      let timer;
      try {
        const raw = await Promise.race([
          Promise.resolve(testSimilarityProvider({ fileABuffer, fileBBuffer })),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const timeoutErr = new Error('Similarity analysis timed out.');
              timeoutErr.statusCode = 504;
              timeoutErr.code = 'AI_TIMEOUT';
              reject(timeoutErr);
            }, SIMILARITY_TIMEOUT_MS);
          })
        ]);
        return validateSimilarityReport(raw);
      } finally {
        clearTimeout(timer);
      }
    }

    // 1.5. Always keep external AI disabled in offline demo mode (even if stray env vars exist)
    if (isDemoModeRequested || process.env.SANGAM_DEMO_MODE === 'true') {
      const err = new Error(
        'AI-assisted similarity analysis is disabled in offline demo mode. No external AI requests are permitted and no simulated scores are generated.'
      );
      err.statusCode = 503;
      err.code = 'AI_DEMO_DISABLED';
      throw err;
    }

    // 2. Explicit authorization gate before sending student submissions to external AI
    const externalEnabled = process.env.ENABLE_EXTERNAL_AI_SIMILARITY === 'true';
    if (!externalEnabled) {
      const err = new Error(
        'AI-assisted similarity analysis is currently disabled. External AI processing requires explicit configuration and authorization.'
      );
      err.statusCode = 503;
      err.code = 'AI_EXTERNAL_DISABLED';
      throw err;
    }

    // 3. Require both GEMINI_API_KEY and env-configured GEMINI_MODEL (no hardcoded preview model)
    const apiKey = process.env.GEMINI_API_KEY;
    const modelName = (process.env.GEMINI_MODEL || '').trim();
    if (!apiKey || !modelName) {
      const err = new Error('AI-assisted similarity analysis is unavailable because the AI provider or model is not configured.');
      err.statusCode = 503;
      err.code = 'AI_NOT_CONFIGURED';
      throw err;
    }

    const prompt = `
You are an AI assistant providing preliminary document similarity observations between two PDF submissions.

IMPORTANT: Do NOT rely on filenames to determine similarity. Focus strictly on content, structure, and visual elements.
Do NOT accuse students or claim definitive plagiarism. Report objective observations only.

Your response MUST be a JSON object adhering exactly to this schema (no markdown fences):
{
  "overallSimilarity": 0,
  "textSimilarity": 0,
  "semanticSimilarity": 0,
  "visualSimilarity": 0,
  "structuralSimilarity": 0,
  "matchingSections": 0,
  "matchingPages": "",
  "evidence": [
    {
      "sharedPassage": "Brief description of the shared concept or passage",
      "contentA": "Short excerpt from document A",
      "contentB": "Short excerpt from document B"
    }
  ],
  "recommendation": "Low similarity"
}`;

    const ai = new GoogleGenAI({ apiKey });
    let timer;
    try {
      const response = await Promise.race([
        ai.models.generateContent({
          model: modelName,
          contents: [
            prompt,
            {
              inlineData: {
                data: fileABuffer.toString('base64'),
                mimeType: 'application/pdf'
              }
            },
            {
              inlineData: {
                data: fileBBuffer.toString('base64'),
                mimeType: 'application/pdf'
              }
            }
          ],
          config: {
            responseMimeType: 'application/json'
          }
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error('AI similarity analysis timed out.');
            timeoutErr.statusCode = 504;
            timeoutErr.code = 'AI_TIMEOUT';
            reject(timeoutErr);
          }, SIMILARITY_TIMEOUT_MS);
        })
      ]);

      let parsed;
      try {
        parsed = JSON.parse(response.text);
      } catch {
        const parseErr = new Error('AI provider returned non-JSON output.');
        parseErr.statusCode = 502;
        parseErr.code = 'AI_INVALID_RESPONSE';
        throw parseErr;
      }

      return validateSimilarityReport(parsed);
    } catch (error) {
      if (error.statusCode === 502 || error.statusCode === 503 || error.statusCode === 504) {
        throw error;
      }
      // Log sanitized error code server-side; never expose API keys or raw provider errors to clients
      console.error('[SimilarityEngine] AI analysis request failed:', error?.code || error?.name || 'PROVIDER_ERROR');
      const maskedErr = new Error('AI-assisted similarity analysis failed. Please try again later.');
      maskedErr.statusCode = 502;
      maskedErr.code = 'AI_ANALYSIS_FAILED';
      throw maskedErr;
    } finally {
      clearTimeout(timer);
    }
  }
}

const engine = new SimilarityEngine();

app.post(
  '/api/similarity',
  verifyFirebaseToken,
  authorizeSimilarityCaller,
  similarityRateLimiter,
  handleSimilarityFileUpload,
  assertNoIdentitySpoofing,
  async (req, res) => {
    const fileA = req.files?.fileA?.[0];
    const fileB = req.files?.fileB?.[0];

    try {
      if (!fileA || !fileB) {
        return res.status(400).json({
          success: false,
          code: 'MISSING_FILES',
          error: 'Both PDF documents ("fileA" and "fileB") are required for comparison.'
        });
      }

      await validatePdfFile(fileA, { maxSizeBytes: MAX_SIMILARITY_FILE_SIZE, label: 'fileA' });
      await validatePdfFile(fileB, { maxSizeBytes: MAX_SIMILARITY_FILE_SIZE, label: 'fileB' });

      await verifySimilarityDocumentAccess(req.callerProfile, req.body || {});

      const report = await engine.analyze(fileA.path, fileB.path);

      return res.json({
        success: true,
        analysisType: 'ai_assisted_similarity',
        isVerifiedPlagiarismDetection: false,
        disclaimer: SIMILARITY_DISCLAIMER,
        report
      });
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return res.status(statusCode).json({
        success: false,
        code: error?.code || 'SIMILARITY_ANALYSIS_FAILED',
        error: statusCode >= 500 && isProduction && !['AI_NOT_CONFIGURED', 'AI_EXTERNAL_DISABLED', 'AI_TIMEOUT', 'AI_INVALID_RESPONSE', 'AI_ANALYSIS_FAILED'].includes(error?.code)
          ? 'Similarity analysis failed unexpectedly.'
          : (error?.message || 'Similarity analysis failed.')
      });
    } finally {
      cleanupTempFiles(fileA, fileB);
    }
  }
);

// Health check endpoint
app.get('/api/health', (req, res) => {
  const payload = {
    status: 'healthy',
    timestamp: new Date().toISOString(),
    authConfigured: hasFirebaseAdminCreds,
    encryptionConfigured: keyValid
  };
  if (!isProduction) {
    const meta = getFirebaseAdminMetadata();
    const roActive = checkLocalReadOnlyMode();
    payload.demoMode = isVerifiedDemoMode(process.env);
    payload.readOnlyMode = roActive;
    payload.driveMutationsDisabled =
      process.env.DISABLE_GOOGLE_DRIVE_MUTATIONS === 'true' || roActive;
    payload.oauthCleanupDisabled =
      process.env.DISABLE_OAUTH_CLEANUP === 'true' || roActive;
    payload.authMode = meta.authMode;
    payload.projectId = meta.projectId;
  }
  res.json(payload);
});

// Authenticated session verification endpoint (Protected by verifyFirebaseToken)
app.get('/api/auth/verify', verifyFirebaseToken, (req, res) => {
  res.json({
    success: true,
    uid: req.userId,
    email: req.userEmail
  });
});

// Cloud Storage OAuth and management routes
app.use('/api/storage', storageRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/submissions', submissionRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/study-materials', studyMaterialRoutes);
app.use('/api/subjects', subjectRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/drive/uploads', driveUploadRoutes);
app.use('/api/drive/import', driveImportRoutes);

// Global JSON error handler — never leaks stack traces or raw internals in production
app.use((err, req, res, _next) => {
  if (err && err.message && err.message.includes('CORS error')) {
    return res.status(403).json({
      success: false,
      code: 'CORS_FORBIDDEN',
      error: err.message
    });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      code: 'INVALID_JSON',
      error: 'Malformed JSON request body.'
    });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Request body exceeds maximum allowed size (1MB).'
    });
  }
  if (err && err.name === 'MulterError') {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({
      success: false,
      code: err.code || 'UPLOAD_ERROR',
      error: err.message || 'File upload failed.'
    });
  }
  const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  console.error('[ServerError]', err?.message || err);
  return res.status(statusCode).json({
    success: false,
    code: err?.code || 'INTERNAL_SERVER_ERROR',
    error: isProduction && statusCode >= 500
      ? 'An unexpected server error occurred.'
      : (err?.message || 'An unexpected server error occurred.')
  });
});

const PORT = process.env.PORT || (isDemoRuntime ? 3002 : 3001);
const BIND_HOST = process.env.BIND_HOST || (isProduction ? '0.0.0.0' : '127.0.0.1');

if (isDemoModeRequested && BIND_HOST !== '127.0.0.1' && BIND_HOST !== 'localhost') {
  throw new Error(
    `DEMO ISOLATION ERROR: Demo backend BIND_HOST must be loopback (127.0.0.1 or localhost), got '${BIND_HOST}'.`
  );
}

let serverInstance = null;
const isDirectExecution = process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server.mjs'));
if (isDirectExecution && process.env.NODE_ENV !== 'test') {
  if (isDemoModeRequested) {
    const adminApp = getFirebaseAdmin();
    const meta = getFirebaseAdminMetadata();
    console.log(
      `[FirebaseAdmin] Initialized isolated DEMO emulator mode for project '${adminApp.options.projectId || meta.projectId}' (${meta.authMode}).`
    );
  } else if (!isProduction && process.env.USE_LOCAL_ADC === 'true') {
    const adminApp = getFirebaseAdmin();
    const meta = getFirebaseAdminMetadata();
    console.log(
      `[FirebaseAdmin] Initialized local impersonated ADC for project '${adminApp.options.projectId || meta.projectId}' as '${meta.impersonatedServiceAccount}'.`
    );
  }
  serverInstance = app.listen(PORT, BIND_HOST, () => {
    const modeLabel = isDemoRuntime ? ' (DEMO EMULATOR MODE)' : (checkLocalReadOnlyMode() ? ' (READ-ONLY MODE)' : '');
    console.log(`Sangam backend running at http://${BIND_HOST}:${PORT}${modeLabel}`);
  });
  serverInstance.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[Server] Port ${PORT} on ${BIND_HOST} is already in use. Refusing to terminate unrelated processes; exiting cleanly.`);
    } else {
      console.error('[Server] Failed to start:', err?.message || err);
    }
    process.exit(1);
  });

  const gracefulShutdown = (signal) => {
    console.log(`[Server] Received ${signal}, shutting down gracefully...`);
    if (serverInstance) {
      serverInstance.close(() => process.exit(0));
      setTimeout(() => process.exit(1), 10000).unref();
    } else {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

export { app, serverInstance };
export default app;


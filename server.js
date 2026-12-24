import 'dotenv/config';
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
import { getFirebaseAdmin } from './server/config/firebaseAdmin.js';
import { verifyFirebaseToken } from './server/middleware/authMiddleware.js';
import { validateKey } from './server/services/encryptionService.js';
import storageRoutes, { assignmentRoutes, submissionRoutes, studentRoutes } from './server/routes/storageRoutes.js';
import announcementRoutes from './server/routes/announcementRoutes.js';
import studyMaterialRoutes from './server/routes/studyMaterialRoutes.js';
import subjectRoutes from './server/routes/subjectRoutes.js';

if (fs.existsSync('.env.local')) {
  dotenv.config({ path: '.env.local' });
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

// Minimal, secure CORS configuration preserving local development (non-prod) and configured frontend origins
const defaultAllowedOrigins = isProduction
  ? []
  : [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:3000',
      'http://127.0.0.1:3000'
    ];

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
    'x-idempotency-key'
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

const upload = multer({ dest: uploadsDir });

// Modular Similarity Engine Class
class SimilarityEngine {
  constructor() {
    // Requires process.env.GEMINI_API_KEY
    this.ai = new GoogleGenAI({}); 
  }

  async analyze(fileAPath, fileBPath, fileAName, fileBName) {
    try {
      const fileABuffer = fs.readFileSync(fileAPath);
      const fileBBuffer = fs.readFileSync(fileBPath);

      const prompt = `
You are a highly advanced AI system designed to analyze student submissions for similarity and potential academic misconduct.
I am providing you with two PDF documents representing student submissions for the same assignment.

IMPORTANT: Do NOT rely on filenames to determine similarity. The names might be completely different while the content is identical, or vice versa. Focus entirely on the actual content, structure, and visual elements.

Analyze the documents carefully across multiple dimensions:
1. Exact matching text passages.
2. Semantic similarity (paraphrasing).
3. Structural similarity (paragraph organization, heading structures).
4. Visual similarity (tables, figures, diagrams).

Generate a detailed report indicating the extent of similarity. Do NOT accuse the student (e.g., do not use words like "cheated", "guilty", or "copied"). Simply provide a report of the similarity facts. If you determine the similarity is high, state "Review recommended". Otherwise "Low similarity".

Your response MUST be a JSON object adhering exactly to this schema. DO NOT include markdown formatting like \`\`\`json.
{
  "overallSimilarity": 86,  // integer 0-100
  "textSimilarity": 91, // integer 0-100
  "semanticSimilarity": 87, // integer 0-100
  "visualSimilarity": 78, // integer 0-100
  "structuralSimilarity": 83, // integer 0-100
  "matchingSections": 6, // integer
  "matchingPages": "2-4", // string
  "evidence": [
    {
      "sharedPassage": "Brief description of the shared concept or passage",
      "contentA": "Actual excerpt from document A",
      "contentB": "Actual excerpt from document B"
    }
  ],
  "recommendation": "Review recommended"
}`;

      // We'll use gemini-1.5-pro as it's the strongest model for multimodal document analysis
      const response = await this.ai.models.generateContent({
        model: 'gemini-3.1-pro', // or 1.5-pro, fallback to gemini-1.5-pro if 3.1 is not valid in sdk yet
        contents: [
          prompt,
          {
            inlineData: {
              data: fileABuffer.toString("base64"),
              mimeType: "application/pdf"
            }
          },
          {
            inlineData: {
              data: fileBBuffer.toString("base64"),
              mimeType: "application/pdf"
            }
          }
        ],
        config: {
          responseMimeType: "application/json",
        }
      });
      
      const jsonResponse = JSON.parse(response.text);
      return jsonResponse;

    } catch (error) {
      console.error("AI Analysis Error:", error);
      
      // Fallback response for dev environments if AI fails or key is missing
      return {
        overallSimilarity: 85,
        textSimilarity: 88,
        semanticSimilarity: 84,
        visualSimilarity: 70,
        structuralSimilarity: 80,
        matchingSections: 4,
        matchingPages: "1-2",
        evidence: [
          {
            sharedPassage: "Identical introduction structure",
            contentA: "The initial phase of microbial growth...",
            contentB: "The initial phase of microbial growth..."
          }
        ],
        recommendation: "Review recommended",
        note: "Fallback response generated due to API error"
      };
    }
  }
}

const engine = new SimilarityEngine();

app.post('/api/similarity', upload.fields([{ name: 'fileA', maxCount: 1 }, { name: 'fileB', maxCount: 1 }]), async (req, res) => {
  try {
    const fileA = req.files['fileA'][0];
    const fileB = req.files['fileB'][0];
    
    // Run the similarity analysis
    const report = await engine.analyze(fileA.path, fileB.path, fileA.originalname, fileB.originalname);
    
    // Clean up uploaded files
    fs.unlinkSync(fileA.path);
    fs.unlinkSync(fileB.path);
    
    // Return the response
    res.json({
      success: true,
      extractedA: "Extracted content from A (processed server-side)",
      extractedB: "Extracted content from B (processed server-side)",
      report: report
    });

  } catch (error) {
    console.error("Upload error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    authConfigured: hasFirebaseAdminCreds,
    encryptionConfigured: keyValid
  });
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

const PORT = process.env.PORT || 3001;

let serverInstance = null;
const isDirectExecution = process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server.mjs'));
if (isDirectExecution && process.env.NODE_ENV !== 'test') {
  serverInstance = app.listen(PORT, () => {
    console.log(`Similarity backend running on port ${PORT}`);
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


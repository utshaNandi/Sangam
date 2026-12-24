import { getAdminAuth } from '../config/firebaseAdmin.js';

/**
 * Creates reusable Express middleware for verifying Firebase Authentication ID tokens.
 *
 * @param {object|null} [customAuthService=null] - Optional injected Auth service for mocking and unit testing.
 * @returns {import('express').RequestHandler} Express middleware handler.
 */
let activeCustomAuthService = null;

/**
 * Injects an active custom Auth service double for testing.
 * Strictly blocked outside test mode so production cannot override Firebase Auth.
 *
 * @param {object|null} [customService=null]
 */
export function setCustomAuthService(customService = null) {
  const isTestEnv = process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true';
  if (!isTestEnv) {
    throw new Error('SECURITY VIOLATION: setCustomAuthService can only be called in test environment.');
  }
  activeCustomAuthService = customService;
}

/**
 * Checks whether request body or query attempts to spoof a different user identity.
 * Intended to run both inside verifyFirebaseToken (for JSON bodies) and AFTER multer
 * on multipart/form-data upload routes where req.body is not populated until multer runs.
 */
export function assertNoIdentitySpoofing(req, res, next) {
  const verifiedUid = req.userId || req.user?.uid;
  if (!verifiedUid) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Missing verified user identity.'
    });
  }

  const sources = [];
  if (req.body && typeof req.body === 'object') sources.push({ name: 'request body', data: req.body });
  if (req.query && typeof req.query === 'object') sources.push({ name: 'query parameters', data: req.query });

  for (const source of sources) {
    const candidateUid =
      source.data.uid ||
      source.data.userId ||
      source.data.facultyUid ||
      source.data.teacherUid;
    if (candidateUid && String(candidateUid).trim() !== String(verifiedUid).trim()) {
      return res.status(403).json({
        success: false,
        code: 'IDENTITY_MISMATCH',
        error: `Forbidden: Identity mismatch. The provided user ID in ${source.name} does not match the authenticated token.`
      });
    }
  }

  return next();
}

export function createAuthMiddleware(customAuthService = null) {
  return async function verifyFirebaseToken(req, res, next) {
    const isProduction = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    const authHeader = req.headers.authorization;

    // 1. Missing Authorization header
    if (!authHeader) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Missing Authorization header.'
      });
    }

    // 2. Malformed Authorization header scheme
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Malformed Authorization header. Expected Bearer <token>.'
      });
    }

    const idToken = authHeader.substring(7).trim();

    // 3. Empty token
    if (!idToken) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Empty token provided in Authorization header.'
      });
    }

    try {
      const auth = customAuthService || activeCustomAuthService || getAdminAuth();
      // Verify token with checkRevoked = true to reject revoked tokens immediately.
      // Never silently downgrade revocation checks in production.
      let decodedToken;
      try {
        decodedToken = await auth.verifyIdToken(idToken, true);
      } catch (checkRevokedErr) {
        const isInfraCredentialError = Boolean(
          checkRevokedErr?.code === 'app/invalid-credential' ||
          (checkRevokedErr?.message && (
            checkRevokedErr.message.includes('Could not load the default credentials') ||
            checkRevokedErr.message.includes('Unable to detect a Project Id')
          ))
        );

        if (isInfraCredentialError) {
          // Only allow unrevoked signature-only verification in explicit non-prod dev opt-in
          if (!isProduction && process.env.ALLOW_UNCHECKED_REVOCATION === 'true') {
            console.warn('[AuthMiddleware WARNING] ALLOW_UNCHECKED_REVOCATION=true (non-prod only): falling back to checkRevoked=false.');
            decodedToken = await auth.verifyIdToken(idToken, false);
          } else {
            console.error('[AuthMiddleware] Token revocation check failed closed due to missing/invalid server credentials.');
            return res.status(503).json({
              success: false,
              code: 'auth/service-unavailable',
              error: 'Service Unavailable: Authentication verification service is unavailable.'
            });
          }
        } else {
          throw checkRevokedErr;
        }
      }

      // 4. Attach verified, cryptographically proven identity to the request
      req.user = decodedToken;
      req.userId = decodedToken.uid;
      req.userEmail = decodedToken.email;

      // 5. Anti-spoofing check for already-parsed JSON request bodies
      if (req.body && typeof req.body === 'object') {
        const candidateUid = req.body.uid || req.body.userId || req.body.facultyUid || req.body.teacherUid;
        if (candidateUid && String(candidateUid).trim() !== String(decodedToken.uid).trim()) {
          return res.status(403).json({
            success: false,
            code: 'IDENTITY_MISMATCH',
            error: 'Forbidden: Identity mismatch. The provided user ID in request body does not match the authenticated token.'
          });
        }
      }

      next();
    } catch (error) {
      // Handle standard Firebase Admin error codes
      if (error.code === 'auth/id-token-expired') {
        return res.status(401).json({
          success: false,
          code: 'auth/id-token-expired',
          error: 'Unauthorized: Firebase ID token has expired. Please refresh your session.'
        });
      }

      if (error.code === 'auth/id-token-revoked') {
        return res.status(401).json({
          success: false,
          code: 'auth/id-token-revoked',
          error: 'Unauthorized: Firebase ID token has been revoked.'
        });
      }

      if (error.code === 'auth/user-disabled') {
        return res.status(401).json({
          success: false,
          code: 'auth/user-disabled',
          error: 'Unauthorized: User account has been disabled.'
        });
      }

      if (error.code === 'auth/argument-error' || error.code === 'auth/invalid-id-token') {
        return res.status(401).json({
          success: false,
          code: 'auth/invalid-id-token',
          error: 'Unauthorized: Invalid Firebase ID token format or signature.'
        });
      }

      // Check for unconfigured service account credentials or auth provider outage
      if (
        error.code === 'app/invalid-credential' ||
        error.code === 'auth/internal-error' ||
        (error.message && (
          error.message.includes('Could not load the default credentials') ||
          error.message.includes('Unable to detect a Project Id')
        ))
      ) {
        return res.status(503).json({
          success: false,
          code: 'auth/service-unavailable',
          error: 'Service Unavailable: Authentication verification service is unavailable.'
        });
      }

      console.error('[AuthMiddleware] Token verification failed:', error?.code || error?.message || error);
      return res.status(401).json({
        success: false,
        code: 'auth/verification-failed',
        error: isProduction
          ? 'Unauthorized: Token verification failed.'
          : `Unauthorized: Token verification failed (${error.message}).`
      });
    }
  };
}

export const verifyFirebaseToken = createAuthMiddleware();

export default {
  createAuthMiddleware,
  verifyFirebaseToken,
  setCustomAuthService,
  assertNoIdentitySpoofing
};

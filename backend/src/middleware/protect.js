/**
 * Authentication Middleware
 * Verifies JWT and attaches user to request
 *
 * Token Strategy:
 * - accessToken: Stored in JWT cookie (not in DB, short-lived ~1h)
 * - refreshToken: Stored encrypted in DB (long-lived)
 * - tokenVersion: Validates JWT against DB version
 * - tokenFamily: Detects refresh token rotation reuse
 */
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { isDatabaseUnavailableError } = require('./errorHandler');
const prisma = require('../utils/prismaClient');

/**
 * Get the JWT: Authorization Bearer header first, then the jwt cookie.
 * The header wins so that requests exempted from CSRF checks (Bearer present,
 * see csrf.js) are always authenticated by that header, never by an ambient cookie.
 * The frontend (cross-site on *.a.run.app) authenticates via the header.
 */
function extractToken(req) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string') {
        const match = authHeader.match(/^Bearer\s+(\S+)/);
        if (match) return match[1];
    }
    return req.cookies?.jwt || null;
}

/**
 * Protect middleware - requires valid JWT
 * Extracts Spotify accessToken and validates token version
 */
async function protect(req, res, next) {
    try {
        const token = extractToken(req);

        if (!token) {
            return res.status(401).json({
                error: 'Unauthorized',
                message: 'Please log in to access this resource'
            });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'] });
        } catch (error) {
            if (error.name === 'TokenExpiredError') {
                return res.status(401).json({
                    error: 'TokenExpired',
                    message: 'Your session has expired. Please log in again.'
                });
            }
            return res.status(401).json({
                error: 'InvalidToken',
                message: 'Invalid authentication token'
            });
        }

        // Signed with the same secret but not a session (e.g. an OAuth state JWT)
        if (typeof decoded.userId !== 'string') {
            return res.status(401).json({
                error: 'InvalidToken',
                message: 'Invalid authentication token'
            });
        }

        // SEC-016: Select only needed fields - don't leak refreshToken to req.user
        const user = await prisma.user.findUnique({
            where: { id: decoded.userId },
            select: {
                id: true,
                spotifyId: true,
                email: true,
                displayName: true,
                avatarUrl: true,
                country: true,
                product: true,
                tokenVersion: true,
                tokenFamily: true,
                tokenExpiry: true,
                refreshToken: true, // needed for existence check only
                collectionEnabled: true,
                lastSyncAt: true,
                lastGapDetectedAt: true,
                syncFailureCount: true,
                createdAt: true,
                updatedAt: true
            }
        });

        if (!user) {
            res.clearCookie('jwt');
            return res.status(401).json({
                error: 'UserNotFound',
                message: 'User no longer exists'
            });
        }

        // If user has no refresh token, force re-login
        if (!user.refreshToken) {
            res.clearCookie('jwt');
            return res.status(401).json({
                error: 'NoRefreshToken',
                message: 'Session expired. Please log in again.'
            });
        }

        // Token version check - detect invalidated sessions
        // Strict: a JWT without tokenVersion can't be invalidated, so it is rejected
        if (user.tokenVersion !== decoded.tokenVersion) {
            res.clearCookie('jwt');
            return res.status(401).json({
                error: 'SessionInvalidated',
                message: 'Session has been invalidated. Please log in again.'
            });
        }

        // Attach to request (strip sensitive tokens - downstream code shouldn't see them)
        const { refreshToken: _rt, ...safeUser } = user;
        req.user = safeUser;
        // SEC-004: Access token no longer in JWT — read from DB in statsController
        req.tokenFamily = decoded.tokenFamily;
        req.tokenVersion = decoded.tokenVersion;

        next();
    } catch (error) {
        // DB outage (e.g. paused Supabase) is not an auth failure: keep the session
        // cookie and let the error handler answer 503 instead of logging the user out.
        if (isDatabaseUnavailableError(error)) {
            return next(error);
        }
        console.error('Auth middleware error:', error);
        res.clearCookie('jwt');
        return res.status(500).json({
            error: 'ServerError',
            message: 'Authentication failed'
        });
    }
}


/**
 * Optional auth - doesn't fail if no token present
 */
async function optionalAuth(req, res, next) {
    try {
        const token = extractToken(req);

        if (!token) {
            return next();
        }

        const decoded = jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'] });
        const user = await prisma.user.findUnique({
            where: { id: decoded.userId }
        });

        if (user && decoded.tokenVersion === user.tokenVersion) {
            req.user = user;
            // SEC-004: Access token no longer in JWT
            req.tokenFamily = decoded.tokenFamily;
            req.tokenVersion = decoded.tokenVersion;
        }

        next();
    } catch (error) {
        // Token invalid but that's okay, continue without user
        next();
    }
}

module.exports = { protect, optionalAuth };

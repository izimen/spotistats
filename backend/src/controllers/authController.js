/**
 * Authentication Controller
 * Handles OAuth2 + PKCE flow with Spotify
 *
 * Token Strategy:
 * - accessToken: Stored in session JWT cookie (short-lived, ~1h)
 * - refreshToken: Stored encrypted in database (long-lived, rotated on use)
 *
 * Security Features:
 * - Refresh token rotation with reuse detection
 * - Server-side logout (invalidates refresh token)
 * - Token version tracking for session invalidation
 */
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const env = require('../config/env');
const { SCOPES_STRING } = require('../config/spotify');
const { createPKCEState, verifyState, STATE_TTL_SECONDS } = require('../services/pkceService');
const { exchangeCodeForTokens, getUserProfile } = require('../services/spotifyService');
const { encrypt, decrypt } = require('../services/encryptionService');
const tokenService = require('../services/tokenService');
const prisma = require('../utils/prismaClient');

// SEC-003: Auth code TTL
const AUTH_CODE_TTL = 60 * 1000; // 60 seconds

// /auth/me profile self-heal throttle (per instance)
const PROFILE_HEAL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const profileHealAttempts = new Map(); // userId -> last attempt timestamp

// Cookie options for JWT
const getCookieOptions = () => ({
    httpOnly: true,
    // Ensure secure is false for http://127.0.0.1
    secure: env.isProduction,
    // Always Lax for OAuth flow to work without strict cross-site block
    sameSite: 'Lax',
    maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
});

// The PKCE verifier lives only in this httpOnly cookie: it never appears in a URL, and a
// callback opened in a browser that did not start the login (login CSRF) has no cookie.
const VERIFIER_COOKIE = 'oauth_verifier';
const verifierCookieOptions = () => ({
    httpOnly: true,
    secure: env.isProduction,
    sameSite: 'Lax', // the callback is a top-level GET navigation from accounts.spotify.com
    path: '/auth'
});

/**
 * Generate a unique token family ID for refresh token rotation
 */
function generateTokenFamily() {
    return crypto.randomBytes(16).toString('hex');
}

/**
 * Generate JWT token containing user info AND Spotify access token
 * @param {Object} user - User object with id
 * @param {string} accessToken - Spotify access token
 * @param {Date} tokenExpiry - When the Spotify token expires
 * @param {string} tokenFamily - Token family for rotation detection
 * @returns {string} - Signed JWT
 */
// SEC-004: JWT no longer contains Spotify access token — stored server-side in DB
function generateJWT(user, tokenFamily) {
    return jwt.sign(
        {
            userId: user.id,
            spotifyId: user.spotifyId,
            tokenFamily: tokenFamily,
            tokenVersion: user.tokenVersion || 0
        },
        env.jwt.secret,
        { expiresIn: env.jwt.expiresIn }
    );
}

/**
 * GET /auth/login
 * Redirects to Spotify OAuth with PKCE challenge
 */
async function login(req, res) {
    try {
        const { state, codeChallenge, codeVerifier } = createPKCEState();
        res.cookie(VERIFIER_COOKIE, codeVerifier, {
            ...verifierCookieOptions(),
            maxAge: STATE_TTL_SECONDS * 1000
        });

        const params = new URLSearchParams({
            client_id: env.spotify.clientId,
            response_type: 'code',
            redirect_uri: env.spotify.redirectUri,
            scope: SCOPES_STRING,
            state: state,
            code_challenge_method: 'S256',
            code_challenge: codeChallenge
        });

        const authUrl = `https://accounts.spotify.com/authorize?${params.toString()}`;
        res.redirect(authUrl);
    } catch (error) {
        console.error('Login error:', error);
        res.redirect(`${env.frontendUrl}/login?error=auth_failed`);
    }
}

/**
 * GET /auth/callback
 * Handles Spotify OAuth callback
 */
async function callback(req, res) {
    console.log('=== AUTH CALLBACK START ===');
    const { code, state, error } = req.query;
    const codeVerifier = req.cookies?.[VERIFIER_COOKIE];
    res.clearCookie(VERIFIER_COOKIE, verifierCookieOptions());

    if (error) {
        console.error('OAuth error:', error);
        // SEC-019: Encode error param to prevent injection
        return res.redirect(`${env.frontendUrl}/login?error=${encodeURIComponent(error)}`);
    }

    if (!code || !state) {
        console.error('Missing code or state');
        return res.redirect(`${env.frontendUrl}/login?error=missing_params`);
    }

    try {
        verifyState(state, codeVerifier);
        const tokens = await exchangeCodeForTokens(code, codeVerifier);

        const profile = await getUserProfile(tokens.accessToken);

        console.log('OAuth callback: user', profile.spotifyId);

        const tokenExpiry = new Date(Date.now() + tokens.expiresIn * 1000);

        // Generate new token family for this session
        const tokenFamily = generateTokenFamily();
        const encryptedRefreshToken = encrypt(tokens.refreshToken);

        // SEC-004: Store Spotify access token encrypted in DB (not in JWT)
        const encryptedAccessToken = encrypt(tokens.accessToken);

        // Spotify may omit email/country/product (Feb 2026 dev-mode changes):
        // only overwrite stored values with fields Spotify actually returned.
        const profileUpdate = {};
        for (const key of ['email', 'displayName', 'avatarUrl', 'country', 'product']) {
            if (profile[key]) profileUpdate[key] = profile[key];
        }

        // Upsert user with new token family (invalidates old sessions)
        const user = await prisma.user.upsert({
            where: { spotifyId: profile.spotifyId },
            update: {
                ...profileUpdate,
                refreshToken: encryptedRefreshToken,
                spotifyAccessToken: encryptedAccessToken,
                spotifyAccessTokenExpiry: tokenExpiry,
                tokenExpiry: tokenExpiry,
                tokenFamily: tokenFamily,
                tokenVersion: { increment: 1 },
                // Logging in (again) re-enables background collection
                collectionEnabled: true,
                spotifyGrantRevokedAt: null
            },
            create: {
                spotifyId: profile.spotifyId,
                email: profile.email,
                displayName: profile.displayName,
                avatarUrl: profile.avatarUrl,
                country: profile.country,
                product: profile.product,
                refreshToken: encryptedRefreshToken,
                spotifyAccessToken: encryptedAccessToken,
                spotifyAccessTokenExpiry: tokenExpiry,
                tokenExpiry: tokenExpiry,
                tokenFamily: tokenFamily,
                tokenVersion: 0
            }
        });

        const jwtToken = generateJWT(user, tokenFamily);
        const cookieOptions = getCookieOptions();
        res.cookie('jwt', jwtToken, cookieOptions);

        // SEC-003: Store short-lived auth code in DB (works across Cloud Run instances)
        const authCode = crypto.randomBytes(32).toString('hex');
        await prisma.user.update({
            where: { id: user.id },
            data: {
                authCode: authCode,
                authCodeExpiry: new Date(Date.now() + AUTH_CODE_TTL)
            }
        });

        res.redirect(`${env.frontendUrl}/callback?code=${authCode}`);
    } catch (error) {
        console.error('Callback error:', error.message, error.stack);
        res.redirect(`${env.frontendUrl}/login?error=callback_failed`);
    }

}

/**
 * POST /auth/refresh
 * Refreshes the Spotify access token with rotation detection
 */
async function refresh(req, res, next) {
    try {
        const user = req.user;
        const jwtTokenFamily = req.tokenFamily;
        const jwtTokenVersion = req.tokenVersion;

        // Token version check - detect stolen/old tokens
        if (jwtTokenVersion !== undefined && user.tokenVersion !== jwtTokenVersion) {
            // Token reuse detected! Invalidate all sessions
            await prisma.user.update({
                where: { id: user.id },
                // App sessions only - the Spotify grant (refreshToken) is never in the JWT,
                // so a stolen JWT can't reach it; keep collecting listening history.
                data: {
                    tokenFamily: null,
                    tokenVersion: { increment: 1 }
                }
            });

            res.clearCookie('jwt', getCookieOptions());
            return res.status(401).json({
                error: 'TokenReuse',
                message: 'Security alert: Token reuse detected. Please log in again.'
            });
        }

        // Token family check - detect rotated token reuse
        if (jwtTokenFamily && user.tokenFamily !== jwtTokenFamily) {
            // Old token family used after rotation - potential theft
            await prisma.user.update({
                where: { id: user.id },
                // App sessions only - the Spotify grant (refreshToken) is never in the JWT,
                // so a stolen JWT can't reach it; keep collecting listening history.
                data: {
                    tokenFamily: null,
                    tokenVersion: { increment: 1 }
                }
            });

            res.clearCookie('jwt', getCookieOptions());
            return res.status(401).json({
                error: 'TokenFamilyMismatch',
                message: 'Session invalidated. Please log in again.'
            });
        }

        // Spotify token still valid -> nothing to rotate
        const current = await prisma.user.findUnique({
            where: { id: user.id },
            select: { spotifyAccessTokenExpiry: true }
        });
        if (current?.spotifyAccessTokenExpiry &&
            new Date(current.spotifyAccessTokenExpiry).getTime() > Date.now() + tokenService.TOKEN_EXPIRY_BUFFER_MS) {
            return res.json({
                message: 'Token is still valid',
                expiresAt: current.spotifyAccessTokenExpiry
            });
        }

        // Refresh via tokenService (persists Spotify's rotated refresh token)
        try {
            await tokenService.getValidAccessToken(user.id);
        } catch (err) {
            if (err.statusCode === 401) {
                return res.status(401).json({
                    error: 'NoRefreshToken',
                    message: 'Session expired. Please log in again.'
                });
            }
            throw err;
        }
        const { spotifyAccessTokenExpiry: tokenExpiry } = await prisma.user.findUnique({
            where: { id: user.id },
            select: { spotifyAccessTokenExpiry: true }
        });

        // ROTATION: new app token family on every refresh
        const newTokenFamily = generateTokenFamily();
        await prisma.user.update({
            where: { id: user.id },
            data: {
                tokenFamily: newTokenFamily,
                tokenVersion: { increment: 1 }
            }
        });

        // Refetch user to get updated tokenVersion
        const updatedUser = await prisma.user.findUnique({
            where: { id: user.id },
            select: { tokenVersion: true }
        });

        const jwtToken = generateJWT(
            { ...user, tokenVersion: updatedUser.tokenVersion },
            newTokenFamily
        );
        res.cookie('jwt', jwtToken, getCookieOptions());

        res.json({
            message: 'Token refreshed successfully',
            token: jwtToken,
            expiresAt: tokenExpiry
        });
    } catch (error) {
        next(error);
    }
}

/**
 * POST /auth/logout
 * Server-side logout: clears cookie and invalidates app sessions (collection continues)
 */
async function logout(req, res, next) {
    try {
        // Clear cookie first
        res.clearCookie('jwt', {
            httpOnly: true,
            secure: env.isProduction,
            sameSite: 'Lax'
        });

        // Invalidate app sessions only. The Spotify grant stays so hourly collection keeps
        // running - use POST /auth/disconnect to stop collecting.
        if (req.user?.id) {
            await prisma.user.update({
                where: { id: req.user.id },
                // App sessions only - the Spotify grant (refreshToken) is never in the JWT,
                // so a stolen JWT can't reach it; keep collecting listening history.
                data: {
                    tokenFamily: null,
                    tokenVersion: { increment: 1 }
                }
            });
        }

        res.json({ message: 'Logged out successfully' });
    } catch (error) {
        // Even if DB update fails, cookie is cleared - log error but respond success
        console.error('Logout DB error:', error.message);
        res.json({ message: 'Logged out successfully' });
    }
}

/**
 * POST /auth/disconnect
 * Stop background collection: forget the Spotify grant and log out everywhere.
 * Stored history is kept (DELETE /auth/me removes everything).
 */
async function disconnect(req, res, next) {
    try {
        await prisma.user.update({
            where: { id: req.user.id },
            data: {
                refreshToken: null,
                spotifyAccessToken: null,
                spotifyAccessTokenExpiry: null,
                collectionEnabled: false,
                tokenFamily: null,
                tokenVersion: { increment: 1 }
            }
        });
        tokenService.forget(req.user.id);
        res.clearCookie('jwt', getCookieOptions());
        res.json({ message: 'Spotify disconnected, collection stopped' });
    } catch (error) {
        next(error);
    }
}

/**
 * GET /auth/me
 * Returns the current authenticated user
 */
async function me(req, res) {
    let user = req.user;

    // Self-healing: Update product/subscription if missing.
    // Spotify no longer returns `product` for dev-mode apps (Feb 2026), so throttle the
    // attempt per user instead of calling GET /me on every /auth/me request.
    const lastAttempt = profileHealAttempts.get(user.id) || 0;
    if (!user.product && Date.now() - lastAttempt > PROFILE_HEAL_INTERVAL_MS) {
        profileHealAttempts.set(user.id, Date.now());
        try {
            // SEC-004: Read access token from DB (not JWT)
            const userTokens = await prisma.user.findUnique({
                where: { id: user.id },
                select: { spotifyAccessToken: true, spotifyAccessTokenExpiry: true }
            });
            const expiry = userTokens?.spotifyAccessTokenExpiry ? new Date(userTokens.spotifyAccessTokenExpiry).getTime() : 0;

            if (userTokens?.spotifyAccessToken && expiry > Date.now()) {
                const spotifyToken = decrypt(userTokens.spotifyAccessToken);
                const profile = await getUserProfile(spotifyToken);

                if (profile.product) {
                    user = await prisma.user.update({
                        where: { id: user.id },
                        data: { product: profile.product, country: profile.country }
                    });
                }
            }
        } catch (err) {
            console.warn('[Auth] Failed to auto-update profile (non-critical):', err.message);
        }
    }

    res.json({
        user: {
            id: user.id,
            spotifyId: user.spotifyId,
            email: user.email,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            country: user.country,
            product: user.product,
            // Collection health shown on the account page
            collectionEnabled: user.collectionEnabled,
            lastSyncAt: user.lastSyncAt,
            lastGapDetectedAt: user.lastGapDetectedAt,
            syncFailureCount: user.syncFailureCount,
            createdAt: user.createdAt
        }
    });
}

/**
 * DELETE /api/me
 * GDPR: Delete user account and all associated data
 */
async function deleteAccount(req, res, next) {
    try {
        const userId = req.user.id;

        // Use transaction to delete all user data atomically
        await prisma.$transaction([
            // Delete streaming history
            prisma.streamingHistory.deleteMany({
                where: { userId }
            }),
            // Delete import jobs
            prisma.import.deleteMany({
                where: { userId }
            }),
            // Delete user (cascade should handle relations, but explicit is safer)
            prisma.user.delete({
                where: { id: userId }
            })
        ]);

        // Clear cookie
        res.clearCookie('jwt', {
            httpOnly: true,
            secure: env.isProduction,
            sameSite: 'Lax'
        });

        res.json({
            message: 'Account deleted successfully',
            deletedAt: new Date().toISOString()
        });
    } catch (error) {
        console.error('Delete account error:', error.message);
        next(error);
    }
}

/**
 * POST /auth/exchange
 * SEC-003: Exchange short-lived auth code for JWT token
 * Code is single-use, expires in 30 seconds
 */
async function exchange(req, res, next) {
    try {
        const { code } = req.body || {};

        // Must be the exact string we issued. An object such as {"not": null} would reach
        // Prisma as a filter and match somebody else's pending login.
        if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) {
            return res.status(400).json({
                error: 'MissingCode',
                message: 'Authorization code is required'
            });
        }

        // Look up user by auth code in DB (works across Cloud Run instances)
        const user = await prisma.user.findUnique({
            where: { authCode: code }
        });

        if (!user) {
            return res.status(401).json({
                error: 'InvalidCode',
                message: 'Authorization code is invalid or expired'
            });
        }

        // Check TTL
        if (!user.authCodeExpiry || new Date() > user.authCodeExpiry) {
            await prisma.user.update({ where: { id: user.id }, data: { authCode: null, authCodeExpiry: null } });
            return res.status(401).json({
                error: 'ExpiredCode',
                message: 'Authorization code has expired'
            });
        }

        // Single-use: conditional update, so only one of two concurrent requests can claim it
        const { count } = await prisma.user.updateMany({
            where: { id: user.id, authCode: code },
            data: { authCode: null, authCodeExpiry: null }
        });
        if (count !== 1) {
            return res.status(401).json({
                error: 'InvalidCode',
                message: 'Authorization code is invalid or expired'
            });
        }

        // Generate JWT and set cookie
        const jwtToken = generateJWT(user, user.tokenFamily);
        res.cookie('jwt', jwtToken, getCookieOptions());
        res.json({ token: jwtToken });
    } catch (error) {
        next(error);
    }
}

module.exports = {
    login,
    callback,
    refresh,
    logout,
    disconnect,
    me,
    deleteAccount,
    exchange
};

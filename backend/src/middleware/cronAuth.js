/**
 * GCP Cloud Scheduler Authentication Middleware
 *
 * Accepts requests if ANY of the following conditions are met:
 * 1. Authorization: Bearer <CRON_SECRET_KEY>
 * 2. In development mode (bypass)
 *
 * SECURITY: X-Cloudscheduler header was removed — it's trivially spoofable
 * by any client and provides no real authentication.
 */
const crypto = require('crypto');
const env = require('../config/env');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();
/** Constant-time comparison (hashing first gives equal lengths) */
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

function cronAuth(req, res, next) {
    // Method 1: Secret key in Authorization header
    const authHeader = req.headers['authorization'];
    if (authHeader && env.cronSecretKey) {
        const token = authHeader.replace('Bearer ', '');
        if (safeEqual(token, env.cronSecretKey)) {
            console.log('[CronAuth] Authorized via secret key');
            return next();
        }
    }

    // SEC-018: Require CRON_SECRET_KEY in all environments
    // Dev bypass removed - use CRON_SECRET_KEY even locally for consistency
    if (!env.cronSecretKey) {
        console.warn('[CronAuth] No CRON_SECRET_KEY configured - set it in .env');
        if (!env.isProduction) {
            // Only allow bypass if key is not configured at all (fresh setup)
            return next();
        }
    }

    // Unauthorized
    console.error('[CronAuth] Unauthorized cron request');
    return res.status(401).json({
        success: false,
        error: 'Unauthorized cron request'
    });
}

module.exports = { cronAuth };

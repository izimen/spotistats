/**
 * Express Application Setup
 * Configures middleware and routes
 */
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const env = require('./config/env');
const { generalLimiter } = require('./middleware/rateLimiter');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { metricsMiddleware, metricsEndpoint } = require('./middleware/metrics');
const { sentryRequestHandler, sentryErrorHandler } = require('./middleware/sentry');

// Import routes
const authRoutes = require('./routes/auth.routes');
const statsRoutes = require('./routes/stats.routes');
const importRoutes = require('./routes/import.routes');
const cronRoutes = require('./routes/cron.routes');

// Create Express app
const app = express();

// Trust proxy - Required for Cloud Run / load balancers
// SECURITY FIX: Use 1 instead of true to only trust the first proxy hop
// 'true' trusts ALL X-Forwarded-For entries, allowing IP spoofing via nested proxies
app.set('trust proxy', 1);

// Path checks in front of the app (nginx blocks /api/v1/cron/) and in the CSRF middleware are
// case-sensitive, so routing must be too: /api/v1/CRON/... used to slip past the nginx block.
app.set('case sensitive routing', true);

// ===================
// Security Middleware
// ===================

// Helmet - Security headers
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'"],
            imgSrc: ["'self'", 'data:', 'https:'],
            connectSrc: ["'self'", env.frontendUrl],
        }
    },
    crossOriginEmbedderPolicy: false
}));

// CORS - Only allow frontend origin
// SECURITY FIX: localhost origins only in development, production uses env.frontendUrl
app.use(cors({
    origin: (origin, callback) => {
        // API-008: No hardcoded URLs - use env.frontendUrl only
        const allowedOrigins = [
            env.frontendUrl
        ].filter(Boolean);

        // In development, also allow localhost variants
        if (!env.isProduction) {
            allowedOrigins.push(
                'http://localhost:5173',
                'http://127.0.0.1:5173',
                'http://localhost:8080',
                'http://127.0.0.1:8080'
            );
        }

        // Allow requests with no origin (server-to-server, curl, health checks, Cloud Scheduler)
        // These are not subject to browser same-origin policy so CORS doesn't apply
        if (!origin) return callback(null, true);

        if (allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true, // Allow cookies
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
    // Let the SPA read the CSRF token (double-submit) and Retry-After (429/503)
    exposedHeaders: ['X-CSRF-Token', 'Retry-After']
}));

// Rate limiting
app.use(generalLimiter);

// ===================
// Body Parsing (must be before CSRF)
// ===================

// SEC-008: Reduced from 10MB to 1MB to prevent memory exhaustion on 512MB Cloud Run
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

// ===================
// CSRF Protection (Enhanced)
// ===================

// Import enhanced CSRF middleware with Double Submit Cookie pattern
const { csrfTokenGenerator, csrfProtection } = require('./middleware/csrf');

// Generate CSRF token for each session (stored in httpOnly cookie)
app.use(csrfTokenGenerator);

// Validate CSRF token on state-changing requests
// Supports both new Double Submit Cookie AND legacy X-Requested-With for backwards compatibility
app.use(csrfProtection);

// ===================
// Health Check & Metrics
// ===================

// SEC-013: Don't expose environment info in health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString()
    });
});

// Readiness: also verifies the database (a paused Supabase project shows up here,
// while /health stays green so Cloud Run keeps the container alive).
app.get('/health/ready', async (req, res) => {
    const prisma = require('./utils/prismaClient');
    try {
        await Promise.race([
            prisma.$queryRaw`SELECT 1`,
            new Promise((_, reject) => setTimeout(() => reject(new Error('DB check timeout')), 5000))
        ]);
        res.json({ status: 'ok', database: 'ok', timestamp: new Date().toISOString() });
    } catch (error) {
        console.error('[Health] Database check failed:', error.message);
        res.status(503).json({ status: 'degraded', database: 'unavailable', timestamp: new Date().toISOString() });
    }
});

// Prometheus metrics endpoint (no auth for scraping)
app.get('/metrics', metricsEndpoint);

// Apply metrics middleware to all routes below
app.use(metricsMiddleware);

// Apply Sentry request handler
app.use(sentryRequestHandler);

// ===================
// API Routes (v1)
// ===================

// Auth routes (bez wersjonowania - publiczne)
app.use('/auth', authRoutes);

// API v1 routes
app.use('/api/v1/stats', statsRoutes);
app.use('/api/v1/import', importRoutes);
// API-010: profileController removed (was empty placeholder)
app.use('/api/v1/cron', cronRoutes);

// NOTE: Legacy /api/* routes removed — frontend should use /api/v1/* only

// ===================
// Error Handling
// ===================

app.use(notFoundHandler);
app.use(sentryErrorHandler); // Capture errors to Sentry
app.use(errorHandler);       // Format response

module.exports = app;

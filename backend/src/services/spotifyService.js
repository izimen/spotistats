/**
 * Spotify Service
 * Handles Spotify API interactions with caching, rate limit handling, and resilience
 */
const SpotifyWebApi = require('spotify-web-api-node');
const axios = require('axios');
const env = require('../config/env');
const prisma = require('../utils/prismaClient');

// Rate limit state
let rateLimitReset = null;

// Cache TTL (24 hours in milliseconds)
const CACHE_TTL = 24 * 60 * 60 * 1000;

// Request timeout (5 seconds)
const REQUEST_TIMEOUT = 5000;

// Upper bound for one Web API call made through spotify-web-api-node
const API_TIMEOUT = 15000;

// Token requests are not idempotent (codes are single-use, refresh tokens rotate): retry only
// 503, as before, and give Spotify longer so a rotated refresh token is not lost
const TOKEN_REQUEST = { retryStatuses: [503], timeoutMs: 30000 };

// Circuit breaker state (simple implementation)
let circuitState = 'CLOSED'; // CLOSED, OPEN, HALF_OPEN
let failureCount = 0;
let lastFailureTime = null;
const FAILURE_THRESHOLD = 5;
const RESET_TIMEOUT = 30000; // 30 seconds

/**
 * Create configured Spotify API instance
 */
function createSpotifyApi(options = {}) {
    return new SpotifyWebApi({
        clientId: env.spotify.clientId,
        clientSecret: env.spotify.clientSecret,
        redirectUri: env.spotify.redirectUri,
        ...options
    });
}

/**
 * Sleep helper
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Calculate backoff with jitter (±50%)
 * Prevents thundering herd when multiple users retry simultaneously
 */
function getBackoffWithJitter(attemptIndex, baseMs = 1000) {
    const exponentialDelay = Math.pow(2, attemptIndex) * baseMs;
    const jitter = exponentialDelay * (0.5 + Math.random()); // 50-150% of base
    return Math.min(jitter, 30000); // Cap at 30 seconds
}

/**
 * Check and update circuit breaker state
 */
function checkCircuitBreaker() {
    if (circuitState === 'OPEN') {
        // Check if reset timeout has passed
        if (lastFailureTime && Date.now() - lastFailureTime > RESET_TIMEOUT) {
            console.log('[Spotify] Circuit breaker: OPEN -> HALF_OPEN');
            circuitState = 'HALF_OPEN';
            return true; // Allow one request
        }
        return false; // Block request
    }
    return true; // CLOSED or HALF_OPEN - allow request
}

/**
 * Record circuit breaker result
 */
function recordCircuitResult(success) {
    if (success) {
        if (circuitState === 'HALF_OPEN') {
            console.log('[Spotify] Circuit breaker: HALF_OPEN -> CLOSED');
            circuitState = 'CLOSED';
        }
        // Only consecutive failures count: without this, 5 failures spread over weeks opened it
        failureCount = 0;
    } else {
        failureCount++;
        lastFailureTime = Date.now();

        if (failureCount >= FAILURE_THRESHOLD) {
            console.warn(`[Spotify] Circuit breaker: ${circuitState} -> OPEN (${failureCount} failures)`);
            circuitState = 'OPEN';
        }
    }
}

// Longer Retry-After values are not waited out (cron / requests would time out)
const MAX_RETRY_AFTER_WAIT_MS = 10 * 1000;

function rateLimitError(retryAfter) {
    const error = new Error(`Spotify rate limited (retry after ${retryAfter}s)`);
    error.statusCode = 429;
    error.retryAfter = retryAfter;
    return error;
}

/**
 * Wait for rate limit to reset if needed (short waits only)
 */
async function waitForRateLimit() {
    if (rateLimitReset && Date.now() < rateLimitReset) {
        const waitTime = rateLimitReset - Date.now() + 100;
        if (waitTime > MAX_RETRY_AFTER_WAIT_MS) {
            // Long block (e.g. QUOTA_EXCEEDED): fail fast instead of hanging requests/cron
            throw rateLimitError(Math.ceil(waitTime / 1000));
        }
        console.log(`Spotify rate limited. Waiting ${waitTime}ms...`);
        await sleep(waitTime);
    }
}

const TRANSIENT_STATUSES = [500, 502, 503, 504];

/**
 * Reject when a Spotify call hangs (spotify-web-api-node sets no timeout of its own)
 */
function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`Spotify did not answer within ${ms / 1000}s`);
            error.code = 'ECONNABORTED';
            reject(error);
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Readable reason of a failed Spotify call. The library builds the message from the response
 * body, so a 5xx without a JSON body gave an empty or "[object Object]" message.
 */
function describeError(error) {
    const status = error?.statusCode || error?.response?.status;
    const text = typeof error?.message === 'string' ? error.message.replace(/\s+/g, ' ').trim() : '';
    const message = text && text !== '[object Object]' ? text : (error?.code || error?.name || 'unknown error');
    return status ? `HTTP ${status}: ${message}` : message;
}

/**
 * Handle Spotify API response with rate limit detection, circuit breaker, and resilience
 */
async function withRateLimitHandling(apiCall, maxRetries = 3, { retryStatuses = TRANSIENT_STATUSES, timeoutMs = API_TIMEOUT } = {}) {
    // Check circuit breaker first
    if (!checkCircuitBreaker()) {
        throw new Error('Circuit breaker OPEN: Spotify API temporarily unavailable');
    }

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        // Outside try: a long block must surface as-is, not be re-handled as a fresh 429
        await waitForRateLimit();
        try {
            const result = await withTimeout(apiCall(), timeoutMs);
            recordCircuitResult(true);
            return result;
        } catch (error) {
            const status = error.statusCode || error.response?.status;

            if (status === 429) {
                const retryAfter = parseInt(
                    error.headers?.['retry-after'] ||
                    error.response?.headers?.['retry-after'] ||
                    '1',
                    10
                );
                rateLimitReset = Date.now() + (retryAfter * 1000);
                console.warn(`Spotify 429: Rate limited. Retry-After: ${retryAfter}s`);

                // Retry-After can be hours on QUOTA_EXCEEDED - never sleep that long
                if (retryAfter * 1000 > MAX_RETRY_AFTER_WAIT_MS) {
                    error.statusCode = 429;
                    error.retryAfter = retryAfter;
                    throw error;
                }

                if (attempt < maxRetries) {
                    // Add jitter to retry delay
                    const delayWithJitter = (retryAfter * 1000) + getBackoffWithJitter(0, 100);
                    await sleep(delayWithJitter);
                    continue;
                }
            }

            if (retryStatuses.includes(status) && attempt < maxRetries) {
                const backoff = getBackoffWithJitter(attempt);
                console.warn(`Spotify ${status}: transient error. Retrying in ${Math.round(backoff)}ms...`);
                await sleep(backoff);
                continue;
            }

            // Record failure for circuit breaker
            if (TRANSIENT_STATUSES.includes(status) || error.code === 'ECONNABORTED') {
                recordCircuitResult(false);
            }

            throw error;
        }
    }
}

// ============================================
// TOKEN EXCHANGE & USER PROFILE
// ============================================

/**
 * Exchange authorization code for tokens (PKCE flow)
 */
async function exchangeCodeForTokens(code, codeVerifier) {
    return withRateLimitHandling(async () => {
        const response = await axios.post(
            'https://accounts.spotify.com/api/token',
            new URLSearchParams({
                grant_type: 'authorization_code',
                code: code,
                redirect_uri: env.spotify.redirectUri,
                client_id: env.spotify.clientId,
                code_verifier: codeVerifier
            }).toString(),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                timeout: REQUEST_TIMEOUT
            }
        );

        return {
            accessToken: response.data.access_token,
            refreshToken: response.data.refresh_token,
            expiresIn: response.data.expires_in
        };
    }, 3, TOKEN_REQUEST);
}

/**
 * Refresh access token
 */
async function refreshAccessToken(refreshToken) {
    return withRateLimitHandling(async () => {
        const spotifyApi = createSpotifyApi();
        spotifyApi.setRefreshToken(refreshToken);

        const response = await spotifyApi.refreshAccessToken();

        return {
            accessToken: response.body.access_token,
            refreshToken: response.body.refresh_token || refreshToken,
            expiresIn: response.body.expires_in
        };
    }, 3, TOKEN_REQUEST);
}

/**
 * Get user profile from Spotify
 */
async function getUserProfile(accessToken) {
    return withRateLimitHandling(async () => {
        const spotifyApi = createSpotifyApi({ accessToken });
        const response = await spotifyApi.getMe();

        // Feb 2026 dev-mode changes removed email, country and product from GET /me
        // for restricted apps - they may be missing, so normalise to null.
        return {
            spotifyId: response.body.id,
            email: response.body.email || null,
            displayName: response.body.display_name || null,
            avatarUrl: response.body.images?.[0]?.url || null,
            country: response.body.country || null,
            product: response.body.product || null
        };
    });
}

// ============================================
// CACHED API CALLS
// ============================================

/**
 * Check cache for top items
 * @returns {object|null} Cached data or null if cache miss/expired
 */
async function getCachedTopItems(userId, type, term) {
    try {
        const cached = await prisma.cachedTopItems.findUnique({
            where: {
                userId_type_term: { userId, type, term }
            }
        });

        if (!cached) return null;

        // Check if cache is still valid (24h TTL)
        const age = Date.now() - cached.updatedAt.getTime();
        if (age > CACHE_TTL) {
            return null; // Cache expired
        }

        return cached.data;
    } catch (error) {
        console.error('Cache read error:', error.message);
        return null;
    }
}

/**
 * Save items to cache
 */
async function setCachedTopItems(userId, type, term, data) {
    try {
        await prisma.cachedTopItems.upsert({
            where: {
                userId_type_term: { userId, type, term }
            },
            update: { data },
            create: { userId, type, term, data }
        });
    } catch (error) {
        console.error('Cache write error:', error.message);
    }
}

/**
 * Clear user's cache
 */
async function clearCache(userId) {
    try {
        await prisma.cachedTopItems.deleteMany({
            where: { userId }
        });
        return true;
    } catch (error) {
        console.error('Cache clear error:', error.message);
        return false;
    }
}

/**
 * True when the cached list can serve the request: enough items, or all Spotify has
 * (a user with 12 top artists would otherwise never hit the cache)
 */
function cacheCovers(cached, requestedLimit) {
    if (!cached?.items?.length) return false;
    return cached.items.length >= Math.min(requestedLimit, cached.total ?? requestedLimit);
}

/**
 * Get user's top artists with caching
 * Now always caches with limit=50 to avoid partial cache issues
 */
async function getTopArtists(accessToken, userId, options = {}) {
    const term = options.time_range || 'medium_term';
    const requestedLimit = options.limit || 20;

    // Check cache first - cache stores up to 50 items
    const cached = await getCachedTopItems(userId, 'artists', term);
    if (cacheCovers(cached, requestedLimit)) {
        console.log(`Cache HIT: top artists (${term}), returning ${requestedLimit} of ${cached.items.length} cached`);
        // Return sliced data
        return {
            body: { ...cached, items: cached.items.slice(0, requestedLimit) },
            fromCache: true
        };
    }

    // Cache miss or cached data is insufficient
    console.log(`Cache MISS or insufficient: top artists (${term}) - fetching from Spotify with limit=50`);

    // Always fetch max (50) to cache for future requests with different limits
    const result = await withRateLimitHandling(async () => {
        const spotifyApi = createSpotifyApi({ accessToken });
        return spotifyApi.getMyTopArtists({ time_range: term, limit: 50 });
    });

    // Save full result to cache
    await setCachedTopItems(userId, 'artists', term, result.body);

    // Return only requested amount
    return {
        body: { ...result.body, items: (result.body.items || []).slice(0, requestedLimit) },
        fromCache: false
    };
}


/**
 * Get user's top tracks with caching
 * Now always caches with limit=50 to avoid partial cache issues
 */
async function getTopTracks(accessToken, userId, options = {}) {
    const term = options.time_range || 'medium_term';
    const requestedLimit = options.limit || 20;

    // Check cache first - cache stores up to 50 items
    const cached = await getCachedTopItems(userId, 'tracks', term);
    if (cacheCovers(cached, requestedLimit)) {
        console.log(`Cache HIT: top tracks (${term}), returning ${requestedLimit} of ${cached.items.length} cached`);
        // Return sliced data
        return {
            body: { ...cached, items: cached.items.slice(0, requestedLimit) },
            fromCache: true
        };
    }

    // Cache miss or cached data is insufficient
    console.log(`Cache MISS or insufficient: top tracks (${term}) - fetching from Spotify with limit=50`);

    // Always fetch max (50) to cache for future requests with different limits
    const result = await withRateLimitHandling(async () => {
        const spotifyApi = createSpotifyApi({ accessToken });
        return spotifyApi.getMyTopTracks({ time_range: term, limit: 50 });
    });

    // Save full result to cache
    await setCachedTopItems(userId, 'tracks', term, result.body);

    // Return only requested amount
    return {
        body: { ...result.body, items: (result.body.items || []).slice(0, requestedLimit) },
        fromCache: false
    };
}

/**
 * Derive top albums from top tracks
 */
async function getTopAlbums(accessToken, userId, options = {}) {
    const term = options.time_range || 'medium_term';

    const limit = options.limit || 20;

    // Check cache first
    const cached = await getCachedTopItems(userId, 'albums', term);
    if (cached) {
        console.log(`Cache HIT: top albums (${term})`);
        return { body: { ...cached, items: (cached.items || []).slice(0, limit) }, fromCache: true };
    }

    // Get top tracks first
    const tracks = await getTopTracks(accessToken, userId, { time_range: term, limit: 50 });

    // Extract unique albums
    const albumMap = new Map();
    for (const track of tracks.body.items || []) {
        const album = track.album;
        if (album && !albumMap.has(album.id)) {
            albumMap.set(album.id, {
                id: album.id,
                name: album.name,
                artists: album.artists,
                images: album.images,
                release_date: album.release_date,
                total_tracks: album.total_tracks,
                trackCount: 1 // Count of top tracks from this album
            });
        } else if (album && albumMap.has(album.id)) {
            albumMap.get(album.id).trackCount++;
        }
    }

    // Sort by track count (albums with more top tracks first)
    // (all of them are cached: caching a slice made limit=5 the maximum for the next 24h)
    const albums = Array.from(albumMap.values())
        .sort((a, b) => b.trackCount - a.trackCount);

    const result = { items: albums, total: albums.length };

    // Save to cache
    await setCachedTopItems(userId, 'albums', term, result);

    return { body: { ...result, items: albums.slice(0, limit) }, fromCache: false };
}

// ============================================
// RESTRICTED / DEPRECATED ENDPOINTS
// ============================================

// Spotify restricted several endpoints for apps without extended quota
// (Nov 2024: audio-features, recommendations, ...; Feb/Mar 2026 dev-mode changes).
// They answer 403 (or 404/410). Such failures are permanent for this app, so we
// remember them for a while instead of hammering a dead endpoint on every request.
const UNAVAILABLE_RECHECK_MS = 6 * 60 * 60 * 1000; // re-probe every 6h
const unavailableEndpoints = new Map(); // name -> timestamp when marked

/**
 * True when a Spotify error means "this endpoint is not available to this app"
 * (as opposed to an expired token, rate limit or outage).
 */
function isEndpointRestrictedError(error) {
    const status = error?.statusCode || error?.response?.status;
    return status === 403 || status === 404 || status === 410;
}

function isEndpointMarkedUnavailable(name) {
    const markedAt = unavailableEndpoints.get(name);
    if (!markedAt) return false;
    if (Date.now() - markedAt > UNAVAILABLE_RECHECK_MS) {
        unavailableEndpoints.delete(name);
        return false;
    }
    return true;
}

function markEndpointUnavailable(name, error) {
    if (!unavailableEndpoints.has(name)) {
        const status = error?.statusCode || error?.response?.status;
        console.warn(`[Spotify] Endpoint "${name}" unavailable for this app (HTTP ${status}) - feature degraded`);
    }
    unavailableEndpoints.set(name, Date.now());
}

/**
 * Get audio features for multiple tracks.
 * Spotify restricted GET /audio-features for new / dev-mode apps (Nov 2024).
 * When restricted, resolves with an empty list and `unavailable: true` instead of throwing.
 * @param {string} accessToken - Spotify access token
 * @param {string[]} trackIds - Array of Spotify track IDs (max 100)
 * @returns {object} { body: { audio_features }, unavailable? }
 */
async function getAudioFeatures(accessToken, trackIds) {
    if (!trackIds || trackIds.length === 0) {
        return { body: { audio_features: [] } };
    }

    if (isEndpointMarkedUnavailable('audio-features')) {
        return { body: { audio_features: [] }, unavailable: true };
    }

    // Spotify API allows max 100 tracks per request
    const limitedIds = trackIds.slice(0, 100);

    try {
        return await withRateLimitHandling(async () => {
            const spotifyApi = createSpotifyApi({ accessToken });
            const response = await spotifyApi.getAudioFeaturesForTracks(limitedIds);
            return response;
        });
    } catch (error) {
        if (isEndpointRestrictedError(error)) {
            markEndpointUnavailable('audio-features', error);
            return { body: { audio_features: [] }, unavailable: true };
        }
        throw error;
    }
}

/**
 * Get recommendations. Spotify restricted GET /recommendations for new / dev-mode apps (Nov 2024).
 * Resolves with `null` when the endpoint is unavailable instead of throwing.
 */
async function getRecommendations(accessToken, options) {
    if (isEndpointMarkedUnavailable('recommendations')) return null;

    try {
        return await withRateLimitHandling(async () => {
            const spotifyApi = createSpotifyApi({ accessToken });
            return spotifyApi.getRecommendations(options);
        });
    } catch (error) {
        if (isEndpointRestrictedError(error)) {
            markEndpointUnavailable('recommendations', error);
            return null;
        }
        throw error;
    }
}

/**
 * Get user's recently played tracks (no caching - always fresh)
 */
async function getRecentlyPlayed(accessToken, options = {}) {
    return withRateLimitHandling(async () => {
        const spotifyApi = createSpotifyApi({ accessToken });
        return spotifyApi.getMyRecentlyPlayedTracks(options);
    });
}

module.exports = {
    createSpotifyApi,
    exchangeCodeForTokens,
    refreshAccessToken,
    getUserProfile,
    getTopArtists,
    getTopTracks,
    getTopAlbums,
    getAudioFeatures,
    getRecommendations,
    isEndpointRestrictedError,
    getRecentlyPlayed,
    clearCache,
    withRateLimitHandling,
    describeError,
    CACHE_TTL
};

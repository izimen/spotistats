/**
 * PKCE (Proof Key for Code Exchange) Service
 * Implements stateless PKCE using signed JWT state parameter
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');

/**
 * Generate a random code verifier (43-128 characters)
 * Uses URL-safe base64 encoding
 */
function generateCodeVerifier() {
    // 32 bytes = 43 characters when base64url encoded
    return base64URLEncode(crypto.randomBytes(32));
}

/**
 * Generate code challenge from verifier using SHA256
 * @param {string} verifier - The code verifier
 * @returns {string} - Base64URL encoded SHA256 hash
 */
function generateCodeChallenge(verifier) {
    const hash = crypto.createHash('sha256').update(verifier).digest();
    return base64URLEncode(hash);
}

/**
 * Base64URL encode a buffer
 * @param {Buffer} buffer - Buffer to encode
 * @returns {string} - Base64URL encoded string
 */
function base64URLEncode(buffer) {
    return buffer
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
}

const STATE_TTL_SECONDS = 10 * 60;

/**
 * Create the PKCE pair and a signed state parameter.
 * The state carries only the challenge (public anyway); the caller keeps the verifier in an
 * httpOnly cookie. Stateless on the server, and bound to the browser that started the login.
 * @returns {{ state: string, codeChallenge: string, codeVerifier: string }}
 */
function createPKCEState() {
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);

    const state = jwt.sign(
        { challenge: codeChallenge },
        env.jwt.secret,
        { expiresIn: STATE_TTL_SECONDS }
    );

    return {
        state,
        codeChallenge,
        codeVerifier
    };
}

/**
 * Verify the signed state and that it belongs to the verifier from this browser's cookie
 * @param {string} state - The signed state JWT
 * @param {string} codeVerifier - Verifier from the httpOnly cookie
 * @throws {Error} - If state is invalid, expired or was issued to another browser
 */
function verifyState(state, codeVerifier) {
    let decoded;
    try {
        decoded = jwt.verify(state, env.jwt.secret, { algorithms: ['HS256'] });
    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            throw new Error('OAuth state has expired. Please try logging in again.');
        }
        throw new Error('Invalid OAuth state. Please try logging in again.');
    }
    if (typeof codeVerifier !== 'string' || !decoded.challenge ||
        generateCodeChallenge(codeVerifier) !== decoded.challenge) {
        throw new Error('OAuth state does not belong to this browser. Please try logging in again.');
    }
}

module.exports = {
    generateCodeVerifier,
    generateCodeChallenge,
    base64URLEncode,
    createPKCEState,
    verifyState,
    STATE_TTL_SECONDS
};

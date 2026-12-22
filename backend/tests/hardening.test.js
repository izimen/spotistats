/**
 * Hardening (2026-12-22): auth code exchange, OAuth state bound to the browser, session token
 * type, case-sensitive routing, upload errors, account health fields, Spotify call resilience.
 */
process.env.CRON_SECRET_KEY = 'cron-test-secret';
process.env.RATE_LIMIT_AUTH = '1000';

const mockPrisma = {
    user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), upsert: jest.fn() },
    cachedTopItems: { findUnique: jest.fn(), upsert: jest.fn() },
};
jest.mock('../src/utils/prismaClient', () => mockPrisma);

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const spotify = jest.requireActual('../src/services/spotifyService');
const mockedSpotify = require('../src/services/spotifyService');
const { validateImportRequest } = require('../src/utils/validation');

const CODE = 'a'.repeat(64);
const user = { id: 'u1', spotifyId: 's1', refreshToken: 'x', tokenVersion: 0, tokenFamily: 'f', product: 'premium' };
const session = () => jwt.sign({ userId: 'u1', tokenVersion: 0 }, process.env.JWT_SECRET);

beforeEach(() => jest.clearAllMocks());

describe('POST /auth/exchange', () => {
    it.each([[{ not: null }], [{ startsWith: '' }], [['a']], [1], ['short'], [undefined]])(
        'rejects code %j without querying the database', async (code) => {
            const res = await request(app).post('/auth/exchange').send({ code });
            expect(res.status).toBe(400);
            expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
            expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
        });

    it('exchanges a valid code once; losing a concurrent claim gives 401', async () => {
        mockPrisma.user.findUnique.mockResolvedValue({ ...user, authCode: CODE, authCodeExpiry: new Date(Date.now() + 30000) });
        mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

        const ok = await request(app).post('/auth/exchange').send({ code: CODE });
        expect(ok.status).toBe(200);
        expect(jwt.verify(ok.body.token, process.env.JWT_SECRET).userId).toBe('u1');

        const second = await request(app).post('/auth/exchange').send({ code: CODE });
        expect(second.status).toBe(401);
        expect(second.body.token).toBeUndefined();
    });
});

describe('OAuth login is bound to the browser', () => {
    async function start() {
        const res = await request(app).get('/auth/login');
        const cookie = res.headers['set-cookie'].find(c => c.startsWith('oauth_verifier='));
        const state = new URL(res.headers.location).searchParams.get('state');
        return { cookie, state };
    }

    it('keeps the verifier in an httpOnly cookie and passes it to Spotify on callback', async () => {
        const { cookie, state } = await start();
        expect(cookie).toMatch(/HttpOnly/);
        expect(cookie).toMatch(/SameSite=Lax/);
        mockedSpotify.exchangeCodeForTokens.mockResolvedValue({ accessToken: 'at', refreshToken: 'rt', expiresIn: 3600 });
        mockedSpotify.getUserProfile.mockResolvedValue({ spotifyId: 's1' });
        mockPrisma.user.upsert.mockResolvedValue(user);

        const res = await request(app).get('/auth/callback').query({ code: 'c', state }).set('Cookie', cookie.split(';')[0]);
        expect(res.headers.location).toMatch(/\/callback\?code=[a-f0-9]{64}$/);
        expect(mockedSpotify.exchangeCodeForTokens).toHaveBeenCalledWith('c', cookie.split(';')[0].split('=')[1]);
    });

    it('refuses a callback in a browser that did not start the login', async () => {
        const { state } = await start();
        const res = await request(app).get('/auth/callback').query({ code: 'c', state });
        expect(res.headers.location).toContain('/login?error=callback_failed');
        expect(mockedSpotify.exchangeCodeForTokens).not.toHaveBeenCalled();
    });
});

describe('requests', () => {
    it('a signed JWT without userId (OAuth state) is not a session', async () => {
        const state = jwt.sign({ challenge: 'x' }, process.env.JWT_SECRET);
        const res = await request(app).get('/auth/me').set('Authorization', `Bearer ${state}`);
        expect(res.status).toBe(401);
        expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('/auth/me returns the collection health used by the account page', async () => {
        const lastSyncAt = '2026-12-22T16:00:00.000Z';
        mockPrisma.user.findUnique.mockResolvedValue({ ...user, collectionEnabled: false, lastSyncAt, syncFailureCount: 2, lastGapDetectedAt: null });
        const res = await request(app).get('/auth/me').set('Authorization', `Bearer ${session()}`);
        expect(res.body.user).toMatchObject({ collectionEnabled: false, lastSyncAt, syncFailureCount: 2, lastGapDetectedAt: null });
        expect(res.body.user).not.toHaveProperty('refreshToken');
    });

    it('cron routes only answer on the exact path nginx blocks', async () => {
        expect((await request(app).get('/api/v1/cron/health')).status).toBe(200);
        expect((await request(app).get('/api/v1/CRON/health')).status).toBe(404);
    });

    it('cron endpoint rejects a wrong key', async () => {
        const res = await request(app).post('/api/v1/cron/cleanup').set('Authorization', 'Bearer nope');
        expect(res.status).toBe(401);
    });

    it('a non-JSON upload and an unexpected field are 400, not 500', async () => {
        mockPrisma.user.findUnique.mockResolvedValue(user);
        const post = (field, name, type) => request(app).post('/api/v1/import/file')
            .set('Authorization', `Bearer ${session()}`).attach(field, Buffer.from('x'), { filename: name, contentType: type });
        expect((await post('file', 'a.txt', 'text/plain')).status).toBe(400);
        expect((await post('other', 'a.json', 'application/json')).status).toBe(400);
    });

    it('import validation names the problem (zod 4 issues)', () => {
        const res = validateImportRequest({ files: 'nope' });
        expect(res.success).toBe(false);
        expect(res.error).toMatch(/^Validation error: /);
    });
});

describe('Spotify calls', () => {
    const fail = (statusCode, message = '') => Object.assign(new Error(message), { statusCode, name: 'WebapiError' });

    it('describeError never returns an empty reason', () => {
        expect(spotify.describeError(fail(502))).toBe('HTTP 502: WebapiError');
        expect(spotify.describeError(new Error('[object Object]'))).toBe('Error');
        expect(spotify.describeError(fail(500, 'a\nb'))).toBe('HTTP 500: a b');
        expect(spotify.describeError(undefined)).toBe('unknown error');
    });

    it('retries a transient 502 once and succeeds', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(-0.499); // ~2 ms backoff
        const call = jest.fn().mockRejectedValueOnce(fail(502)).mockResolvedValue('ok');
        await expect(spotify.withRateLimitHandling(call)).resolves.toBe('ok');
        expect(call).toHaveBeenCalledTimes(2);
        Math.random.mockRestore();
    });

    it('does not repeat a token request on 502 (refresh tokens rotate)', async () => {
        const call = jest.fn().mockRejectedValue(fail(502));
        await expect(spotify.withRateLimitHandling(call, 3, { retryStatuses: [503] })).rejects.toMatchObject({ statusCode: 502 });
        expect(call).toHaveBeenCalledTimes(1);
    });

    it('gives up on a call that hangs', async () => {
        await expect(spotify.withRateLimitHandling(() => new Promise(() => {}), 1, { timeoutMs: 20 }))
            .rejects.toMatchObject({ code: 'ECONNABORTED' });
    });

    it('failures separated by successes do not open the circuit breaker', async () => {
        for (let i = 0; i < 7; i++) {
            await spotify.withRateLimitHandling(async () => 'ok');
            await expect(spotify.withRateLimitHandling(jest.fn().mockRejectedValue(fail(500)), 1)).rejects.toMatchObject({ statusCode: 500 });
        }
        await expect(spotify.withRateLimitHandling(async () => 'ok')).resolves.toBe('ok');
    });

    it('a short top list (all Spotify has) is served from cache', async () => {
        mockPrisma.cachedTopItems.findUnique.mockResolvedValue({ updatedAt: new Date(), data: { items: [{ id: 1 }, { id: 2 }], total: 2 } });
        const res = await spotify.getTopArtists('t', 'u1', { limit: 50 });
        expect(res.fromCache).toBe(true);
        expect(res.body.items).toHaveLength(2);
    });

    it('top albums cache keeps every album, whatever limit came first', async () => {
        const tracks = { items: ['a', 'b', 'c'].map(id => ({ album: { id, name: id } })), total: 3 };
        mockPrisma.cachedTopItems.findUnique.mockImplementation(async ({ where }) =>
            (where.userId_type_term.type === 'tracks' ? { updatedAt: new Date(), data: tracks } : null));
        const res = await spotify.getTopAlbums('t', 'u1', { limit: 1 });
        expect(res.body.items).toHaveLength(1);
        expect(mockPrisma.cachedTopItems.upsert.mock.calls[0][0].create.data.items).toHaveLength(3);
    });
});

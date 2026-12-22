/**
 * Streaming history import: parsing with the real stream-json, untrusted input, totals.
 */
const mockPrisma = {
    import: { update: jest.fn() },
    streamingHistory: { createMany: jest.fn(async ({ data }) => ({ count: data.length })) },
    $executeRaw: jest.fn(async () => 1),
};
jest.mock('../src/utils/prismaClient', () => mockPrisma);

const { processStreamingHistory, _internal } = require('../src/services/importService');

const play = (over = {}) => ({
    ts: '2024-05-01T10:00:00Z', ms_played: 180000,
    master_metadata_track_name: 'T', master_metadata_album_artist_name: 'A',
    master_metadata_album_album_name: 'Al', spotify_track_uri: 'spotify:track:1', ...over,
});
const run = (data) => processStreamingHistory(Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)), 'u1', 'i1');
const rows = () => mockPrisma.streamingHistory.createMany.mock.calls.flatMap(([a]) => a.data);

beforeEach(() => jest.clearAllMocks());

it('imports both export formats and skips short plays and podcasts', async () => {
    const res = await run([
        play(),
        { endTime: '2024-01-02 23:30', artistName: 'B', trackName: 'U', msPlayed: 60000 },
        play({ ms_played: 1000 }),
        play({ master_metadata_track_name: null }),
    ]);
    expect(res).toMatchObject({ totalEntries: 4, processed: 2, imported: 2, skipped: 2, errors: 0, uniqueTracks: 2 });
    expect(rows()[1].playedAt.toISOString()).toBe('2024-01-02T23:30:00.000Z'); // endTime is UTC
    expect(rows()[1].spotifyUri).toBeNull();
});

it('writes totals to the real table, derived from stored rows', async () => {
    await run([play()]);
    const sql = mockPrisma.$executeRaw.mock.calls[0][0].join('?');
    expect(sql).toContain('INSERT INTO "aggregated_stats"');
    expect(sql).toContain('"playCount" = EXCLUDED."playCount"');
});

it('one bad entry does not lose the batch', async () => {
    const res = await run([
        null, 5, 'x', [], play({ ts: 'garbage' }), play({ ts: undefined }), play({ ms_played: 'abc' }),
        play({ ms_played: 1e12 }), play({ master_metadata_track_name: { a: 1 } }),
        play({ master_metadata_track_name: 'N\0ul' }),
    ]);
    expect(res).toMatchObject({ totalEntries: 10, imported: 1, skipped: 9 });
    expect(rows()[0].trackName).toBe('Nul');
});

it.each([['[{"a":1},{bad]'], ['{"a":1}'], ['[{"a":1}'], ['']])('rejects %j cleanly', async (data) => {
    await expect(run(data)).rejects.toThrow('Invalid JSON format');
    expect(mockPrisma.streamingHistory.createMany).not.toHaveBeenCalled();
});

it('a __proto__ key does not pollute Object.prototype', async () => {
    await run('[{"__proto__":{"polluted":true},"trackName":"T","artistName":"A","msPlayed":60000,"endTime":"2024-01-01 00:00"}]');
    expect({}.polluted).toBeUndefined();
});

it('parsePlayedAt refuses non-dates', () => {
    for (const v of [null, 5, {}, '', '9999-01-01T00:00:00Z']) expect(_internal.parsePlayedAt(v)).toBeNull();
});

describe('through the HTTP routes', () => {
    const request = require('supertest');
    const jwt = require('jsonwebtoken');
    const app = require('../src/app');
    const auth = () => `Bearer ${jwt.sign({ userId: 'u1', tokenVersion: 0 }, process.env.JWT_SECRET)}`;

    beforeEach(() => {
        mockPrisma.user = { findUnique: jest.fn(async () => ({ id: 'u1', spotifyId: 's1', refreshToken: 'x', tokenVersion: 0 })) };
        mockPrisma.import.create = jest.fn(async () => ({ id: 'i1' }));
    });

    it.each([
        ['file', (r) => r.post('/api/v1/import/file').set('Authorization', auth())
            .attach('file', Buffer.from(JSON.stringify([play()])), { filename: 'a.json', contentType: 'application/json' })],
        ['JSON body', (r) => r.post('/api/v1/import/upload').set('Authorization', auth()).send({ files: [play()] })],
    ])('%s upload stores the plays', async (_name, send) => {
        const res = await send(request(app));
        expect(res.status).toBeLessThan(300);
        expect(rows()).toEqual([expect.objectContaining({ userId: 'u1', trackName: 'T', artistName: 'A' })]);
    });
});

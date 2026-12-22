/**
 * Import Service
 * Handles Spotify extended streaming history import with streaming parser
 *
 * PERF-002: Uses stream-json for memory-efficient parsing of large files (50MB+)
 * All-time totals (aggregated_stats) are derived from the stored rows
 */
const prisma = require('../utils/prismaClient');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

// Batch size for database operations
const BATCH_SIZE = 1000;

// Entries kept in memory per file (a 12 MB Spotify export file has ~16k). Bounds the memory a
// 50 MB file of tiny entries can take in a 512 MB container.
const MAX_ENTRIES = 200000;
const PARSE_CHUNK = 64 * 1024;
const MAX_MS_PLAYED = 24 * 60 * 60 * 1000;

/** The upload in small chunks, so parsing yields to other requests */
function* chunks(buffer) {
    for (let i = 0; i < buffer.length; i += PARSE_CHUNK) yield buffer.subarray(i, i + PARSE_CHUNK);
}

/** Trimmed, length-limited string or null (uploads are untrusted: any JSON type can be here) */
function text(value, max = 500) {
    if (typeof value !== 'string') return null;
    // PostgreSQL text cannot hold NUL
    return value.replaceAll('\0', '').trim().slice(0, max) || null;
}

/**
 * End-of-playback time. "ts" is ISO with a zone; "endTime" from the short export is
 * "YYYY-MM-DD HH:MM" in UTC (without the Z it would be read as local time).
 */
function parsePlayedAt(value) {
    if (typeof value !== 'string') return null;
    const short = value.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/);
    const date = new Date(short ? `${short[1]}T${short[2]}Z` : value);
    const year = date.getUTCFullYear(); // NaN for an invalid date
    return year >= 2000 && year <= 2100 ? date : null;
}

/** One export entry -> StreamingHistory row, or null when it is not a countable play */
function toHistoryRow(entry, userId) {
    if (!entry || typeof entry !== 'object') return null;
    const trackName = text(entry.master_metadata_track_name || entry.trackName);
    const artistName = text(entry.master_metadata_album_artist_name || entry.artistName);
    const msPlayed = Math.round(Number(entry.ms_played ?? entry.msPlayed ?? 0));
    const playedAt = parsePlayedAt(entry.ts || entry.playedAt || entry.endTime);
    if (!trackName || !artistName || !playedAt) return null;
    if (!(msPlayed >= 30000 && msPlayed <= MAX_MS_PLAYED)) return null;

    const uri = text(entry.spotify_track_uri || entry.spotifyUri, 100);
    return {
        userId, trackName, artistName,
        albumName: text(entry.master_metadata_album_album_name || entry.albumName),
        spotifyUri: uri?.startsWith('spotify:') ? uri : null,
        msPlayed, playedAt,
        platform: text(entry.platform, 100),
        country: text(entry.conn_country, 10)
    };
}

/**
 * Rebuild the user's all-time totals from the imported plays. Computed from the stored
 * (deduplicated) rows, so importing the same file twice does not double the counts.
 */
function rebuildAggregatedStats(userId) {
    return prisma.$executeRaw`
        INSERT INTO "aggregated_stats"
            ("id", "userId", "trackUri", "artistName", "trackName", "albumName",
             "playCount", "totalMsPlayed", "firstPlayed", "lastPlayed")
        SELECT gen_random_uuid()::text, "userId", "uri", MAX("artistName"), MAX("trackName"), MAX("albumName"),
               COUNT(*)::int, SUM("msPlayed")::bigint, MIN("playedAt"), MAX("playedAt")
        FROM (
            SELECT *, COALESCE("spotifyUri", 'local:' || "artistName" || ':' || "trackName") AS "uri"
            FROM "StreamingHistory"
            WHERE "userId" = ${userId} AND "source" = 'IMPORT'
        ) h
        GROUP BY "userId", "uri"
        ON CONFLICT ("userId", "trackUri") DO UPDATE SET
            "playCount" = EXCLUDED."playCount",
            "totalMsPlayed" = EXCLUDED."totalMsPlayed",
            "firstPlayed" = EXCLUDED."firstPlayed",
            "lastPlayed" = EXCLUDED."lastPlayed"
    `;
}

/**
 * Parse streaming history entries from buffer/string
 * Memory-efficient parsing with chunked processing
 *
 * @param {Buffer|string} data - JSON data
 * @param {string} userId - User ID
 * @param {string} importId - Import record ID
 * @returns {Promise<Object>} Import results
 */
async function processStreamingHistory(data, userId, importId) {
    const startTime = Date.now();

    // Update import status to processing
    await prisma.import.update({
        where: { id: importId },
        data: {
            status: 'PROCESSING',
            startedAt: new Date()
        }
    });

    // ============================================
    // STEP 1: Stream-parse (PERF-002)
    // JSON.parse of a 50 MB file would block the event loop; stream-json hands over one entry
    // at a time.
    // ============================================
    const streamingBatch = [];
    const uniqueTracks = new Set();
    let skipped = 0;
    let errors = 0;
    let totalEntries = 0;

    // stream-json 3 is ESM only
    const { default: streamArray } = await import('stream-json/streamers/stream-array.js');
    const input = Buffer.isBuffer(data) ? data : Buffer.from(data);

    try {
        await pipeline(
            Readable.from(chunks(input)),
            streamArray.withParserAsStream(),
            async (entries) => {
                for await (const { value } of entries) {
                    if (++totalEntries > MAX_ENTRIES) {
                        throw new Error(`too many entries (max ${MAX_ENTRIES} per file)`);
                    }
                    const row = toHistoryRow(value, userId);
                    if (!row) { skipped++; continue; }
                    streamingBatch.push(row);
                    uniqueTracks.add(row.spotifyUri || `local:${row.artistName}:${row.trackName}`);
                }
            }
        );
    } catch (err) {
        throw new Error('Invalid JSON format: ' + err.message);
    }
    const processed = streamingBatch.length;

    // Update total count now that streaming is done
    await prisma.import.update({
        where: { id: importId },
        data: { totalTracks: totalEntries }
    });

    // ============================================
    // STEP 2: Insert streaming history (with dedup)
    // ============================================
    let historyImported = 0;
    let duplicates = 0;

    for (let i = 0; i < streamingBatch.length; i += BATCH_SIZE) {
        const batch = streamingBatch.slice(i, i + BATCH_SIZE);

        try {
            const result = await prisma.streamingHistory.createMany({
                data: batch,
                skipDuplicates: true
            });
            historyImported += result.count;
            duplicates += batch.length - result.count;
        } catch (err) {
            console.error('Streaming history batch error:', err.message);
            errors += batch.length;
        }
    }

    // ============================================
    // STEP 3: All-time totals (bulk)
    // ============================================
    let aggregatedUpserted = 0;
    if (historyImported > 0) {
        try {
            aggregatedUpserted = await rebuildAggregatedStats(userId);
        } catch (err) {
            console.error('Aggregated stats rebuild error:', err.message);
            errors++;
        }
    }

    // ============================================
    // STEP 4: Update import record
    // ============================================
    const duration = Date.now() - startTime;

    await prisma.import.update({
        where: { id: importId },
        data: {
            status: 'COMPLETED',
            completedAt: new Date(),
            imported: historyImported,
            skipped,
            duplicates,
            errors
        }
    });

    return {
        success: true,
        totalEntries,
        processed,
        imported: historyImported,
        skipped,
        duplicates,
        errors,
        uniqueTracks: uniqueTracks.size,
        aggregatedStats: aggregatedUpserted,
        durationMs: duration
    };
}

/**
 * Get import statistics for a user
 */
async function getImportStats(userId) {
    const imports = await prisma.import.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 10
    });

    const totals = await prisma.import.aggregate({
        where: { userId, status: 'COMPLETED' },
        _sum: {
            imported: true,
            skipped: true,
            duplicates: true
        },
        _count: { id: true }
    });

    const aggregatedTotals = await prisma.aggregatedStats.aggregate({
        where: { userId },
        _sum: { playCount: true, totalMsPlayed: true },
        _count: { trackUri: true }
    });

    return {
        recentImports: imports,
        totals: {
            totalImports: totals._count.id,
            totalTracksImported: totals._sum.imported || 0,
            totalSkipped: totals._sum.skipped || 0,
            totalDuplicates: totals._sum.duplicates || 0
        },
        aggregated: {
            uniqueTracks: aggregatedTotals._count.trackUri,
            totalPlays: aggregatedTotals._sum.playCount || 0,
            totalMsPlayed: Number(aggregatedTotals._sum.totalMsPlayed || 0)
        }
    };
}

/**
 * Get all-time top tracks from aggregated stats
 */
async function getAllTimeTopTracks(userId, limit = 20) {
    return prisma.aggregatedStats.findMany({
        where: { userId },
        orderBy: { playCount: 'desc' },
        take: limit
    });
}

/**
 * Get all-time top artists from aggregated stats
 */
async function getAllTimeTopArtists(userId, limit = 20) {
    const result = await prisma.aggregatedStats.groupBy({
        by: ['artistName'],
        where: { userId },
        _sum: { playCount: true, totalMsPlayed: true },
        _count: { trackUri: true },
        orderBy: { _sum: { playCount: 'desc' } },
        take: limit
    });

    return result.map((artist, index) => ({
        rank: index + 1,
        name: artist.artistName,
        playCount: artist._sum.playCount,
        totalMsPlayed: Number(artist._sum.totalMsPlayed),
        uniqueTracks: artist._count.trackUri
    }));
}

module.exports = {
    processStreamingHistory,
    getImportStats,
    getAllTimeTopTracks,
    getAllTimeTopArtists,
    _internal: { parsePlayedAt, toHistoryRow }
};

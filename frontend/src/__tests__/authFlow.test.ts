/**
 * Auth flow of the API client with real axios (only the network adapter is faked).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { api, authAPI } from '@/lib/api';

type Handler = (c: InternalAxiosRequestConfig) => { status: number; data?: unknown };

function serve(handler: Handler) {
    api.defaults.adapter = async (config) => {
        const { status, data = {} } = handler(config);
        const response = { status, data, statusText: '', headers: {}, config };
        if (status >= 400) throw new AxiosError('failed', undefined, config, null, response);
        return response;
    };
}

describe('auth flow', () => {
    beforeEach(() => {
        localStorage.clear();
        localStorage.setItem('spotify_jwt', 'tok');
    });

    it('requests queued behind a refresh finish when the token is still valid', async () => {
        const seen: Record<string, number> = {};
        serve(({ url = '' }) => {
            seen[url] = (seen[url] ?? 0) + 1;
            if (url === '/auth/refresh') return { status: 200, data: { message: 'Token is still valid' } };
            return seen[url] === 1 ? { status: 401 } : { status: 200, data: { url } };
        });
        const results = await Promise.all([api.get('/a'), api.get('/b'), api.get('/c')]);
        expect(results.map(r => r.data.url)).toEqual(['/a', '/b', '/c']);
        expect(seen['/auth/refresh']).toBe(1);
    });

    it.each([
        ['logout', () => authAPI.logout()],
        ['disconnect', () => authAPI.disconnect()],
        ['deleteAccount', () => authAPI.deleteAccount()],
    ])('%s is sent with the token, which is removed afterwards', async (_name, call) => {
        let authorization: unknown;
        serve((config) => { authorization = config.headers.Authorization; return { status: 200 }; });
        await call();
        expect(authorization).toBe('Bearer tok');
        expect(localStorage.getItem('spotify_jwt')).toBeNull();
    });

    it('a failed account deletion keeps the session', async () => {
        serve(() => ({ status: 500 }));
        await expect(authAPI.deleteAccount()).rejects.toBeTruthy();
        expect(localStorage.getItem('spotify_jwt')).toBe('tok');
    });
});

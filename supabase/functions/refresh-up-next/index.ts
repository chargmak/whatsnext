// refresh-up-next
//
// Writes each user's "Up Next" list (the next aired, unwatched episode of every
// TV show in their watchlist) into the `up_next` table, so readers that can't
// run the app's own logic, such as a home-screen widget, can show it.
//
// It mirrors getNextUnwatchedEpisode (src/services/tmdb.js) and the ordering in
// src/hooks/useUpNext.js: walk the seasons in order (specials skipped), stop at
// the first episode that hasn't aired yet, and return the first aired episode
// the user hasn't ticked. Shows are ordered most recently watched first, then
// started shows with no timestamp, then shows never started, by title.
//
// Two callers:
//   - the scheduled job, with `Authorization: Bearer <CRON_SECRET>`: every user
//     with a TV show in their watchlist;
//   - the app, with the signed-in user's own access token: that user only, so
//     the list catches up right after they tick an episode.
//
// Env: CRON_SECRET, TMDB_API_KEY. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
// are injected automatically. Deploy with JWT verification disabled (see
// config.toml); the function checks both kinds of caller itself.

import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { airInstant, releaseRuleForShow, type ReleaseRule } from '../_shared/air-time.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const CRON_SECRET = Deno.env.get('CRON_SECRET');
const TMDB_API_KEY = Deno.env.get('TMDB_API_KEY');

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...CORS },
    });

interface TmdbEpisode {
    air_date?: string | null;
    episode_number?: number;
    name?: string;
    still_path?: string | null;
}

interface TmdbSeasonSummary {
    season_number: number;
    episode_count: number;
}

interface TmdbShow {
    name?: string;
    poster_path?: string | null;
    networks?: { name?: string }[];
    origin_country?: string[];
    seasons?: TmdbSeasonSummary[];
}

const tmdb = async <T>(path: string): Promise<T | null> => {
    const qs = new URLSearchParams({ api_key: TMDB_API_KEY ?? '', language: 'en-US' });
    const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`);
    if (!res.ok) return null;
    return res.json();
};

// One run looks each show and season up at most once, however many users
// track it.
const showCache = new Map<number, Promise<{ show: TmdbShow; rule: ReleaseRule } | null>>();
const seasonCache = new Map<string, Promise<TmdbEpisode[]>>();

const getShow = (tvId: number) => {
    if (!showCache.has(tvId)) {
        showCache.set(tvId, tmdb<TmdbShow>(`/tv/${tvId}`).then((show) => show && {
            show,
            rule: releaseRuleForShow((show.networks ?? []).map((n) => n?.name), show.origin_country?.[0] ?? null),
        }));
    }
    return showCache.get(tvId)!;
};

const getSeason = (tvId: number, season: number) => {
    const key = `${tvId}:${season}`;
    if (!seasonCache.has(key)) {
        seasonCache.set(key, tmdb<{ episodes?: TmdbEpisode[] }>(`/tv/${tvId}/season/${season}`)
            .then((data) => data?.episodes ?? []));
    }
    return seasonCache.get(key)!;
};

type WatchedByShow = Map<number, Map<number, Set<number>>>; // tv -> season -> episodes

const nextEpisode = async (tvId: number, watched: Map<number, Set<number>> | undefined, now: Date) => {
    const found = await getShow(tvId);
    if (!found) return null;
    const { show, rule } = found;
    const seasons = (show.seasons ?? [])
        .filter((s) => s.season_number !== 0 && s.episode_count > 0)
        .sort((a, b) => a.season_number - b.season_number);

    for (const season of seasons) {
        const seen = watched?.get(season.season_number) ?? new Set<number>();
        if (seen.size >= season.episode_count) continue;
        for (const ep of await getSeason(tvId, season.season_number)) {
            const aired = airInstant(ep.air_date ?? undefined, rule);
            // Episodes air in order: nothing past an unaired one is out yet.
            if (!aired || aired > now) return null;
            if (ep.episode_number == null || seen.has(ep.episode_number)) continue;
            return {
                show_title: show.name ?? '',
                season_number: season.season_number,
                episode_number: ep.episode_number,
                episode_name: ep.name ?? null,
                aired_at: aired.toISOString(),
                air_estimated: rule.estimated,
                poster_path: show.poster_path ?? null,
                still_path: ep.still_path ?? null,
            };
        }
    }
    return null;
};

// PostgREST caps a response at 1,000 rows, so read in pages.
const fetchAll = async <T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) => {
    const rows: T[] = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await build(from, from + 999);
        if (error) throw new Error(error.message);
        rows.push(...(data ?? []));
        if (!data || data.length < 1000) return rows;
    }
};

const refreshUser = async (supabase: SupabaseClient, userId: string, now: Date) => {
    const shows = await fetchAll<{ movie_id: number; title: string }>((from, to) => supabase
        .from('watchlists')
        .select('movie_id, title')
        .eq('user_id', userId)
        .eq('media_type', 'tv')
        .order('movie_id')
        .range(from, to));

    const episodes = await fetchAll<{ tv_id: number; season_number: number; episode_number: number; watched_at: string | null }>(
        (from, to) => supabase
            .from('watched_episodes')
            .select('tv_id, season_number, episode_number, watched_at')
            .eq('user_id', userId)
            .order('id')
            .range(from, to));

    const watched: WatchedByShow = new Map();
    const lastWatched = new Map<number, number>();
    for (const row of episodes) {
        const seasons = watched.get(row.tv_id) ?? new Map<number, Set<number>>();
        const set = seasons.get(row.season_number) ?? new Set<number>();
        set.add(row.episode_number);
        seasons.set(row.season_number, set);
        watched.set(row.tv_id, seasons);
        const at = row.watched_at ? Date.parse(row.watched_at) : NaN;
        if (!Number.isNaN(at) && at > (lastWatched.get(row.tv_id) ?? 0)) lastWatched.set(row.tv_id, at);
    }

    const resolved = await Promise.all(shows.map(async (s) => ({
        tvId: s.movie_id,
        title: s.title,
        started: Boolean(watched.get(s.movie_id)?.size),
        lastWatchedAt: lastWatched.get(s.movie_id) ?? null,
        next: await nextEpisode(s.movie_id, watched.get(s.movie_id), now).catch(() => null),
    })));

    // Same order as useUpNext's byRecency.
    const rank = (e: typeof resolved[number]) => (e.lastWatchedAt ? 0 : e.started ? 1 : 2);
    const rows = resolved
        .filter((e) => e.next)
        .sort((a, b) => rank(a) - rank(b)
            || ((a.lastWatchedAt && b.lastWatchedAt) ? b.lastWatchedAt - a.lastWatchedAt : 0)
            || (a.next!.show_title || a.title).localeCompare(b.next!.show_title || b.title))
        .map((e, position) => ({
            user_id: userId,
            tv_id: e.tvId,
            position,
            ...e.next!,
            show_title: e.next!.show_title || e.title,
            last_watched_at: e.lastWatchedAt ? new Date(e.lastWatchedAt).toISOString() : null,
            refreshed_at: now.toISOString(),
        }));

    // Replace the user's list: write the new rows, then drop whatever this run
    // didn't produce (shows caught up on or removed from the watchlist).
    if (rows.length) {
        const { error } = await supabase.from('up_next').upsert(rows, { onConflict: 'user_id,tv_id' });
        if (error) throw new Error(error.message);
    }
    const keep = rows.map((r) => r.tv_id);
    let stale = supabase.from('up_next').delete().eq('user_id', userId);
    if (keep.length) stale = stale.not('tv_id', 'in', `(${keep.join(',')})`);
    const { error: delErr } = await stale;
    if (delErr) throw new Error(delErr.message);

    return rows.length;
};

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

    if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
        return json({ error: 'Server missing Supabase configuration.' }, 500);
    }
    if (!TMDB_API_KEY) {
        return json({ error: 'Server missing TMDB_API_KEY.' }, 500);
    }

    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const now = new Date();

    // The scheduled job: everyone who tracks a series.
    if (CRON_SECRET && token === CRON_SECRET) {
        const rows = await fetchAll<{ user_id: string }>((from, to) => supabase
            .from('watchlists')
            .select('user_id')
            .eq('media_type', 'tv')
            .order('id')
            .range(from, to));
        const userIds = [...new Set(rows.map((r) => r.user_id))];
        let shows = 0;
        let failed = 0;
        for (const userId of userIds) {
            try {
                shows += await refreshUser(supabase, userId, now);
            } catch (err) {
                failed += 1;
                console.error(`up next refresh failed for user ${userId}:`, String(err));
            }
        }
        return json({ ok: true, users: userIds.length, shows, failed });
    }

    // The app: the signed-in user only.
    const { data: auth, error: authErr } = token ? await supabase.auth.getUser(token) : { data: null, error: true };
    if (authErr || !auth?.user) return json({ error: 'Unauthorized' }, 401);
    try {
        const shows = await refreshUser(supabase, auth.user.id, now);
        return json({ ok: true, users: 1, shows });
    } catch (err) {
        return json({ error: String(err) }, 500);
    }
});

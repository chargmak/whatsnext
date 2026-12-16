-- Up Next snapshot, for readers that can't run the app's own logic.
--
-- The app works out "up next" (the next aired, unwatched episode of every
-- tracked series) in the browser, from TMDB. A home-screen widget can neither
-- sign in nor call TMDB, so the `refresh-up-next` edge function writes the
-- same list here: one row per show, ordered by `position` (most recently
-- watched show first, as in the Library). It runs on a schedule for everyone,
-- and the app asks it to refresh the signed-in user right after an episode or
-- the watchlist changes.
--
-- Only the service-role edge function writes here (it bypasses RLS); users
-- may read their own rows.

create table if not exists public.up_next (
  user_id uuid not null references auth.users(id) on delete cascade,
  tv_id integer not null,
  position integer not null,
  show_title text not null,
  season_number integer not null,
  episode_number integer not null,
  episode_name text,
  aired_at timestamptz,
  air_estimated boolean not null default false,
  poster_path text,
  still_path text,
  last_watched_at timestamptz,
  refreshed_at timestamptz not null default now(),
  primary key (user_id, tv_id)
);

create index if not exists up_next_user_position_idx on public.up_next (user_id, position);

alter table public.up_next enable row level security;

drop policy if exists "Users can view their own up next." on public.up_next;
create policy "Users can view their own up next."
  on public.up_next for select
  using (auth.uid() = user_id);

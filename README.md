# farmer-agent

This is an [eve](https://eve.dev) agent bootstrapped with [`eve init`](https://eve.dev/docs/reference/cli#eve-init).

## Getting started

First, run the development server:

```bash
eve dev
```

The development TUI opens an interactive session where you can send messages to your agent.

Start by editing `agent/instructions.md` to define the agent's identity, purpose, tone, and response guidelines. Configure its model and runtime behavior in `agent/agent.ts`.

Add capabilities under `agent/`, including tools, connections, channels, skills, subagents, and schedules. eve reloads your changes as you work.

## Prompt and memory

Every turn is rebuilt from scratch, so the model sees only these parts, in order:

1. `agent/instructions.md` as the system prompt.
2. The farmer's saved details (name, village, crop, land area, last irrigated
   date) and the current onboarding step, recalled from `.eve/memory.db`.
3. A block of recent conversation, once onboarding is complete: up to the last
   6 turns from the past 7 days, trimmed to 250 characters per farmer message and
   350 per reply. The whole block is capped at 1,800 characters, so older turns
   drop out first when the replies are long.
4. The farmer's newest message.

The WhatsApp bridge clears eve's session history before every plain message, and
memory recall re-injects parts 2 and 3. The prompt therefore stays bounded and
does not grow with the conversation. `/reset` deletes the stored turns and
profile and rotates the thread ID; `/new` ends the session but keeps them.

## Weather tools and data sources

Two tools live under `agent/tools/`, and both resolve the village through the
shared helper `agent/lib/geocode.ts`:

- `get_coordinates` — village name to coordinates.
- `get_precipitation_probability` — rain probability and rain amount for the next
  3 days, plus the age of the forecast.

Set a descriptive Nominatim User-Agent before starting the agent:

```bash
NOMINATIM_USER_AGENT="KisanSaathi/1.0 (you@yourdomain.in)"
```

Use a real contact address: OpenStreetMap returns HTTP 403 for `example.com`
and `example.org` User-Agents. The helper sends at most one Nominatim request per
second and caches results on disk in `.eve/cache/geocode/` (30 days). Results
outside India are rejected, and the tools return `ambiguous` or `not_found`
instead of guessing coordinates.

`get_nearest_district` sends a User-Agent on its OSRM requests, read from
`OSRM_USER_AGENT` and falling back to `NOMINATIM_USER_AGENT` when unset. When
called with `candidate_districts`, it checks only those districts, rate-limits
OSRM to one request per second, and returns `distance_method` plus
`skipped_candidates`.

The irrigation skill (`agent/skills/irrigation`) uses
`get_precipitation_probability` for every watering question.

### Pinned forecast model

`get_precipitation_probability` pins **`ecmwf_ifs025`** (ECMWF IFS 0.25° global
model, available for India) with Open-Meteo's `models=` parameter because it
provides `precipitation_probability` and has 3-hourly native steps interpolated
to hourly. If that model returns null probability values for a location, the tool
tries **`gfs_global`** (NOAA GFS 0.25°). It never invents a probability.

Forecast age comes from the model metadata JSON at
`https://api.open-meteo.com/data/<model>/static/meta.json`:

- `forecast_issued_at` is `last_run_availability_time` — when the run became
  available on the API.
- `forecast_initialised_at` is `last_run_initialisation_time` — the model's
  reference/initialisation time.

Both are returned as Asia/Kolkata ISO strings (`+05:30`). If the metadata call
fails, `forecast_issued_at` is `null` and the result includes a note.

Attribution: geocoding data © OpenStreetMap contributors. Weather data by
Open-Meteo.com (CC BY 4.0).

## Tests

```bash
npm test
```

Tests use Vitest and mock `fetch`; they never call Nominatim or Open-Meteo.

## Learn more

To learn more about eve, explore these resources:

- [eve documentation](https://eve.dev/docs) — learn about eve's features and authoring APIs.
- [eve on GitHub](https://github.com/vercel/eve) — view the source and contribute.

## Deploy on Vercel

Deploy your agent to [Vercel](https://vercel.com) from the project root:

```bash
eve deploy
```

`eve deploy` links a Vercel project if needed and deploys the agent to production. See the [eve deployment documentation](https://eve.dev/docs/guides/deployment/vercel) for authentication, environment variables, and deployment options.

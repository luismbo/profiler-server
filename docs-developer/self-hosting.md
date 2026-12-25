# Self-hosting

With `SELF_HOSTED=true` the server doesn't use Google Cloud Storage nor Bitly.
Instead it:

- stores profiles in the directory `STORAGE_PATH`, and serves them at
  `GET /profile/:profileToken`,
- keeps track of users, profiles and views in the PostgreSQL database at
  `DATABASE_URL`,
- requires users to be in one of the allowed groups or the `ADMIN_GROUPS`,
- deletes the profiles that nobody viewed for some time, unless they're kept,
- limits the space taken by the profiles of each user to a quota. Uploads
  that don't fit get a 507 error.

`ALLOWED_GROUPS` (separated by commas, like `ADMIN_GROUPS`), `DEFAULT_QUOTA_MB`
(5120 by default, 0 means unlimited) and `EXPIRY_DAYS` (180 by default, 0 means
never) are only the initial settings of a new database. Administrators change
them with the API afterwards.

These endpoints are for the management page:

- `GET /me` describes the user and their usage.
- `GET /my-profiles` lists the user's profiles. Its optional parameters are
  `sort` (`created`, `size`, `views`, `viewed`, `expires` or `name`), `order`
  (`asc` or `desc`), `search`, `limit` and `offset`.
- `PATCH /profile/:profileToken` with `{"isKept": true}` prevents a profile from
  expiring.
- `/admin/*` is for administrators only. See `src/self-hosted/admin-routes.ts`.

It trusts the `X-Forwarded-User`, `X-Forwarded-Preferred-Username`,
`X-Forwarded-Email` and `X-Forwarded-Groups` headers, so **it must only be
reachable through an authenticating proxy** such as oauth2-proxy.

The Kubernetes manifests are in the `deploy` directory of the profiler
repository.

## Running the tests

The tests for this mode need a PostgreSQL database, **whose contents they
erase**. They're skipped without it.

```
TEST_DATABASE_URL=postgres://postgres:test@localhost/postgres yarn test
```

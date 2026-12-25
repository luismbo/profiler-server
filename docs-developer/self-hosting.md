# Self-hosting

With `SELF_HOSTED=true` the server doesn't use Google Cloud Storage nor Bitly.
Instead it:

- stores profiles in the directory `STORAGE_PATH`, and serves them at
  `GET /profile/:profileToken`,
- keeps track of users, profiles and views in the PostgreSQL database at
  `DATABASE_URL`,
- requires users to be in one of the allowed groups or the `ADMIN_GROUPS`,
- keeps deleted profiles in the trash for 7 days,
- deletes the profiles that nobody viewed for some time, unless they're kept,
- limits the space taken by the profiles of each user to a quota, including the
  trash. Uploads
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
- `GET /trash` lists the user's deleted profiles, with the same parameters.
  `POST /trash/:profileToken/restore` restores one, `DELETE /trash/:profileToken`
  deletes it for good, and `DELETE /trash` does so with all of them.
- `/access-tokens` lists (`GET`), creates (`POST`) and revokes
  (`DELETE /access-tokens/:id`) the user's access tokens.
- `/admin/*` is for administrators only. See `src/self-hosted/admin-routes.ts`.

It trusts the `X-Forwarded-User`, `X-Forwarded-Preferred-Username`,
`X-Forwarded-Email` and `X-Forwarded-Groups` headers, so **it must only be
reachable through an authenticating proxy** such as oauth2-proxy.

Scripts can use an access token in an `Authorization: Bearer` header instead.
The proxy must let these requests through without a session, but **has to remove
the `X-Forwarded-*` headers above from them**. These tokens allow uploading, and
with the `full` scope also reading profiles, and listing and deleting the user's
own. They never give access to `/admin`. They stop working when their owner
doesn't log in for 90 days, as that's when we learn about groups.

When less than `LOW_DISK_PERCENT` (10 by default, 0 to disable) of the storage
is free, the server logs a warning every day. If `ALERT_WEBHOOK_URL` is set, it
also posts `{"text": "..."}` there. `PUBLIC_URL` is used for the link in it.

The Kubernetes manifests are in the `deploy` directory of the profiler
repository.

## Running the tests

The tests for this mode need a PostgreSQL database, **whose contents they
erase**. They're skipped without it.

```
TEST_DATABASE_URL=postgres://postgres:test@localhost/postgres yarn test
```

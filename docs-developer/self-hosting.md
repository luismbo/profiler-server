# Self-hosting

With `SELF_HOSTED=true` the server doesn't use Google Cloud Storage nor Bitly.
Instead it:

- stores profiles in the directory `STORAGE_PATH`, and serves them at
  `GET /profile/:profileToken`,
- keeps track of users, profiles and views in the PostgreSQL database at
  `DATABASE_URL`,
- requires users to be in one of the `ALLOWED_GROUPS` or `ADMIN_GROUPS`, which
  are lists separated by commas,
- limits the space taken by the profiles of each user to `DEFAULT_QUOTA_MB`
  megabytes. The default is 5120, and 0 means unlimited. Uploads that don't fit
  get a 507 error.

These endpoints are for the management page:

- `GET /me` describes the user and their usage.
- `GET /my-profiles` lists the user's profiles. Its optional parameters are
  `sort` (`created`, `size`, `views`, `viewed` or `name`), `order` (`asc` or
  `desc`), `search`, `limit` and `offset`.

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

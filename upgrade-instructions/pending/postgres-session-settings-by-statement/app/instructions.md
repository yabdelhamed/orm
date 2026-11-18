---
changes:
  - id: postgres-pg-factories-removed
    summary: |
      `createPgPool` and `createPgClient` are removed from `@prisma/orm-target-postgres/driver/runtime`. They made a `pg.Pool` or `pg.Client` that sent the PostgreSQL target's session settings as startup options; the driver now sets the settings with a statement on every connection, so a plain `pg.Pool` or `pg.Client` gets them too. The detection matches sources that name either function.
    detection:
      glob: "**/*.{ts,mts,cts,tsx,js,mjs,cjs}"
      matches:
        - '(?<![\w$])createPg(Pool|Client)(?![\w$])'
  - id: postgres-session-settings-after-reset-all
    summary: |
      The PostgreSQL driver no longer sends `DateStyle=ISO` and `lc_monetary=C` as startup options. It sets them with a statement on every connection before first use and after a held connection is released. A `RESET ALL` or `DISCARD ALL` on a held connection now returns those settings to the server's defaults until the connection is released. The detection matches sources that run either.
    detection:
      glob: "**/*.{ts,mts,cts,tsx,js,mjs,cjs,sql}"
      matches:
        - '[Rr][Ee][Ss][Ee][Tt]\s+[Aa][Ll][Ll](?![\w$])'
        - '[Dd][Ii][Ss][Cc][Aa][Rr][Dd]\s+[Aa][Ll][Ll](?![\w$])'
---

# The PostgreSQL driver sets its session settings with a statement

## `createPgPool` and `createPgClient` are removed

In every file the first detection matches, replace `createPgPool(config, sessionSettings)` with `new Pool(config)` and `createPgClient(config, sessionSettings)` with `new Client(config)`, importing `Pool` and `Client` from `pg`, and drop the second argument. Remove `createPgPool` and `createPgClient` from the import of `@prisma/orm-target-postgres/driver/runtime`, and the whole import if nothing else is left in it. Pass the pool or client to Prisma as before; the driver sets the session settings on its connections.

## `RESET ALL` or `DISCARD ALL` on a held connection

The driver used to start each connection it opened with `DateStyle=ISO` and `lc_monetary=C` as startup options, which a `RESET ALL` or `DISCARD ALL` keeps. It now sets them with a statement, which either undoes. The driver sets them again when the connection is released and used next.

In each file the second detection matches where your code runs `RESET ALL` or `DISCARD ALL` on a connection it holds, such as one from `db.connection()` or inside `db.transaction(...)`, and then reads a date, a timestamp or a `money` value on that same connection, run `SET DateStyle = 'ISO'` and `SET lc_monetary = 'C'` right after it, or release the connection and take a new one. Otherwise those reads fail with `RUNTIME.DATE_STYLE_NOT_ISO` or `RUNTIME.LC_MONETARY_NOT_C`. A `RESET ALL` or `DISCARD ALL` just before the connection is released needs no change.

Behind a pooler in transaction mode, such as PgBouncer with `pool_mode = transaction`, each statement can run on another server connection, which loses `lc_monetary`, so set it on the role: `ALTER ROLE <role> SET lc_monetary = 'C'`.

# Design

## Root cause of the parallel crash

TypeORM's SQLite driver has one query runner per connection. `EntityPersistExecutor.execute` (behind `repository.save()`)
starts a transaction when `isTransactionActive` is false and commits it afterwards; `EntityManager.transaction` starts
its own. `makeSqliteTransactionsSafe` queued only the second. `isTransactionActive` becomes true before the driver's
`transactionDepth` counter and before `BEGIN` has run, so a second starter in that window issues `BEGIN` again
("cannot start a transaction within a transaction") or one caller commits the transaction the other opened, and the
other's `COMMIT` finds none ("Transaction is not started yet"). Upload parts write metadata rows while the throttle
counter runs a transaction per request, so parallel multipart uploads hit the window.

**Fix (not a retry):** `EntityPersistExecutor.execute` joins the same one-at-a-time queue as `EntityManager.transaction`;
a call made with an explicit query runner (inside `transaction()`) or from within a queued transaction runs directly.

**Known limit:** a plain query-builder write (no transaction) issued while another caller's transaction is open runs
inside that transaction on the shared connection. Nothing in lv-s3 depends on it; it would need a connection per
request to remove.

## ListMultipartUploads

Rows come from `multipart_uploads` (status in_progress, key prefix filter in SQL). Paging is a pure function
(`common/multipart-listing.ts`): sort by key in UTF-8 byte order, then initiation time; delimiter rolls keys up into
common prefixes (one entry each); markers as S3 defines them.

## Non-goals

ListParts pagination changes, versioning, ACLs, object tagging, multi-range uploads. Keys with empty path segments
(`a//b`), `.` or `..` stay refused (path-safety rule); the registry never generates them.

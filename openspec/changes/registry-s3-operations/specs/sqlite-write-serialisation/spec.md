# Spec Delta

## Purpose
Parallel requests never corrupt each other's transactions on the shared SQLite connection.

## ADDED Requirements

### Requirement: One writer transaction at a time
Within one process, transactions opened by `EntityManager.transaction` and by `repository.save()/remove()` MUST run one
after another; a transaction started inside another one nests. No request SHALL fail with `cannot start a transaction
within a transaction` or `Transaction is not started yet`.

#### Scenario: Parallel multipart uploads
- **WHEN** 16 clients upload 3 parts each in parallel and complete their uploads
- **THEN** all 48 part uploads and 16 completes answer 200, with no SDK retry needed

#### Scenario: save() next to transaction()
- **WHEN** a `save()` and a `transaction()` start in the same instant, repeatedly
- **THEN** both commit and neither reports a transaction error

import { MigrationInterface, QueryRunner } from 'typeorm';
import { getMigrationSqlFragments } from './migration-dialect';

/**
 * 0.4.0, additive: approvals of the MCP two-step actions and one-time claims for service-account secrets.
 * Touches no existing table, so a rollback to an older image simply ignores both tables.
 * The id is stored only as a SHA-256 hash, so reading the database does not yield a redeemable id.
 */
export class McpApprovals1730900000000 implements MigrationInterface {
  name = 'McpApprovals1730900000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const sql = getMigrationSqlFragments(queryRunner.connection.options.type);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "mcp_approvals" (
        "id_hash" varchar(64) PRIMARY KEY NOT NULL,
        "token_id" varchar(64) NOT NULL,
        "tool" varchar(64) NOT NULL,
        "payload_hash" varchar(64) NOT NULL,
        "summary_json" text NOT NULL,
        "created_at" ${sql.largeIntegerType} NOT NULL,
        "expires_at" ${sql.largeIntegerType} NOT NULL
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_mcp_approvals_token" ON "mcp_approvals" ("token_id", "expires_at")`,
    );
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "mcp_secret_claims" (
        "id_hash" varchar(64) PRIMARY KEY NOT NULL,
        "access_key" varchar(64) NOT NULL,
        "ciphertext" text NOT NULL,
        "created_by" varchar(64) NOT NULL,
        "expires_at" ${sql.largeIntegerType} NOT NULL
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "mcp_secret_claims"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "mcp_approvals"`);
  }
}

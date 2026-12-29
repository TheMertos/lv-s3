import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { McpApprovals1730900000000 } from './1730900000000-McpApprovals';

describe('McpApprovals migration', () => {
  let dir: string;
  let ds: DataSource;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-s3-mig-'));
    ds = await new DataSource({
      type: 'sqlite',
      database: path.join(dir, 'm.db'),
      migrations: [McpApprovals1730900000000],
      migrationsTableName: 'typeorm_migrations',
    }).initialize();
  });
  afterEach(async () => {
    await ds.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates both tables with the columns the services use', async () => {
    await ds.runMigrations();
    const cols = async (t: string) =>
      (await ds.query(`PRAGMA table_info("${t}")`)).map(
        (c: { name: string }) => c.name,
      );
    expect(await cols('mcp_approvals')).toEqual(
      expect.arrayContaining([
        'id_hash',
        'token_id',
        'tool',
        'payload_hash',
        'summary_json',
        'created_at',
        'expires_at',
      ]),
    );
    expect(await cols('mcp_secret_claims')).toEqual(
      expect.arrayContaining([
        'id_hash',
        'access_key',
        'ciphertext',
        'expires_at',
      ]),
    );
  });

  it('is additive: it touches no existing table and is reversible', async () => {
    await ds.query('CREATE TABLE service_accounts (id integer primary key)');
    await ds.runMigrations();
    expect(
      await ds.query(
        "SELECT name FROM sqlite_master WHERE name='service_accounts'",
      ),
    ).toHaveLength(1);
    await ds.undoLastMigration();
    expect(
      await ds.query("SELECT name FROM sqlite_master WHERE name LIKE 'mcp_%'"),
    ).toHaveLength(0);
    expect(
      await ds.query(
        "SELECT name FROM sqlite_master WHERE name='service_accounts'",
      ),
    ).toHaveLength(1);
  });

  it('id_hash is the primary key, so a second row with the same hash is refused', async () => {
    await ds.runMigrations();
    const ins = () =>
      ds.query(
        `INSERT INTO mcp_approvals (id_hash, token_id, tool, payload_hash, summary_json, created_at, expires_at) VALUES ('h','t','x','p','{}',1,2)`,
      );
    await ins();
    await expect(ins()).rejects.toThrow();
  });
});

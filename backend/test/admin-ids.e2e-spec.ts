import * as request from 'supertest';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * Admin API identifiers: a non-numeric or unknown id is a client error, never a 500 with SQL text.
 * Found with the interop helper: DELETE /service-accounts/None answered 500 "SQLITE_ERROR: no such column: NaN".
 */
describe('Admin API identifier validation (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness('adminids');
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const call = (method: 'get' | 'delete' | 'put' | 'post', url: string) =>
    request(h.adminApp.getHttpServer())
      [method](url)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send(method === 'put' || method === 'post' ? {} : undefined);

  const BAD = [
    'None',
    'abc',
    '1e3',
    '-1',
    '0',
    '1.5',
    '99999999999999999999',
    '%20',
    'NaN',
    'null',
  ];

  describe.each([
    ['service account', '/service-accounts'],
    ['IAM policy', '/iam/policies'],
  ])('%s', (_name, base) => {
    it.each(BAD)(
      'DELETE %s/%s is a 400 without SQL or stack text',
      async (id) => {
        const r = await call('delete', `${base}/${id}`);
        expect(r.status).toBe(400);
        expect(JSON.stringify(r.body)).not.toMatch(
          /SQLITE|QueryFailed|no such column|NaN|at .*\.ts|node_modules/i,
        );
      },
    );

    it('DELETE of an unknown but well-formed id is 404', async () => {
      const r = await call('delete', `${base}/987654`);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).not.toMatch(/SQLITE|QueryFailed/i);
    });

    it('GET of a malformed id is 400 or 404, never 500', async () => {
      const r = await call('get', `${base}/None`);
      expect([400, 404]).toContain(r.status);
    });
  });

  it('attaching a policy to a non-numeric service account id is a client error', async () => {
    const r = await request(h.adminApp.getHttpServer())
      .post('/iam/policies/None/attach')
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ serviceAccountId: 'None' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });
});

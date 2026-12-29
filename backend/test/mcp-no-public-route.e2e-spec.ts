import * as request from 'supertest';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * The public ingress routes only the S3 port. Whatever a client sends there, an MCP answer must never come back:
 * the MCP transport is a separate listener that the ingress does not know.
 */
describe('/mcp is not served on the public S3 port or the admin port (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    process.env.MCP_HTTP_PORT = '';
    h = await startHarness('nopublicmcp');
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const rpc = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    },
  });
  const headers = (host: string) => ({
    Host: host,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  });

  it.each([['cdn.example.test'], ['127.0.0.1:9000'], ['mcp.internal:9100']])(
    'POST /mcp on the S3 port with Host %s is refused and never an MCP answer',
    async (host) => {
      for (const p of ['/mcp', '/mcp/', '/mcp/sse']) {
        const r = await h.raw('POST', p, headers(host), Buffer.from(rpc));
        expect([401, 403, 404]).toContain(r.status);
        expect(r.body.toString()).not.toMatch(
          /jsonrpc|serverInfo|lv-s3-mcp|"tools"/,
        );
      }
    },
  );

  it('GET /mcp on the S3 port is an S3 refusal (anonymous bucket access), not an MCP endpoint', async () => {
    const r = await h.raw('GET', '/mcp', { Host: 'cdn.example.test' });
    expect([403, 404]).toContain(r.status);
    expect(r.body.toString()).toMatch(
      /<Error>|AccessDenied|NoSuchBucket|<Code>/,
    );
  });

  it('even with a valid S3 signature /mcp is a bucket name, not a protocol endpoint', async () => {
    const r = await h.signed('POST', '/mcp', {
      body: Buffer.from(rpc),
      contentType: 'application/json',
    });
    expect(r.status).not.toBe(200);
    expect(r.body.toString()).not.toMatch(/jsonrpc|serverInfo/);
  });

  it('the admin port does not serve the MCP transport either', async () => {
    for (const p of ['/mcp', '/mcp/', '/api/mcp']) {
      const r = await request(h.adminApp.getHttpServer())
        .post(p)
        .set('Content-Type', 'application/json')
        .send(rpc);
      expect([401, 403, 404]).toContain(r.status);
      expect(r.text).not.toMatch(/serverInfo|"tools"/);
      const authed = await request(h.adminApp.getHttpServer())
        .post(p)
        .set('Authorization', `Bearer ${h.jwt}`)
        .set('Content-Type', 'application/json')
        .send(rpc);
      expect([404]).toContain(authed.status);
      expect(authed.text).not.toMatch(/serverInfo|"tools"/);
    }
  });

  it('no MCP listener exists unless MCP_HTTP_PORT is set (default off)', async () => {
    const { parseMcpConfig } = await import('../src/modules/mcp/mcp-config');
    expect(parseMcpConfig({}).http).toBeNull();
    expect(parseMcpConfig({ MCP_HTTP_PORT: '' }).http).toBeNull();
  });
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const url = new URL('http://127.0.0.1:19100/mcp');
async function connect(tok) {
  const c = new Client({ name: 'sdk-smoke', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
  return c;
}
const ro = await connect('SmokeReadToken_0123456789abcdefghijkl');
const ad = await connect('SmokeAdminToken_0123456789abcdefghijk');
const rt = (await ro.listTools()).tools, at = (await ad.listTools()).tools;
console.log('read tools', rt.length, 'admin tools', at.length);
console.log('schemas contain secret fields:', /secret|password/i.test(JSON.stringify(at.map(t => t.inputSchema))));
const r = await ad.callTool({ name: 'health', arguments: {} });
console.log('health_status', r.content[0].text.slice(0, 140));
const f = await ro.callTool({ name: 'bucket_delete_prepare', arguments: { bucket: 'x' } });
console.log('read token on gated tool:', f.content[0].text.slice(0, 80));
await ro.close(); await ad.close();
try { await connect('wrong'.repeat(8)); console.log('WRONG TOKEN CONNECTED'); process.exit(1); } catch { console.log('wrong token rejected'); }

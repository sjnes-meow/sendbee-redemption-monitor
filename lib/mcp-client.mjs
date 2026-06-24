import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { EventSource } from 'eventsource';

globalThis.EventSource = EventSource;

const MCP_URL = 'https://staging.giftting.co.kr:36510/mcp/sse';

let _client = null;
let _connecting = null;

async function connect() {
  if (_client) return _client;
  if (_connecting) return _connecting;

  const promise = (async () => {
    const key = process.env.WINCUBE_API_KEY;
    const transport = new SSEClientTransport(new URL(MCP_URL), {
      requestInit: { headers: { 'X-API-Key': key } },
      eventSourceInit: {
        fetch: (url, init) =>
          fetch(url, { ...init, headers: { ...(init?.headers ?? {}), 'X-API-Key': key } }),
      },
    });
    const client = new Client({ name: 'redemption-monitor', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    _client = client;
    _connecting = null;
    return client;
  })();

  _connecting = promise;
  // 연결 실패 시 _connecting 초기화 (다음 호출이 재시도할 수 있도록)
  // .catch() 부착으로 Unhandled Promise Rejection → 프로세스 강제 종료 방지
  promise.catch(() => { if (_connecting === promise) _connecting = null; });

  return promise;
}

function parseResult(text) {
  if (typeof text !== 'string') return text;
  try { return JSON.parse(text); } catch {}

  // ASCII table: "col1 | col2\n---\nv1 | v2"
  const lines = text.trim().split('\n').filter(Boolean);
  const sepIdx = lines.findIndex(l => /^-+/.test(l));
  if (sepIdx < 1) return text;

  const headers = lines[sepIdx - 1].split(' | ').map(h => h.trim());
  return lines.slice(sepIdx + 1).map(line => {
    const parts = line.split(' | ');
    const obj = {};
    headers.forEach((h, i) => {
      const raw = (parts[i] ?? '').trim();
      if (raw === '' || raw === 'null' || raw === 'NULL') { obj[h] = null; return; }
      const num = Number(raw);
      obj[h] = !isNaN(num) ? num : raw;
    });
    return obj;
  });
}

export async function call(name, args = {}) {
  const client = await connect();
  console.log(`[MCP] calling ${name}...`);
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 });
  console.log(`[MCP] ${name} done`);
  const text = result.content?.find(c => c.type === 'text')?.text;
  if (!text) return result.content ?? null;
  return parseResult(text);
}

export async function close() {
  _connecting = null;
  if (_client) { await _client.close(); _client = null; }
}

export default { call, close };

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export type Frame = Record<string, unknown> & { type: string };

export interface SessionRecord {
  options: Record<string, unknown>;
  postHeaders: IncomingMessage['headers'];
  socketHeaders?: IncomingMessage['headers'];
  binary: Uint8Array[];
  texts: Array<Record<string, unknown>>;
  closedByClient: boolean;
}

export interface Script {
  create?: (options: Record<string, unknown>) => { status: number; body: unknown } | undefined;
  onReady?: (ws: WebSocket, record: SessionRecord) => void | Promise<void>;
  onEof: (ws: WebSocket, record: SessionRecord) => void | Promise<void>;
  onCancel?: (ws: WebSocket, record: SessionRecord) => void;
  readyDelayMs?: number;
}

export interface FakeServer {
  url: string;
  sessions: SessionRecord[];
  media: Map<string, { type: string; body: Uint8Array }>;
  script: Script;
  close(): Promise<void>;
}

export function send(ws: WebSocket, frame: Frame): void {
  ws.send(JSON.stringify(frame));
}

export function done(ws: WebSocket, audioS: number, reason = 'eof'): void {
  send(ws, { type: 'session.done', reason, stats: { audioS, processingS: audioS / 10, realtimeFactor: 10 } });
  ws.close(1000, 'done');
}

export function f32Samples(chunks: Uint8Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const bytes = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    bytes.set(c, o);
    o += c.byteLength;
  }
  return new Float32Array(bytes.buffer, 0, Math.floor(total / 4));
}

export async function startFakeServer(script: Script): Promise<FakeServer> {
  const sessions: SessionRecord[] = [];
  const media = new Map<string, { type: string; body: Uint8Array }>();
  const state = { script };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/v1/languages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          languages: [
            { code: 'en', voice: true },
            { code: 'es', voice: true },
            { code: 'fr', voice: true },
            { code: 'af', voice: false },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && media.has(url.pathname)) {
      const m = media.get(url.pathname)!;
      res.writeHead(200, { 'content-type': m.type });
      res.end(Buffer.from(m.body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/realtime/sessions') {
      const options = JSON.parse(body) as Record<string, unknown>;
      const refused = state.script.create?.(options);
      if (refused) {
        res.writeHead(refused.status, { 'content-type': 'application/json', 'x-request-id': 'req_test' });
        res.end(JSON.stringify(refused.body));
        return;
      }
      const id = sessions.length;
      sessions.push({ options, postHeaders: req.headers, binary: [], texts: [], closedByClient: false });
      const { port } = server.address() as AddressInfo;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionId: `rs_${id}`,
          streamUrl: `ws://127.0.0.1:${port}/v1/realtime/sessions/tok${id}/socket`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'not_found', message: 'no such route', status: 404 }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const m = /\/v1\/realtime\/sessions\/tok(\d+)\/socket/.exec(req.url ?? '');
    if (!m) {
      socket.destroy();
      return;
    }
    const record = sessions[Number(m[1])];
    wss.handleUpgrade(req, socket, head, (ws) => {
      record.socketHeaders = req.headers;
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const b = data as Buffer;
          record.binary.push(new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
          return;
        }
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        record.texts.push(msg);
        if (msg.type === 'eof') void state.script.onEof(ws, record);
        if (msg.type === 'cancel') state.script.onCancel?.(ws, record);
      });
      ws.on('close', () => {
        record.closedByClient = true;
      });
      const ready = () => {
        if (ws.readyState !== ws.OPEN) return;
        send(ws, { type: 'session.ready' });
        void state.script.onReady?.(ws, record);
      };
      if (state.script.readyDelayMs) setTimeout(ready, state.script.readyDelayMs);
      else ready();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    sessions,
    media,
    get script() {
      return state.script;
    },
    set script(s: Script) {
      state.script = s;
    },
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

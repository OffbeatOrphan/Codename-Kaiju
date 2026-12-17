import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';

export const CALL_TIMEOUT_MS = 5_000;

export interface LineReader {
  push(chunk: Buffer): void;
  end(): void;
}

/** Splits arbitrary UTF-8 chunks into non-empty lines as they arrive. */
export function createLineReader(onLine: (line: string) => void): LineReader {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const take = (text: string): void => {
    const lines = (buffer + text).split('\n');
    buffer = lines.pop()!;
    for (const line of lines) emit(line);
  };
  const emit = (raw: string): void => {
    const line = raw.replace(/\r$/, '');
    if (line) onLine(line);
  };

  return {
    push: chunk => take(decoder.write(chunk)),
    end(): void {
      take(decoder.end());
      emit(buffer);
      buffer = '';
    },
  };
}

export interface SocketReply {
  status: number;
  body: string;
}

export const worked = (reply: SocketReply): boolean => reply.status >= 200 && reply.status < 300;

/** The body as a JSON object, or null when it is anything else. */
export function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Why a call failed: `{"error": "..."}` from its body, else the body's text or the status. */
export function errorOf({ status, body }: SocketReply): string {
  const error = jsonObject(body)?.error;
  return (typeof error === 'string' && error.trim()) || body.trim() || `status ${status}`;
}

/** Sends one request over the Distributor's unix socket, its body as JSON. */
function send(socketPath: string, method: string, path: string, body: unknown, onResponse: (res: http.IncomingMessage) => void): http.ClientRequest {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
  const req = http.request({ socketPath, method, path, headers, agent: false }, onResponse);
  req.end(payload);
  return req;
}

/** One request and its whole answer. Fails when that is not there within `timeoutMs`. */
export function socketCall(socketPath: string, method: string, path: string, body?: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<SocketReply> {
  return new Promise<SocketReply>((resolve, reject) => {
    const req = send(socketPath, method, path, body, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => finish(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })));
      res.on('error', err => finish(() => reject(err)));
      res.on('close', () => finish(() => reject(new Error('the Distributor closed the connection early'))));
    });
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => {
      reject(new Error('the Distributor did not answer in time'));
      req.destroy();
    }, timeoutMs);
    req.on('error', err => finish(() => reject(err)));
  });
}

export interface StreamHandlers {
  onLine: (line: string) => void;
  /** It ended: `refusal` is the whole answer when that was not a 2xx. Not called after `close()`. */
  onEnd: (refusal?: SocketReply) => void;
}

export interface OpenStream {
  close(): void;
}

/**
 * Opens an answer that comes a line at a time (`/v1/copies`, `/v1/notices`), for as long as it takes: no time limit, the
 * caller ends it with `close()` or waits for its end.
 */
export function openSocketStream(socketPath: string, method: string, path: string, body: unknown, handlers: StreamHandlers): OpenStream {
  let closed = false;
  const end = (refusal?: SocketReply): void => {
    if (closed) return;
    closed = true;
    handlers.onEnd(refusal);
  };

  const req = send(socketPath, method, path, body, res => {
    const status = res.statusCode ?? 0;
    const taken = status >= 200 && status < 300;
    const refusal: string[] = [];
    const lines = createLineReader(line => {
      if (closed) return;
      if (taken) handlers.onLine(line);
      else refusal.push(line);
    });
    res.on('data', (chunk: Buffer) => lines.push(chunk));
    res.on('end', () => {
      lines.end();
      end(taken ? undefined : { status, body: refusal.join('\n') });
    });
    res.on('error', () => end());
    res.on('close', () => end());
  });
  req.on('error', () => end());

  return {
    close(): void {
      closed = true;
      req.destroy();
    },
  };
}

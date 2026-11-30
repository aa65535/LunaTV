import * as http from 'node:http';
import * as https from 'node:https';

import { SocksProxyAgent } from 'socks-proxy-agent';

export interface SourceApiResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
}

interface SocksResponse extends SourceApiResponse {
  headers: http.IncomingHttpHeaders;
}

const MAX_REDIRECTS = 5;

function createSocksAgent(): SocksProxyAgent | undefined {
  const configured = process.env.SOURCE_API_SOCKS_PROXY?.trim();
  if (!configured) return undefined;

  const proxyUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(configured)
    ? configured
    : `socks5://${configured}`;

  return new SocksProxyAgent(proxyUrl);
}

const socksAgent = createSocksAgent();

function readBody(response: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    response.on('error', reject);
  });
}

function requestWithSocks(
  url: string,
  init: RequestInit
): Promise<SocksResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;

    const headers: http.OutgoingHttpHeaders = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }

    const body =
      init.body == null
        ? undefined
        : typeof init.body === 'string'
          ? init.body
          : undefined;

    const request = transport.request(
      target,
      {
        method: init.method ?? 'GET',
        headers,
        agent: socksAgent,
        signal: init.signal ?? undefined,
      },
      (response) => {
        let textPromise: Promise<string> | undefined;
        const text = () => {
          textPromise ??= readBody(response);
          return textPromise;
        };

        resolve({
          ok: response.statusCode ? response.statusCode >= 200 && response.statusCode < 300 : false,
          status: response.statusCode ?? 0,
          statusText: response.statusMessage ?? '',
          headers: response.headers,
          text,
          json: async <T>() => JSON.parse(await text()) as T,
        });
      }
    );

    request.once('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

async function fetchWithSocks(
  url: string,
  init: RequestInit,
  redirectCount: number
): Promise<SourceApiResponse> {
  if (!socksAgent) {
    return fetch(url, init) as unknown as Promise<SourceApiResponse>;
  }

  const response = await requestWithSocks(url, init);
  const locationValue = response.headers.location;
  const location = Array.isArray(locationValue)
    ? locationValue[0]
    : locationValue;

  if (
    location &&
    [301, 302, 303, 307, 308].includes(response.status) &&
    redirectCount < MAX_REDIRECTS
  ) {
    return fetchWithSocks(new URL(location, url).toString(), init, redirectCount + 1);
  }

  return response;
}

export function sourceApiFetch(
  url: string,
  init: RequestInit = {}
): Promise<SourceApiResponse> {
  return fetchWithSocks(url, init, 0);
}

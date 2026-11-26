/* eslint-disable no-console */

import {NextResponse} from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type ProxyType = 'playlist' | 'key' | 'segment';

function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function resolveUrl(url: string, base: string): string {
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

function rewriteUriAttribute(line: string, base: string): string {
  const match = line.match(/URI="([^"]+)"/);
  if (!match) return line;
  return line.replace(match[0], `URI="${resolveUrl(match[1], base)}"`);
}

// 只把相对地址转成绝对地址，不改写成代理地址。
// 这样去广告逻辑仍能看到原始路径前缀。
function rewriteM3U8(content: string, baseUrl: string): string {
  const lines = content.split('\n');
  const rewritten: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();

    if (!line) {
      rewritten.push(raw);
      continue;
    }

    if (!line.startsWith('#')) {
      rewritten.push(resolveUrl(line, baseUrl));
      continue;
    }

    if (
      line.startsWith('#EXT-X-KEY:') ||
      line.startsWith('#EXT-X-MAP:') ||
      line.startsWith('#EXT-X-MEDIA:') ||
      line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')
    ) {
      rewritten.push(rewriteUriAttribute(raw, baseUrl));
      continue;
    }

    rewritten.push(raw);
  }

  return rewritten.join('\n');
}

function buildUpstreamHeaders(
  request: Request,
  target: string,
  type: ProxyType
): Record<string, string> {
  const targetUrl = new URL(target);

  const headers: Record<string, string> = {
    'User-Agent': request.headers.get('user-agent') || 'Mozilla/5.0',
    Accept:
      type === 'playlist'
        ? 'application/vnd.apple.mpegurl,*/*'
        : '*/*',
    // 很多资源站的 key 接口会校验 Referer
    Referer: `${targetUrl.origin}/`,
  };

  const range = request.headers.get('range');
  if (range) {
    headers['Range'] = range;
  }

  return headers;
}

export async function GET(request: Request) {
  const {searchParams} = new URL(request.url);
  const target = searchParams.get('url');
  const rawType = searchParams.get('type');

  const type: ProxyType =
    rawType === 'playlist' || rawType === 'key' || rawType === 'segment'
      ? rawType
      : 'segment';

  if (!target || !isHttpUrl(target)) {
    return NextResponse.json({error: 'Invalid url'}, {status: 400});
  }

  let response: Response | null = null;

  try {
    response = await fetch(target, {
      cache: 'no-store',
      redirect: 'follow',
      headers: buildUpstreamHeaders(request, target, type),
    });

    if (!response.ok) {
      console.error('[hls-proxy] upstream error', {
        type,
        target,
        status: response.status,
        statusText: response.statusText,
      });
      return NextResponse.json(
        {
          error: 'Upstream error',
          type,
          status: response.status,
        },
        {status: 502}
      );
    }

    const finalUrl = response.url || target;

    // 1. m3u8：转成文本并绝对化 URI
    if (type === 'playlist') {
      const text = await response.text();
      const rewritten = rewriteM3U8(text, finalUrl);

      const headers = new Headers();
      headers.set('Content-Type', 'application/vnd.apple.mpegurl');
      headers.set('Cache-Control', 'no-store');
      headers.set('X-LunaTV-HLS', '1');

      return new Response(rewritten, {headers});
    }

    // 2. key：强制二进制，避免 hls.js 拿到 JSON/文本
    if (type === 'key') {
      const data = await response.arrayBuffer();

      const headers = new Headers();
      headers.set('Content-Type', 'application/octet-stream');
      headers.set('Content-Length', String(data.byteLength));
      headers.set('Cache-Control', 'public, max-age=3600');
      headers.set('X-LunaTV-HLS', '1');

      return new Response(data, {headers});
    }

    // 3. ts / fmp4 分片：流式转发
    const headers = new Headers();
    headers.set(
      'Content-Type',
      response.headers.get('content-type') || 'video/mp2t'
    );
    headers.set('Cache-Control', 'no-store');
    headers.set('X-LunaTV-HLS', '1');
    headers.set('Accept-Ranges', 'bytes');

    const contentLength = response.headers.get('content-length');
    if (contentLength) {
      headers.set('Content-Length', contentLength);
    }

    const contentRange = response.headers.get('content-range');
    if (contentRange) {
      headers.set('Content-Range', contentRange);
    }

    return new Response(response.body, {
      status: response.status,
      headers,
    });
  } catch (error) {
    console.error('[hls-proxy] failed', {type, target, error});
    return NextResponse.json({error: 'Proxy failed'}, {status: 502});
  }
}

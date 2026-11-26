/* eslint-disable no-console */

import {NextResponse} from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
// 这样去广告逻辑仍能看到原始路径前缀，避免误判。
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

    // ts / 嵌套 m3u8 / 其他媒体行
    if (!line.startsWith('#')) {
      rewritten.push(resolveUrl(line, baseUrl));
      continue;
    }

    // 这些标签里的 URI 也要转成绝对地址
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

export async function GET(request: Request) {
  // 简单防跨站滥用；如果不需要可以删掉
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site') {
    return NextResponse.json({error: 'Cross-origin denied'}, {status: 403});
  }

  const {searchParams} = new URL(request.url);
  const target = searchParams.get('url');

  if (!target || !isHttpUrl(target)) {
    return NextResponse.json({error: 'Invalid url'}, {status: 400});
  }

  const requestHeaders: Record<string, string> = {
    'User-Agent': request.headers.get('user-agent') || 'Mozilla/5.0',
    Accept: '*/*',
  };

  const range = request.headers.get('range');
  if (range) {
    requestHeaders['Range'] = range;
  }

  let response: Response | null = null;

  try {
    response = await fetch(target, {
      cache: 'no-store',
      redirect: 'follow',
      headers: requestHeaders,
    });

    if (!response.ok) {
      return NextResponse.json(
        {error: 'Upstream error', status: response.status},
        {status: 502}
      );
    }

    const contentType =
      response.headers.get('content-type') || 'application/octet-stream';
    const finalUrl = response.url || target;

    const isPlaylist =
      contentType.toLowerCase().includes('mpegurl') ||
      finalUrl.toLowerCase().includes('.m3u8');

    if (isPlaylist) {
      const text = await response.text();
      const rewritten = rewriteM3U8(text, finalUrl);

      const headers = new Headers();
      headers.set('Content-Type', 'application/vnd.apple.mpegurl');
      headers.set('Cache-Control', 'no-store');
      headers.set('X-LunaTV-HLS', '1');
      return new Response(rewritten, {headers});
    }

    // 二进制分片，直接流式转发
    const headers = new Headers();
    headers.set('Content-Type', contentType);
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
    console.error('HLS proxy error:', error);
    return NextResponse.json({error: 'Proxy failed'}, {status: 502});
  }
}

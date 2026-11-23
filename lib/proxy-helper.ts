import { NextRequest, NextResponse } from 'next/server';

const BACKEND_URL = (process.env.BACKEND_URL || 'http://127.0.0.1:4002').replace(/\/+$/, '');

const SAFE_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'cache-control',
  'content-disposition',
  'etag',
  'last-modified',
];

export async function handleProxy(request: NextRequest, subPath: string) {
  const url = new URL(request.url);
  const targetUrl = `${BACKEND_URL}${subPath}${url.search}`;

  const headers = new Headers();

  const cookie = request.headers.get('cookie');
  if (cookie) headers.set('cookie', cookie);

  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);

  const range = request.headers.get('range');
  if (range) headers.set('range', range);

  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch);

  const options: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (contentType?.includes('multipart/form-data') && request.body) {
      options.body = request.body;
      options.duplex = 'half';
    } else {
      options.body = await request.arrayBuffer();
    }
  }

  try {
    const response = await fetch(targetUrl, options);

    const responseHeaders = new Headers();
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];

    if (setCookies.length > 0) {
      for (const sc of setCookies) {
        responseHeaders.append('set-cookie', sc);
      }
    } else {
      const sc = response.headers.get('set-cookie');
      if (sc) responseHeaders.append('set-cookie', sc);
    }

    for (const headerName of SAFE_RESPONSE_HEADERS) {
      const value = response.headers.get(headerName);
      if (value) responseHeaders.set(headerName, value);
    }

    return new NextResponse(response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  } catch (error: unknown) {
    console.error(`Proxy error for ${request.method} ${targetUrl}:`, error);
    return NextResponse.json({ error: 'Backend service unavailable' }, { status: 502 });
  }
}

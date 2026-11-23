export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';

const BACKEND_URL = (process.env.BACKEND_URL || 'http://127.0.0.1:4002').replace(/\/+$/, '');

const SAFE_BLOB_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'cache-control',
  'content-disposition',
  'etag',
  'last-modified',
];

// GET /api/media/blob — proxy blob download with streaming and Range support
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams.toString();
  const url = `${BACKEND_URL}/api/media/blob${params ? `?${params}` : ''}`;
  try {
    const forwardHeaders: Record<string, string> = {};
    const range = request.headers.get('range');
    if (range) forwardHeaders['range'] = range;
    const cookie = request.headers.get('cookie');
    if (cookie) forwardHeaders['cookie'] = cookie;
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch) forwardHeaders['if-none-match'] = ifNoneMatch;

    const res = await fetch(url, { headers: forwardHeaders });
    if (!res.ok && res.status !== 206 && res.status !== 304) {
      const text = await res.text().catch(() => 'Not found');
      return new NextResponse(text || 'Not found', { status: res.status });
    }

    const responseHeaders = new Headers();
    for (const key of SAFE_BLOB_HEADERS) {
      const val = res.headers.get(key);
      if (val) responseHeaders.set(key, val);
    }

    return new NextResponse(res.body, {
      status: res.status,
      headers: responseHeaders,
    });
  } catch (err) {
    console.error('Backend proxy error (GET /api/media/blob):', err);
    return new NextResponse('Backend unavailable', { status: 502 });
  }
}

// POST /api/media/blob — stream multipart file upload to backend without double buffering
export async function POST(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams.toString();
    const url = `${BACKEND_URL}/api/media/blob${params ? `?${params}` : ''}`;
    const contentType = request.headers.get('content-type') || '';
    const cookie = request.headers.get('cookie');

    const headers: Record<string, string> = {};
    if (contentType) headers['content-type'] = contentType;
    if (cookie) headers['cookie'] = cookie;

    const fetchInit: RequestInit & { duplex?: 'half' } = {
      method: 'POST',
      headers,
    };

    if (request.body) {
      fetchInit.body = request.body;
      fetchInit.duplex = 'half';
    } else {
      const body = await request.arrayBuffer();
      fetchInit.body = Buffer.from(body);
    }

    const res = await fetch(url, fetchInit);
    const text = await res.text();
    try {
      const data = JSON.parse(text);
      return NextResponse.json(data, { status: res.status });
    } catch {
      return new NextResponse(text || (res.ok ? 'OK' : 'Upload failed'), { status: res.status });
    }
  } catch (err) {
    console.error('Backend proxy error (POST /api/media/blob):', err);
    return NextResponse.json({ error: 'Backend unavailable' }, { status: 502 });
  }
}

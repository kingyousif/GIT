export const dynamic = 'force-dynamic';

import { NextRequest } from 'next/server';
import { handleProxy } from '@/lib/proxy-helper';

export async function POST(request: NextRequest) {
  return handleProxy(request, '/api/media/transfer');
}

export async function GET(request: NextRequest) {
  return handleProxy(request, '/api/media/transfer/history');
}


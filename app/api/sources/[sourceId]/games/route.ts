import { command } from '@/lib/football/runtime/client';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  const { sourceId } = await params;
  const reply = await command({ kind: 'source-games', sourceId });
  const headers = { 'Cache-Control': 'no-store' };
  if (reply.kind === 'error') {
    return Response.json({ error: reply.message }, { status: reply.status, headers });
  }
  if (reply.kind !== 'source-games' || reply.snapshot.sourceId !== sourceId) {
    return Response.json({ error: 'Source feeds are unavailable.' }, { status: 502, headers });
  }
  return Response.json(reply.snapshot, { headers });
}

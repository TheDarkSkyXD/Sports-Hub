import { command, snapshotResponse } from '@/lib/football/runtime/client';
import { CommandSchema } from '@/lib/football/shared';

export const dynamic='force-dynamic';

export function GET(request: Request) {
  const room = new URL(request.url).searchParams.get('view') === 'room';
  return snapshotResponse(room ? 'room-sources' : 'sources', request.headers.get('if-none-match'));
}

export async function POST(request:Request) {
  let body:unknown;
  try{body=await request.json();}catch{return Response.json({error:'Invalid source check request.'},{status:400});}
  const parsed=CommandSchema.safeParse(body);
  if(!parsed.success||!['check-sources','wait-for-feed'].includes(parsed.data.kind))return Response.json({error:'Invalid source check request.'},{status:400});
  const reply=await command(parsed.data);
  if(reply.kind==='error')return Response.json({error:reply.message},{status:reply.status,headers:{'Cache-Control':'no-store'}});
  if(parsed.data.kind==='wait-for-feed'&&(reply.kind==='feed-ready'||reply.kind==='ok')){
    return Response.json(reply,{headers:{'Cache-Control':'no-store'}});
  }
  if(reply.kind!=='ok')return Response.json({error:'Source checks could not start.'},{status:502,headers:{'Cache-Control':'no-store'}});
  return Response.json({checking:true},{headers:{'Cache-Control':'no-store'}});
}

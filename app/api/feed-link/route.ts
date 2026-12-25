import {feedLink} from '@/lib/stream-server';
import {CommandSchema} from '@/lib/football/shared';

export const dynamic='force-dynamic';

export async function GET(request:Request){
  const query=new URL(request.url).searchParams;
  const parsed=CommandSchema.safeParse({kind:'feed-link',...Object.fromEntries(query)});
  if(query.size!==2||!parsed.success||parsed.data.kind!=='feed-link')
    return Response.json({error:'Choose a listed feed.'},{status:400,headers:{'Cache-Control':'no-store'}});
  return feedLink(parsed.data.gameId,parsed.data.candidateId,request.signal);
}

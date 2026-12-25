import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CommandSchema, ReplySchema, SnapshotPayloadSchema } from '../shared.ts';
import type { Command, Reply, SnapshotKind, SnapshotReply } from '../shared.ts';

type WorkerReply = Reply | SnapshotReply;
type Pending = {snapshot:boolean;resolve:(reply:WorkerReply)=>void;timer:ReturnType<typeof setTimeout>};
class WorkerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number,Pending>();
  private nextId = 1;
  private closed = false;
  private readonly ownerToken = randomUUID();
  constructor(reclaimToken?: string) {
    const dataDir = process.env.SUNDAY_ROOM_DATA_DIR;
    if (dataDir === undefined) throw new Error('Football data directory is not configured.');
    this.worker = new Worker(join(process.cwd(),'lib','football','runtime','worker.ts'),{
      execArgv:['--experimental-strip-types'],
      workerData:{dataDir,desktop:process.env.SUNDAY_ROOM_DESKTOP==='1',
        browserCollectorsAvailable:process.env.SUNDAY_ROOM_BROWSER_COLLECTORS==='1',ownerToken:this.ownerToken,reclaimToken},
    });
    this.worker.on('message',(input:unknown) => {
      if (!input || typeof input !== 'object' || !('id' in input) || !('reply' in input) || typeof input.id !== 'number') return;
      const pending = this.pending.get(input.id);
      if (!pending) return;
      this.pending.delete(input.id);
      clearTimeout(pending.timer);
      const reply = input.reply;
      if (pending.snapshot) {
        const payload = SnapshotPayloadSchema.safeParse(reply);
        if (payload.success) {
          pending.resolve(payload.data);
          return;
        }
      }
      const parsed = ReplySchema.safeParse(reply);
      pending.resolve(parsed.success ? parsed.data : {kind:'error',status:503,message:'Pipeline returned an invalid response.'});
    });
    this.worker.on('error',() => this.failPending());
    this.worker.on('exit',() => {
      this.failPending();
      if (globalThis.footballWorkerClient===this) {
        globalThis.footballWorkerClient=undefined;
        globalThis.footballReclaimToken=this.ownerToken;
      }
    });
  }
  private failPending(): void {
    if (this.closed) return;
    this.closed=true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({kind:'error',status:503,message:'Football pipeline stopped.'});
    }
    this.pending.clear();
  }
  send(input: Command, snapshot: boolean, ifNoneMatch?: string): Promise<WorkerReply> {
    const parsed = CommandSchema.safeParse(input);
    if (!parsed.success) return Promise.resolve({kind:'error',status:400,message:'Invalid pipeline command.'});
    if (this.closed) return Promise.resolve({kind:'error',status:503,message:'Football pipeline stopped.'});
    if (this.pending.size>=64) return Promise.resolve({kind:'error',status:429,message:'Pipeline is busy.'});
    const id = this.nextId++;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({kind:'error',status:504,message:'Pipeline timed out.'});
      },45000);
      this.pending.set(id,{resolve,timer,snapshot});
      this.worker.postMessage({id,command:parsed.data,snapshot,ifNoneMatch});
    });
  }
}

declare global {
  var footballWorkerClient: WorkerClient | undefined;
  var footballReclaimToken: string | undefined;
}

function send(input: Command, snapshot: boolean, ifNoneMatch?: string): Promise<WorkerReply> {
  if (!globalThis.footballWorkerClient) {
    try { globalThis.footballWorkerClient = new WorkerClient(globalThis.footballReclaimToken); globalThis.footballReclaimToken=undefined; }
    catch { return Promise.resolve({kind:'error',status:503,message:'Football pipeline could not start.'}); }
  }
  return globalThis.footballWorkerClient.send(input, snapshot, ifNoneMatch);
}

export async function command(input: Command): Promise<Reply> {
  const reply = await send(input, false);
  return reply.kind === 'snapshot' || reply.kind === 'not-modified' ? {kind: 'error', status: 503, message: 'Unexpected pipeline response.'} : reply;
}

export async function snapshotResponse(kind: SnapshotKind, ifNoneMatch?: string | null): Promise<Response> {
  const reply = await send({kind}, true, ifNoneMatch ?? undefined);
  const headers = new Headers({'Cache-Control': 'no-store'});
  if (reply.kind === 'not-modified' && reply.etag === ifNoneMatch) {
    headers.set('ETag', reply.etag);
    return new Response(null, {status: 304, headers});
  }
  if (reply.kind === 'snapshot') {
    if (reply.etag) headers.set('ETag', reply.etag);
    headers.set('Content-Type', 'application/json');
    return new Response(reply.body, {headers});
  }
  if (reply.kind === 'error') return Response.json({error: reply.message}, {status: reply.status, headers});
  return Response.json({error: 'Unexpected pipeline response.'}, {status: 502, headers});
}

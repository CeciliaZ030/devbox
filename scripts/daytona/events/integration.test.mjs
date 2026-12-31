// Run beside the patched upstream MilestoneEvents.ts with the T3-patched Effect package.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Layer, Stream, DateTime, Option } from "effect";
import { layerDigest } from "@effect/platform-node/NodeCrypto";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as Hub from "./MilestoneHub.ts";
import * as Events from "./MilestoneEvents.ts";
import { layer } from "./PeerMilestones.ts";

test("two workers with identical IDs reach the native event stream once each, without transiting a second link", async () => {
  const links = ["east", "west"].map((environmentId,i)=>({
    environmentId, urls:["http://127.0.0.1:"+(17171+i)], access:"full-access",
    linkedAt:DateTime.makeUnsafe(Date.now()), expiresAt:DateTime.makeUnsafe(Date.now()+60000)
  }));
  const peers = {
    names:Effect.succeed(links),
    get:id=>Effect.succeed(Option.fromNullishOr(links.find(x=>x.environmentId===id))),
    resolve:id=>{const link=links.find(x=>x.environmentId===id);
      return Effect.succeed({link,url:link.urls[0],token:"fixture"});}
  };
  const old=globalThis.fetch;
  const previous=process.env.T3_DAYTONA_MILESTONES;
  process.env.T3_DAYTONA_MILESTONES="1";
  let calls=0;
  globalThis.fetch=async (_,init)=>{
    const {name}=JSON.parse(init.body).params;
    calls++;
    const data={id:name+":same",type:name,occurredAt:new Date().toISOString(),
      actor:{type:"agent"},threadId:"thread",parentThreadId:null,projectId:"project",
      isSubagentChild:false,runId:"same",outcome:"completed",requestId:"same",kind:"approval",resolution:"resolved"};
    const body=new ReadableStream({start(controller){
      const send=(kind,params)=>controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify({
        jsonrpc:"2.0",method:"notifications/events/"+kind,
        params:{_meta:{"io.modelcontextprotocol/subscriptionId":1},...params}
      })+"\n\n"));
      send("active",{cursor:"a.0",truncated:false});
      for(let i=1;i<=2;i++) send("event",{cursor:"a."+i,name,data});
      init.signal.addEventListener("abort",()=>controller.close());
    }});
    return new Response(body,{headers:{"Content-Type":"text/event-stream"}});
  };
  try {
    await Effect.runPromise(Effect.gen(function*(){
      const events=yield* Events.make;
      const hub=yield* Hub.MilestoneHub;
      const capture=(registration,linked)=>registration.stream({}, {cursor:null}).pipe(
        Effect.provideService(McpInvocationContext,{client:{access:"full-access",linked},linkedEnvironments:true}));
      const types=events.threads.filter(x=>["thread.run_settled","thread.needs_input","thread.input_resolved"].includes(x.name));
      const outputs=yield* Effect.forEach(types,x=>capture(x,false));
      const blocked=yield* capture(types[0],true);
      yield* Layer.build(layer.pipe(Layer.provide(Layer.succeed(PeerLinks,peers))));
      for(const output of outputs){
        const items=yield* Stream.runCollect(output.items.pipe(Stream.filter(x=>x._tag==="Event"),Stream.take(2)));
        assert.deepEqual(items.map(i=>i.data.environmentId).sort(),["east","west"]);
        assert.equal(new Set(items.map(i=>i.eventId)).size,2);
        assert.ok(items.every(i=>i.data.threadId==="thread"));
      }
      const hidden=yield* Stream.runCollect(blocked.items.pipe(Stream.take(6)));
      assert.ok(hidden.every(x=>x._tag==="Position"));
      assert.equal((yield* hub.recent()).events.length,6);
      assert.equal(calls,6);
    }).pipe(Effect.scoped,Effect.provide(Layer.merge(Hub.layer,layerDigest)),Effect.timeout("5 seconds")));
  } finally {
    globalThis.fetch=old;
    if(previous===undefined) delete process.env.T3_DAYTONA_MILESTONES;
    else process.env.T3_DAYTONA_MILESTONES=previous;
  }
});

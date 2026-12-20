import test from "node:test";
import assert from "node:assert/strict";
import { checkRotation, safeReleaseIds, takeoverPolicy } from "../src/handoff-guard.mjs";
const GiB=1024**3, now=1700000000000;
const row=(r={})=>({ ts: new Date(now-60000).toISOString(), oldSessionId:"old",newSessionId:"new",...r });
test("avoid relaunch from an already handed-off source",()=>assert.throws(()=>checkRotation({oldSessionId:"old",history:[row()],freeBytes:8*GiB,now}),/already handed off/));
test("restarts with known successor never spawn duplicate",()=>assert.throws(()=>checkRotation({oldSessionId:"old",history:[row({newSessionId:null})],freeBytes:8*GiB,now}),/inspect before retrying/));
test("avoid concurrent burst across runs after recent launch",()=>assert.throws(()=>checkRotation({oldSessionId:"another",history:[row({ts:new Date(now-5000).toISOString()})],freeBytes:8*GiB,now}),/cooldown/));
test("avoid low-memory rotation, leave old session intact",()=>assert.throws(()=>checkRotation({oldSessionId:"old",history:[],freeBytes:2*GiB,now}),/memory/));
test("known idle and enough memory passes",()=>assert.doesNotThrow(()=>checkRotation({oldSessionId:"another",history:[row()],freeBytes:8*GiB,now})));
const base={dispatchId:"ctx_a",runId:"r",workerState:"succeeded",dispatchStatus:"completed",terminalState:"reclaimable",resource:{ownerDispatchId:"ctx_a",ownershipState:"owned",releaseState:"reclaimable",autoReleaseAt:now-1},projection:{host:{kind:"local"},stage:{activity:"done"},liveness:{verdict:"live"}}};
test("only proven settled owned local workers can be scheduled for release",()=>assert.deepEqual(safeReleaseIds([base,{...base,dispatchId:"ctx_b"},{...base,terminalState:"retained"},{...base,resource:{...base.resource,retainedReason:"user_requested"}},{...base,projection:{...base.projection,host:{kind:"remote"}}},{...base,projection:{...base.projection,stage:{activity:"working"}}},{...base,resource:{...base.resource,autoReleaseAt:now+1}}],"r",now),["ctx_a"]));
test("takeover instructions avoid persistent keep-open default and reusing live worker", () => {
  assert.match(takeoverPolicy, /--keep-open/);
  assert.match(takeoverPolicy, /Do not reuse a live worker/i);
  assert.doesNotMatch(takeoverPolicy, /[\u4e00-\u9fff]/);
});

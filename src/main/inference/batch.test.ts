// 合批输入仍使用单次调用的总证据上限。协议拒绝用户标识和重复编号。
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { probeSchema, resultSchema } from "./protocol.js";

const evidence = (start:number, count:number, size = 1) => Array.from({length:count}, (_, index) =>
  ({id:"m"+(start+index),text:"字".repeat(size)}));
const request = (items:object[]) => ({schema:"triage-batch.v1", purpose:"classify", version:1,
  requestId:randomUUID(),maxOutputTokens:256,items});

it("仅允许两到三项，共用原消息总量、长度及唯一编号限制",()=>{
  const first = {id:"i1",evidence:evidence(1,3,2000)};
  const second = {id:"i2",evidence:evidence(4,3,2000)};
  const third = {id:"i3",evidence:evidence(7,1)};
  expect(probeSchema.safeParse(request([first,second])).success).toBe(true);
  for (const items of [[first],[second,first],[first,second,third],[first,second,third,third],
    [first,{...second,id:"external"}],[first,{...second,group:"private"}],[first,{...second,evidence:evidence(3,1)}]]) {
    expect(probeSchema.safeParse(request(items)).success).toBe(false);
  }
});

it("三项可用满二十条消息，引用不得倒序、重复或指向其他事项",()=>{
  const items = [{id:"i1",evidence:evidence(1,18)},{id:"i2",evidence:evidence(19,1)},{id:"i3",evidence:evidence(20,1)}];
  const schema = resultSchema(probeSchema.parse(request(items)));
  const answer = items.map(item=>({id:item.id,category:"notice",candidate:false,needsReply:false,
    evidenceIds:item.evidence.map(row=>row.id)}));
  expect(schema.safeParse(answer).success).toBe(true);
  for (const evidenceIds of [["m19"],["m2","m1"],["m1","m1"],[]]) {
    expect(schema.safeParse([{...answer[0],evidenceIds},...answer.slice(1)]).success).toBe(false);
  }
});

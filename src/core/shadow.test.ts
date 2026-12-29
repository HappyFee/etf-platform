import { expect, test } from "vitest";
import { defaultStrategy } from "./defaultStrategy";
import { defaultRotationRules } from "./rotation";
import { compareShadow, evaluateShadow, type Frame, type State } from "./shadow";

const day="2026-01-06";
function fixture() {
  const calendar=["2025-12-31","2026-01-05",day,"2026-01-07"];
  const config={...defaultStrategy,filters:[],rotationRules:{...defaultRotationRules,window:1},
    rebalance:{frequency:"daily" as const},universe:["510300","510500"],portfolio:{...defaultStrategy.portfolio,topN:1},
    risk:{cashReturnAnnual:0,minCashWeight:0.2}};
  const state:State={config,calendar,start:calendar[1],positions:{},recordedAt:day+"T14:39:20+08:00",reconciled:"2026-01-05T18:45:00+08:00"};
  const series=(price:number,units:number,dividend:number)=>[calendar[1],day].map((date,i)=>{
    const time=date+(i?"T14:39:55":"T15:00:00")+"+08:00";
    return {date,price:i?price:2,units:i?units:1,dividend:i?dividend:0,verified:true,tradable:true,observedAt:time,knownAt:time};
  });
  const frame:Frame={day,slot:"tail",source:"fixture",eventVersion:"test",basis:"raw",receivedAt:day+"T14:39:59+08:00",
    series:{"510300":series(1.02,2,0),"510500":series(1.95,1,.05)}};
  return {state,frame};
}
test("split and dividend continuity; future changes cannot change a frozen decision",()=>{
  const {state,frame}=fixture();
  const tail=evaluateShadow(state,frame,day,"tail");
  expect(tail.status).toBe("TARGET");
  expect(tail.rankings[0].periodReturn).toBeCloseTo(.02);
  expect(tail.rankings[1].periodReturn).toBeCloseTo(0);
  expect(tail.targets[0].weight).toBeCloseTo(.8);
  const close=day+"T15:00:00+08:00";
  const points=frame.series["510500"];
  points.push({...points[1],price:10,knownAt:close,observedAt:close});
  expect(evaluateShadow(state,frame,day,"tail")).toEqual(tail);
  points.splice(1,1);
  frame.series["510300"][1].observedAt=close;
  frame.series["510300"][1].knownAt=close;
  frame.slot="review";
  frame.receivedAt=day+"T18:44:50+08:00";
  const review=evaluateShadow(state,frame,day,"review");
  expect(compareShadow(tail,review)).toEqual({leaderChanged:true,targetL1:1.6});
});
test("unavailable and stale inputs do not produce liquidation",()=>{
  for (const mutation of [{verified:false},{tradable:false},{observedAt:day+"T14:39:10+08:00"},
    {knownAt:day+"T14:40:01+08:00"},{price:0},{units:NaN}]) {
    const {state,frame}=fixture();
    Object.assign(frame.series["510500"][1],mutation);
    expect(evaluateShadow(state,frame,day,"tail").status).toBe("BLOCKED");
  }
  const {state,frame}=fixture();
  state.config.rotationRules={...state.config.rotationRules!,buy:{...defaultRotationRules.buy,minReturn:.1}};
  expect(evaluateShadow(state,frame,day,"tail").status).toBe("VALID_NO_CANDIDATE");
  state.reconciled=null;
  expect(evaluateShadow(state,frame,day,"tail").status).toBe("BLOCKED");
});
test("a backdated reconciliation recorded after 14:40 cannot affect either branch",()=>{
  const {state,frame}=fixture();
  state.recordedAt=day+"T14:40:01+08:00";
  for (const slot of ["tail","review"] as const) {
    expect(evaluateShadow(state,frame,day,slot).reason).toContain("截止后入库");
  }
});

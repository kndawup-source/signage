'use strict';
const DAY=86400000;
function range(now=new Date()) {
 const to=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()));
 const from=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1));
 return {from:from.toISOString(),to:to.toISOString()};
}
async function aggregate(response, projectId) {
 const currencies=new Map(); let count=0, earliest=null, latest=null, totalRows=0;
 let pending='', bytes=0; const decoder=new TextDecoder('utf-8',{fatal:true});
 function line(raw){
  if(!raw.trim())return;
  const r=JSON.parse(raw); totalRows++;
  if(!r||typeof r!=='object'||!('BilledCost' in r)||typeof r.BillingCurrency!=='string')throw Error('INVALID_BILLING_DATA');
  if(r.Tags?.ProjectId!==projectId)return;
  const amount=typeof r.BilledCost==='number'?r.BilledCost:typeof r.BilledCost==='string'&&r.BilledCost.trim()?Number(r.BilledCost):NaN;
  if(!Number.isFinite(amount)||!/^[A-Z]{3}$/.test(r.BillingCurrency))throw Error('INVALID_BILLING_DATA');
  const start=Date.parse(r.ChargePeriodStart),end=Date.parse(r.ChargePeriodEnd);
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)throw Error('INVALID_BILLING_PERIOD');
  earliest=earliest===null?start:Math.min(earliest,start);latest=latest===null?end:Math.max(latest,end);
  count++; const c=currencies.get(r.BillingCurrency)||{currency:r.BillingCurrency,total:0,services:new Map()};
  const name=String(r.ServiceName||'기타').slice(0,120);c.total+=amount;c.services.set(name,(c.services.get(name)||0)+amount);currencies.set(c.currency,c);
 }
 for await(const chunk of response.body){bytes+=chunk.length;if(bytes>32*1024*1024)throw Error('BILLING_RESPONSE_TOO_LARGE');pending+=decoder.decode(chunk,{stream:true});let n;while((n=pending.indexOf('\n'))>=0){line(pending.slice(0,n));pending=pending.slice(n+1);}if(pending.length>1024*1024)throw Error('INVALID_BILLING_DATA');}
 pending+=decoder.decode();line(pending);
 return {count,totalRows,coverageStart:earliest===null?null:new Date(earliest).toISOString(),coverageEnd:latest===null?null:new Date(latest).toISOString(),amounts:[...currencies.values()].map(c=>({currency:c.currency,total:c.total,services:[...c.services].map(([name,amount])=>({name,amount})).sort((a,b)=>Math.abs(b.amount)-Math.abs(a.amount))}))};
}
async function collect({token,teamId,projectId,now=new Date(),fetcher=fetch}){
 const {from,to}=range(now);if(from===to)return {status:'no_data',from,to,count:0,amounts:[],checkedAt:now.toISOString()};
 const url=new URL('https://api.vercel.com/v1/billing/charges');url.search=new URLSearchParams({from,to,teamId});
 const res=await fetcher(url,{headers:{Authorization:`Bearer ${token}`,Accept:'application/jsonl'},signal:AbortSignal.timeout(18000),redirect:'error'});
 if(!res.ok)throw Error('BILLING_HTTP_'+res.status);
 const result=await aggregate(res,projectId);
 return {...result,from,to,status:result.count?'ok':'no_data',checkedAt:now.toISOString()};
}
module.exports={range,aggregate,collect};

'use strict';
const {requireAdmin,json}=require('./_lib/auth');
const {collect,range}=require('./_lib/billing');
let cached=null,inflight=null,lastFailure=0;
module.exports=async(req,res)=>{
 if(req.method!=='GET')return json(res,405,{error:'METHOD_NOT_ALLOWED'});
 try{await requireAdmin(req);}catch(e){return json(res,e.statusCode||401,{error:'AUTH_REQUIRED'});}
 const token=process.env.SIGNAGE_BILLING_TOKEN,teamId=process.env.SIGNAGE_BILLING_TEAM_ID,projectId=process.env.SIGNAGE_BILLING_PROJECT_ID;
 if(!token||!teamId||!projectId)return json(res,200,{status:'not_configured'});
 const period=range(),key=`${projectId}:${period.from}:${period.to}`;
 if(cached?.key===key&&Date.now()-cached.at<86400000)return json(res,200,cached.data);
 if(Date.now()-lastFailure<60000)return json(res,503,{status:'unavailable',error:'RETRY_LATER'});
 try{
  if(!inflight)inflight=collect({token,teamId,projectId}).then(data=>{cached={key,at:Date.now(),data};return data;}).catch(e=>{lastFailure=Date.now();throw e;}).finally(()=>{inflight=null;});
  return json(res,200,await inflight);
 }catch(e){return json(res,502,{status:'unavailable',error:/^BILLING_HTTP_\d{3}$/.test(e.message)?e.message:'BILLING_FETCH_FAILED'});}
};

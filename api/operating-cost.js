'use strict';
// Retired: operational load is shown without external billing integration.
module.exports=(req,res)=>{res.statusCode=410;res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');res.end(JSON.stringify({error:'BILLING_DISABLED'}));};

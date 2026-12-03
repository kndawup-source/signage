'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const handler=require('../api/operating-cost');let result;const res={setHeader(){},end(s){result=JSON.parse(s)}};handler({method:'GET'},res);assert.equal(res.statusCode,410);assert.equal(result.error,'BILLING_DISABLED');
assert(!fs.readFileSync('js/superadmin.js','utf8').includes('/api/operating-cost'));console.log('Retired billing API contract passed');

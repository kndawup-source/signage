'use strict';
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync('js/superadmin.js','utf8');
const snippet=source.slice(source.indexOf('  const contractTypes='),source.indexOf('  function contractListLabel'));
const {contractStatus,contractTiming}=vm.runInNewContext(snippet+'\n({contractStatus,contractTiming})');
const c={contract_type:'annual',starts_on:'2026-01-01',ends_on:'2026-12-31'};
for(const [date,key,timing] of [['2025-12-31','neutral',''],['2026-11-30','active',''],['2026-12-01','renew','D-30'],['2026-12-31','renew','오늘 만료'],['2027-01-01','expired','만료 1일 경과']]){
 const status=contractStatus(c,date);assert.equal(status.key,key);assert.equal(contractTiming(status),timing);
}
assert.equal(contractStatus(undefined,'2026-12-01').key,'neutral');
assert.equal(contractStatus({...c,contract_type:'unregistered'},'2026-12-01').key,'neutral');
assert.match(source,/fetchAllRows\('site_contracts','\*','site_id'\)/);
console.log('Contract dates, expiry boundaries and query passed');

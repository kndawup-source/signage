'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../player-sw.js'),'utf8');
const ctx={self:{location:{origin:'https://example.com'},addEventListener(){}},URL,Request};
vm.createContext(ctx);vm.runInContext(source,ctx);
const key=u=>vm.runInContext('runtimeKey(new Request('+JSON.stringify(u)+')).url',ctx);
assert.notEqual(key('https://example.com/js/player.js?v=2.36.9&r=7'),key('https://example.com/js/player.js?v=2.36.9&r=8'));
assert.ok(vm.runInContext('RUNTIME_CACHE.endsWith("-r"+ASSET_REV)',ctx));
console.log('SW cache revision isolation passed');

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../../src/preload.js'),'utf8');
function harness() {
  const calls=[], timers=new Map(); let serial=0;
  function el(){return {style:{},children:[],events:{},appendChild(c){this.children.push(c);},attachShadow(){this.shadow=el();return this.shadow;},setAttribute(){},addEventListener(k,f){this.events[k]=f;}};}
  const document=el(); document.documentElement=el(); document.createElement=el;
  const window=el(); window.top=window; window.innerWidth=1920; window.innerHeight=1080;
  const ctx=vm.createContext({window,document,location:{protocol:'https:',pathname:'/player.html'},require:()=>({contextBridge:{exposeInMainWorld(){throw Error('remote bridge exposed');}},ipcRenderer:{invoke:(...args)=>{calls.push(args);return Promise.resolve();}}}),setTimeout:(f,ms)=>{timers.set(++serial,{f,ms});return serial;},clearTimeout:id=>timers.delete(id)});
  vm.runInContext(source,ctx);window.events.DOMContentLoaded();
  const host=document.documentElement.children[0];
  const move=(x,y, trusted=true)=>document.events.pointermove({clientX:x,clientY:y,isTrusted:trusted,composedPath:()=>[]});
  const tick=ms=>{for(const [id,t] of [...timers])if(t.ms===ms&&timers.delete(id))t.f();};
  return {ctx,calls,host,move,tick,window,document};
}
test('corner requires genuine hover and remains hidden until dwell',()=>{const h=harness();assert.equal(h.host.style.display,'none');h.move(1900,10,false);h.tick(300);assert.equal(h.host.style.display,'none');h.move(100,100);h.tick(300);assert.equal(h.host.style.display,'none');h.move(1900,10);assert.equal(h.host.style.display,'none');h.tick(300);assert.equal(h.host.style.display,'block');});
test('leaving the corner before dwell cancels; leaving visible toolbar hides after delay',()=>{const h=harness();h.move(1900,10);h.move(100,100);h.tick(300);assert.equal(h.host.style.display,'none');h.move(1900,10);h.tick(300);h.move(100,100);assert.equal(h.host.style.display,'block');h.tick(500);assert.equal(h.host.style.display,'none');});
test('toolbar ignores synthetic clicks and sends only narrow control action for trusted clicks',()=>{const h=harness();h.move(1900,10);h.tick(300);const close=h.host.shadow.children[0].children.find(b=>b.textContent==='×');close.events.click({isTrusted:false});assert.equal(h.calls.length,0);close.events.click({isTrusted:true,stopPropagation(){}});assert.deepEqual(h.calls,[['output:control','hide']]);assert.equal(h.host.style.display,'none');});
test('toolbar hides on blur and cancels pending hover',()=>{const h=harness();h.move(1900,10);h.window.events.blur();h.tick(300);assert.equal(h.host.style.display,'none');h.move(1900,10);h.tick(300);h.window.events.blur();assert.equal(h.host.style.display,'none');});

test('trusted stop control stops output but does not request app exit',()=>{const h=harness();h.move(1900,10);h.tick(300);const stop=h.host.shadow.children[0].children.find(b=>b.textContent==='■');assert.ok(stop);stop.events.click({isTrusted:false});assert.deepEqual(h.calls,[]);stop.events.click({isTrusted:true,stopPropagation(){}});assert.deepEqual(h.calls,[['output:control','stop']]);});

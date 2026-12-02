'use strict';
const assert=require('node:assert/strict');
const {File}=require('node:buffer');
const helper=require('../js/image-content');
const image=new File([Buffer.from('mock')],'notice.PNG',{type:'image/png'});
assert(helper.isImage(image));for(const name of ['a.JPG','a.jpeg','a.webp','x.MP4'])assert(helper.isSupported({name}));
for(const name of ['a.svg','a.gif','a.exe','a.png.exe'])assert(!helper.isSupported({name}));
for(const sec of [0,2,121,3.5,NaN])assert.throws(()=>helper.validateOptions(sec,'contain'));
assert.throws(()=>helper.validateOptions(10,'bad'));helper.validateOptions(3,'contain');helper.validateOptions(120,'cover');
let lastDraw,bitmapClosed=0,frameClosed=0,encoderClosed=0,configSupported=true,simulateDrop=false;
global.createImageBitmap=async()=>({width:1000,height:1000,close(){bitmapClosed++}});
global.document={createElement:()=>({width:0,height:0,getContext:()=>({fillRect(){},drawImage(...args){if(args.length===5&&typeof args[0].close==='function')lastDraw=args.slice(1)}}),toDataURL:()=> 'data:image/jpeg;base64,AAAA'})};
global.VideoFrame=class{constructor(canvas,options){this.timestamp=options.timestamp;}close(){frameClosed++}};
global.VideoEncoder=class{
 static async isConfigSupported(){return {supported:configSupported}}
 constructor(callbacks){this.c=callbacks;this.encodeQueueSize=0;this.n=0;}
 configure(c){assert.equal(c.codec,'avc1.420028')}
 encode(f,o){this.n++;if(simulateDrop&&this.n===2)return;this.c.output({type:o.keyFrame?'key':'delta',timestamp:f.timestamp,byteLength:5,copyTo(a){a.set([0,0,0,1,0x65])}},this.n===1?{decoderConfig:{description:Uint8Array.from([1,66,0,40,255,225])}}:undefined)}
 async flush(){}
 close(){encoderClosed++}
};
(async()=>{
 let progress=0;
 const result=await helper.convert(image,{seconds:3,fit:'contain',onProgress:x=>progress=x});
 assert.equal(result.duration,3);assert.equal(result.file.type,'video/mp4');assert.equal(result.file.name,'notice.mp4');assert.equal(progress,1);assert.equal(frameClosed,15);assert.deepEqual(lastDraw,[420,0,1080,1080]);
 const data=Buffer.from(await result.file.arrayBuffer());assert.equal(data.toString('ascii',4,8),'ftyp');assert(data.includes(Buffer.from('avcC')));assert(data.includes(Buffer.from('mdat')));
 await helper.convert(image,{seconds:3,fit:'cover'});assert.deepEqual(lastDraw,[0,-420,1920,1920]);
 configSupported=false;await assert.rejects(()=>helper.convert(image,{seconds:3}),/H.264/);configSupported=true;
 simulateDrop=true;await assert.rejects(()=>helper.convert(image,{seconds:3}),/프레임이 누락/);simulateDrop=false;
 assert.equal(bitmapClosed,4);assert.equal(encoderClosed,3);
 await assert.rejects(()=>helper.convert(new File(['x'],'bad.svg'),{seconds:3}),/이미지/);
 console.log('PASS: format allowlist, duration bounds, contain/cover geometry, frame timing, generated MP4, unsupported encoder, dropped frame, resource cleanup');
})().catch(e=>{console.error(e);process.exitCode=1});

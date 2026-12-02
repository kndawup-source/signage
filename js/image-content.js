/* Still-image import. Encode locally to the existing H.264/MP4 playback contract.
 * No original image or encoder data is sent to an external service. */
(function(root){
  'use strict';
  const ascii=s=>Uint8Array.from(s,c=>c.charCodeAt(0));
  const bytes=(...v)=>Uint8Array.from(v);
  const zero=n=>new Uint8Array(n);
  const num=(n,k)=>{const a=new Uint8Array(k);for(let i=k-1;i>=0;i--){a[i]=n%256;n=Math.floor(n/256);}return a;};
  const u16=n=>num(n,2),u32=n=>num(n,4);
  function concat(...parts){const a=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let offset=0;for(const p of parts){a.set(p,offset);offset+=p.length;}return a;}
  const box=(type,...parts)=>{const data=concat(...parts);return concat(u32(data.length+8),ascii(type),data);};
  const full=(type,flags,...parts)=>box(type,u32(flags),...parts);
  const matrix=concat(u32(65536),u32(0),u32(0),u32(0),u32(65536),u32(0),u32(0),u32(0),u32(0x40000000));
  const imageExt=/\.(?:jpe?g|png|webp)$/i;
  function isImage(file){return imageExt.test(String(file?.name||''));}
  function isSupported(file){return isImage(file)||/\.mp4$/i.test(String(file?.name||''));}
  function validateOptions(seconds,fit){if(!Number.isInteger(seconds)||seconds<3||seconds>120)throw new Error('이미지 표시 시간은 3~120초로 입력하세요.');if(!['contain','cover'].includes(fit))throw new Error('이미지 화면 비율 설정이 올바르지 않습니다.');}
  // Constant frame duration and no B-frames (baseline AVC). One video track, one chunk.
  function makeMp4(samples,avcC,width,height,fps){
    if(!samples.length||!samples[0].key||!avcC?.length||!Number.isInteger(fps)||fps<1||1000%fps)throw new Error('MP4 인코딩 결과가 올바르지 않습니다.');
    const step=1000/fps,duration=samples.length*step;
    const ftyp=box('ftyp',ascii('isom'),u32(512),ascii('isomiso2avc1mp41'));
    const mvhd=full('mvhd',0,zero(8),u32(1000),u32(duration),u32(65536),u16(256),zero(10),matrix,zero(24),u32(2));
    const tkhd=full('tkhd',7,zero(8),u32(1),u32(0),u32(duration),zero(8),zero(8),matrix,u32(width*65536),u32(height*65536));
    const mdhd=full('mdhd',0,zero(8),u32(1000),u32(duration),u16(0x55c4),u16(0));
    const hdlr=full('hdlr',0,u32(0),ascii('vide'),zero(12),ascii('VideoHandler\0'));
    const avc1=box('avc1',zero(6),u16(1),zero(16),u16(width),u16(height),u32(0x00480000),u32(0x00480000),u32(0),u16(1),zero(32),u16(24),u16(65535),box('avcC',avcC));
    const stsd=full('stsd',0,u32(1),avc1);
    const stts=full('stts',0,u32(1),u32(samples.length),u32(step));
    const stsc=full('stsc',0,u32(1),u32(1),u32(samples.length),u32(1));
    const stsz=full('stsz',0,u32(0),u32(samples.length),...samples.map(s=>u32(s.data.length)));
    const keys=samples.map((s,i)=>s.key?i+1:0).filter(Boolean);
    const stss=full('stss',0,u32(keys.length),...keys.map(u32));
    function moov(offset){const stco=full('stco',0,u32(1),u32(offset));const stbl=box('stbl',stsd,stts,stsc,stsz,stco,stss);const dinf=box('dinf',full('dref',0,u32(1),full('url ',1)));const minf=box('minf',full('vmhd',1,zero(8)),dinf,stbl);return box('moov',mvhd,box('trak',tkhd,box('mdia',mdhd,hdlr,minf)));}
    const header=moov(ftyp.length+moov(0).length+8);
    return concat(ftyp,header,box('mdat',...samples.map(s=>s.data)));
  }
  function bounded(promise,ms,message){let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(message)),ms);})]).finally(()=>clearTimeout(timer));}
  async function convert(file,{seconds=10,fit='contain',onProgress=()=>{}}={}){
    validateOptions(seconds,fit);
    if(!isImage(file)||!file.size||file.size>20*1024*1024)throw new Error('JPG·PNG·WebP 이미지는 20MB 이하만 가능합니다.');
    if(typeof VideoEncoder==='undefined'||typeof VideoFrame==='undefined'||typeof createImageBitmap==='undefined')throw new Error('이미지 변환은 최신 Chrome 또는 Edge에서 지원됩니다.');
    const bitmap=await createImageBitmap(file);
    let encoder,canvas;
    try{
      if(!bitmap.width||!bitmap.height||bitmap.width*bitmap.height>40000000)throw new Error('이미지 해상도가 너무 큽니다. (최대 4천만 픽셀)');
      const width=1920,height=1080,fps=5,step=1000000/fps;
      canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const ctx=canvas.getContext('2d',{alpha:false});if(!ctx)throw new Error('이미지 처리 기능을 사용할 수 없습니다.');
      ctx.fillStyle='#000';ctx.fillRect(0,0,width,height);
      const scale=(fit==='cover'?Math.max:Math.min)(width/bitmap.width,height/bitmap.height);
      const w=bitmap.width*scale,h=bitmap.height*scale;ctx.drawImage(bitmap,(width-w)/2,(height-h)/2,w,h);
      const thumb=document.createElement('canvas');thumb.width=320;thumb.height=180;thumb.getContext('2d').drawImage(canvas,0,0,320,180);
      const thumbnail=thumb.toDataURL('image/jpeg',.65);
      const config={codec:'avc1.420028',width,height,bitrate:1200000,framerate:fps,latencyMode:'realtime',avc:{format:'avc'}};
      if(!(await VideoEncoder.isConfigSupported(config)).supported)throw new Error('이 PC의 H.264 인코더를 사용할 수 없습니다. 최신 Chrome/Edge 또는 다른 관리 PC를 사용하세요.');
      const samples=[];let avcC=null,encodingError=null,encodedBytes=0;
      encoder=new VideoEncoder({output(chunk,metadata){if(metadata?.decoderConfig?.description){const next=new Uint8Array(metadata.decoderConfig.description);if(avcC&&String(avcC)!==String(next))encodingError=new Error('변환 중 인코더 형식이 변경되었습니다.');avcC=next;}encodedBytes+=chunk.byteLength;if(encodedBytes>64*1024*1024){encodingError=new Error('변환 영상 크기가 너무 큽니다. 표시 시간을 줄이세요.');return;}const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);samples.push({data,key:chunk.type==='key',timestamp:chunk.timestamp});},error(e){encodingError=e;}});
      encoder.configure(config);
      const count=seconds*fps;
      for(let i=0;i<count;i++){
        if(encodingError)throw encodingError;
        const frame=new VideoFrame(canvas,{timestamp:i*step,duration:step});try{encoder.encode(frame,{keyFrame:i%(fps*2)===0});}finally{frame.close();}
        if(encoder.encodeQueueSize>8||i===count-1){await bounded(encoder.flush(),30000,'이미지 변환 시간이 초과되었습니다. 다른 관리 PC에서 다시 시도하세요.');if(encodingError)throw encodingError;onProgress((i+1)/count);}
      }
      if(samples.length!==count||samples.some((s,i)=>s.timestamp!==i*step))throw new Error('인코딩 프레임이 누락되거나 순서가 바뀌었습니다.');
      const data=makeMp4(samples,avcC,width,height,fps);
      const video=new File([data],file.name.replace(imageExt,'.mp4'),{type:'video/mp4'});
      return {file:video,duration:seconds,thumbnail};
    }finally{try{encoder?.close();}catch(_){}bitmap.close();if(canvas){canvas.width=1;canvas.height=1;}}
  }
  const api={isImage,isSupported,validateOptions,makeMp4,convert};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.SignageImageContent=api;
})(typeof globalThis!=='undefined'?globalThis:this);

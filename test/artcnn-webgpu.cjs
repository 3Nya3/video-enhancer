// Development-only ArtCNN conformance: runs the WGSL compositor port (and the
// WebGL2 port) in Playwright Chromium and compares the 2x luma it produces
// with test/artcnn-reference.py (float64 NumPy, same weights, edge padding).
// Headless WebGPU uses SwiftShader; this measures arithmetic, not speed.
// Requires playwright (Chromium) and python3 with numpy. Run: node test/artcnn-webgpu.cjs
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),cp=require('node:child_process');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..');
// Features are stored as half floats between layers, as upstream does when
// float16 is available; outputs are compared before 8-bit composition.
const tolerance={max:4/255,mean:.25/255};
function fixture(w,h){let seed=12345;const random=()=>(seed=(seed*1103515245+12345)>>>0)/4294967296,pixels=new Uint8Array(w*h*4);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=(y*w+x)*4;let v=96+60*Math.sin(x*.21)*Math.cos(y*.17);
  if(x>w*.55)v=(Math.floor(x/4)+Math.floor(y/4))%2?224:40;if(Math.abs(x-y*1.3-10)<1.2)v=250;if(y>h*.7&&x<w*.4)v=(x*7+y*3)%23<11?30:200;v+=12*(random()-.5);
  pixels[i]=Math.max(0,Math.min(255,Math.round(v+18*Math.sin(y*.3))));pixels[i+1]=Math.max(0,Math.min(255,Math.round(v)));pixels[i+2]=Math.max(0,Math.min(255,Math.round(v-25*Math.cos(x*.2))));pixels[i+3]=255;}
 return pixels;}
function luma(pixels,w,h){const out=new Float32Array(w*h);for(let i=0;i<w*h;i++)out[i]=pixels[i*4]/255*.2126+pixels[i*4+1]/255*.7152+pixels[i*4+2]/255*.0722;return out;}
async function run({pixels,sw,sh}){
 const half=n=>{const s=n&0x8000?-1:1,e=(n>>10)&31,m=n&1023;return e===0?s*m*2**-24:e===31?(m?NaN:s*Infinity):s*(1+m/1024)*2**(e-15);};
 if(!navigator.gpu)throw new Error('WebGPU unavailable');const adapter=await navigator.gpu.requestAdapter();if(!adapter)throw new Error('WebGPU adapter unavailable');
 const device=await adapter.requestDevice(),errors=[];device.addEventListener('uncapturederror',event=>errors.push(event.error.message));
 const [lut,artcnn]=await Promise.all(['/third_party/ravu-lite/ravu-lite-lut3.bin','/third_party/artcnn/artcnn-c4f16.bin'].map(async url=>new Float32Array(await (await fetch(url)).arrayBuffer())));
 const base=document.createElement('canvas');base.width=sw*2;base.height=sh*2;document.body.append(base);
 const compositor=await VENeuralCompositor.create(device,base,{captureMode:'rgba',lut,artcnn});
 const texture=device.createTexture({size:[sw,sh],format:'rgba8unorm',usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});device.queue.writeTexture({texture},new Uint8Array(pixels),{bytesPerRow:sw*4},[sw,sh]);
 async function read(texture,w,h,bytes){const stride=Math.ceil(w*bytes/256)*256,buffer=device.createBuffer({size:stride*h,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const encoder=device.createCommandEncoder();encoder.copyTextureToBuffer({texture},{buffer,bytesPerRow:stride},[w,h]);device.queue.submit([encoder.finish()]);await buffer.mapAsync(GPUMapMode.READ);const out=new Uint8Array(buffer.getMappedRange()).slice();buffer.unmap();buffer.destroy();return {out,stride};}
 const result={};
 for(const algorithm of ['artcnn','ravu']){
  for(const strength of [.65,0]){
   device.pushErrorScope('validation');if(!compositor.render({texture},sw,sh,{algorithm,strength}))throw new Error(algorithm+' render refused');await compositor.whenIdle();
   const error=await device.popErrorScope();if(error)throw new Error(algorithm+': '+error.message);
  }
  // Unflip RAVU's packed layout: component parity.x*2+parity.y of row h-1-y.
  const shape=[...compositor.shapes.values()].at(-1),{out,stride}=await read(shape.packed,sw,sh,8),view=new DataView(out.buffer),luma=new Array(sw*sh*4);
  for(let y=0;y<sh;y++)for(let x=0;x<sw;x++)for(let py=0;py<2;py++)for(let px=0;px<2;px++){const row=sh-1-y,component=px*2+(1-py);luma[(y*2+py)*sw*2+x*2+px]=half(view.getUint16(row*stride+x*8+component*2,true));}
  // End to end at exactly 2x: compose samples packed texel centres, so the
  // 8-bit output luma must follow the network output (chroma kept from source).
  const composed=await read(shape.output,sw*2,sh*2,4),display=new Array(sw*sh*4);
  for(let y=0;y<sh*2;y++)for(let x=0;x<sw*2;x++){const i=y*composed.stride+x*4;display[y*sw*2+x]=(composed.out[i]*.2126+composed.out[i+1]*.7152+composed.out[i+2]*.0722)/255;}
  result[algorithm]=luma;result[algorithm+'Display']=display;
 }
 await compositor.destroy();texture.destroy();base.remove();device.destroy();if(errors.length)throw new Error(errors.join('; '));return result;
}
async function runGl({pixels,sw,sh}){
 // Mirrors content.js: RGBA8 source without UNPACK_FLIP_Y, four RGBA16F MRT
 // targets per feature set, the last layer writing the packed RGBA16F target.
 const weights=new Float32Array(await (await fetch('/third_party/artcnn/artcnn-c4f16.bin')).arrayBuffer()),canvas=document.createElement('canvas'),gl=canvas.getContext('webgl2');
 if(!gl||!gl.getExtension('EXT_color_buffer_float'))throw new Error('WebGL2 RGBA16F targets unavailable');
 const vertex='#version 300 es\nlayout(location=0) in vec2 a_pos;\nvoid main(){gl_Position=vec4(a_pos,0.0,1.0);}';
 function program(fragment){const shader=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s));return s;};const p=gl.createProgram();gl.attachShader(p,shader(gl.VERTEX_SHADER,vertex));gl.attachShader(p,shader(gl.FRAGMENT_SHADER,fragment));gl.linkProgram(p);if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(p));return p;}
 function texture(float,data=null){const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);for(const [k,v]of [[gl.TEXTURE_MIN_FILTER,gl.NEAREST],[gl.TEXTURE_MAG_FILTER,gl.NEAREST],[gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE],[gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE]])gl.texParameteri(gl.TEXTURE_2D,k,v);gl.texImage2D(gl.TEXTURE_2D,0,float?gl.RGBA16F:gl.RGBA8,sw,sh,0,gl.RGBA,float?gl.HALF_FLOAT:gl.UNSIGNED_BYTE,data);return t;}
 function target(textures){const f=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,f);textures.forEach((t,i)=>gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0+i,gl.TEXTURE_2D,t,0));gl.drawBuffers(textures.map((_,i)=>gl.COLOR_ATTACHMENT0+i));if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error('incomplete framebuffer');return f;}
 const vao=gl.createVertexArray();gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
 const source=texture(false,new Uint8Array(pixels)),sets=[0,1].map(()=>[0,1,2,3].map(()=>texture(true))),packed=texture(true),targets=sets.map(target),packedTarget=target([packed]);
 const programs=__fvArtcnn.layers.map((_,layer)=>program(__fvArtcnn.fragment(layer,weights)));
 gl.viewport(0,0,sw,sh);
 programs.forEach((p,layer)=>{const input=sets[(layer+1)%2],output=layer===6?packedTarget:targets[layer%2];gl.bindFramebuffer(gl.FRAMEBUFFER,output);gl.useProgram(p);
  gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,source);gl.uniform1i(gl.getUniformLocation(p,'u_source'),0);
  for(let g=0;g<4;g++){gl.activeTexture(gl.TEXTURE1+g);gl.bindTexture(gl.TEXTURE_2D,layer?input[g]:null);gl.uniform1i(gl.getUniformLocation(p,'u_feature'+g),1+g);}
  gl.drawArrays(gl.TRIANGLES,0,3);});
 gl.bindFramebuffer(gl.FRAMEBUFFER,packedTarget);const data=new Float32Array(sw*sh*4);gl.readPixels(0,0,sw,sh,gl.RGBA,gl.FLOAT,data);if(gl.getError())throw new Error('WebGL error');
 const luma=new Array(sw*sh*4);for(let y=0;y<sh;y++)for(let x=0;x<sw;x++)for(let py=0;py<2;py++)for(let px=0;px<2;px++)luma[(y*2+py)*sw*2+x*2+px]=data[((sh-1-y)*sw+x)*4+px*2+1-py];
 return luma;
}
(async()=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'artcnn-webgpu-'));let browser,server;
 try{
  const files=new Set(['neural/webgpu-compositor.js','third_party/artcnn/artcnn-webgl2.js','third_party/ravu-lite/ravu-lite-lut3.bin','third_party/artcnn/artcnn-c4f16.bin']);
  server=http.createServer((req,res)=>{const file=req.url?.slice(1);if(files.has(file)){res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':'application/octet-stream');res.end(fs.readFileSync(path.join(root,file)));}else if(req.url==='/'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>ArtCNN conformance</title>');}else{res.statusCode=404;res.end();}});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  browser=await chromium.launch({args:['--enable-unsafe-webgpu','--enable-features=Vulkan','--use-angle=vulkan','--use-vulkan=swiftshader','--enable-unsafe-swiftshader']});
  const page=await browser.newPage(),pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
  await page.goto(`http://localhost:${server.address().port}/`);await page.addScriptTag({url:'/neural/webgpu-compositor.js'});await page.addScriptTag({url:'/third_party/artcnn/artcnn-webgl2.js'});
  const sw=96,sh=64,pixels=fixture(sw,sh),input=path.join(temp,'luma.f32'),output=path.join(temp,'reference.f32');
  fs.writeFileSync(input,Buffer.from(luma(pixels,sw,sh).buffer));
  const python=cp.spawnSync(process.env.PYTHON||'python3',[path.join(__dirname,'artcnn-reference.py'),input,String(sw),String(sh),output],{encoding:'utf8'});
  assert.equal(python.status,0,'NumPy reference failed: '+(python.error?.message||python.stderr));
  const buffer=fs.readFileSync(output),reference=new Float32Array(buffer.buffer,buffer.byteOffset,buffer.length/4);
  const result=await page.evaluate(run,{pixels:[...pixels],sw,sh});
  let max=0,total=0,ravuDiff=0,displayMax=0,displayTotal=0;for(let i=0;i<reference.length;i++){const delta=Math.abs(result.artcnn[i]-reference[i]);max=Math.max(max,delta);total+=delta;ravuDiff+=Math.abs(result.ravu[i]-reference[i]);const shown=Math.abs(result.artcnnDisplay[i]-reference[i]);displayMax=Math.max(displayMax,shown);displayTotal+=shown;}
  const summary={browser:browser.version(),backend:'SwiftShader (CPU)',size:`${sw}x${sh}->${sw*2}x${sh*2}`,maxAbs:max,meanAbs:total/reference.length,maxAbs255:max*255,meanAbs255:total/reference.length*255,ravuMeanAbsFromArtcnn255:ravuDiff/reference.length*255,displayMaxAbs255:displayMax*255,displayMeanAbs255:displayTotal/reference.length*255,tolerance};
  console.log('artcnn webgpu '+JSON.stringify(summary));
  const gl=await page.evaluate(runGl,{pixels:[...pixels],sw,sh});let glMax=0,glTotal=0;for(let i=0;i<reference.length;i++){const delta=Math.abs(gl[i]-reference[i]);glMax=Math.max(glMax,delta);glTotal+=delta;}
  console.log('artcnn webgl2 '+JSON.stringify({maxAbs255:glMax*255,meanAbs255:glTotal/reference.length*255}));
  assert.ok(glMax<=tolerance.max&&glTotal/reference.length<=tolerance.mean,'ArtCNN WebGL2 differs from the NumPy reference');
  assert.deepEqual(pageErrors,[]);
  assert.ok(max<=tolerance.max&&summary.meanAbs<=tolerance.mean,'ArtCNN WGSL differs from the NumPy reference');
  // 8-bit RGB output: quantization plus RGB clamping where chroma saturates.
  assert.ok(summary.displayMeanAbs255<=1,'Composed ArtCNN output does not follow the network luma');
  // Sanity: the comparison is meaningful only if RAVU is measurably different.
  assert.ok(summary.ravuMeanAbsFromArtcnn255>summary.meanAbs255*4,'RAVU and ArtCNN outputs are indistinguishable');
 }finally{try{await browser?.close();}finally{if(server?.listening)await new Promise(resolve=>server.close(resolve));fs.rmSync(temp,{recursive:true,force:true});}}
})().catch(error=>{console.error(error);process.exitCode=1;});

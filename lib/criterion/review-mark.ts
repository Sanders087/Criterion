import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,readSync,statSync} from 'node:fs';
import {dirname,isAbsolute,join} from 'node:path';
import {crc32,inflateSync} from 'node:zlib';

const pngHeader=Buffer.from('89504e470d0a1a0a','hex');
const maxBytes=2*1024*1024;
const maxSide=2048;
const maxInflated=(4*maxSide+1)*maxSide;

function requireValid(value:unknown):asserts value {
  if(!value)throw new Error('REVIEW_MARK_INVALID');
}

// One fixed, private filename next to the database. Only absence permits
// the legacy environment secret, never a broken or unreadable upload.
function fileSource() {
  const database=process.env.DATABASE_PATH;
  if(!database||!isAbsolute(database))return;
  const folder=dirname(database),file=join(folder,'review-mark.png');
  const info=lstatSync(file,{throwIfNoEntry:false});
  if(!info)return;
  requireValid(lstatSync(folder).isDirectory()&&info.isFile()&&info.nlink===1);
  requireValid(info.size>0&&info.size<=maxBytes);
  if(process.platform!=='win32') {
    requireValid(info.uid===process.getuid?.()&&(info.mode&0o077)===0&&(info.mode&0o400)!==0);
  }
  const key=[file,info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join(':');
  return {key,read:()=>{
    const fd=openSync(file,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
    try {
      const check=()=>{
        const current=fstatSync(fd);
        requireValid(current.isFile()&&current.nlink===1&&current.dev===info.dev&&current.ino===info.ino&&
          current.size===info.size&&current.mtimeMs===info.mtimeMs&&current.ctimeMs===info.ctimeMs);
      };
      check();
      const bytes=Buffer.alloc(info.size);
      for(let offset=0;offset<bytes.length;){
        const count=readSync(fd,bytes,offset,bytes.length-offset,null);
        requireValid(count>0);
        offset+=count;
      }
      check();
      return bytes;
    } finally {closeSync(fd);}
  }};
}

function source(isTest:boolean) {
  if(isTest===true) {
    const file=join(process.cwd(),'tests','fixtures','review-test.png');
    requireValid(statSync(file).size<=maxBytes);
    return {key:'',read:()=>readFileSync(file)};
  }
  requireValid(isTest===false);
  const upload=fileSource();
  if(upload)return upload;
  const encoded=process.env.CRITERION_REVIEW_MARK_BASE64;
  if(!encoded)return;
  requireValid(encoded.length<=4*Math.ceil(maxBytes/3));
  return {key:createHash('sha256').update(encoded).digest('hex'),read:()=>{
    const png=Buffer.from(encoded,'base64');
    // Node's Base64 decoder otherwise tolerates bad padding and stray characters.
    requireValid(png.toString('base64')===encoded);
    return png;
  }};
}

function paeth(left:number,up:number,diagonal:number) {
  const p=left+up-diagonal;
  const a=Math.abs(p-left),b=Math.abs(p-up),c=Math.abs(p-diagonal);
  return a<=b && a<=c ? left : b<=c ? up : diagonal;
}

// Restore the filtered RGBA bytes in place. The compressed bytes cannot tell
// whether a valid alpha channel is completely transparent or fully opaque.
function checkPixels(data:Buffer,width:number,height:number) {
  const stride=1+4*width;
  const expected=stride*height;
  requireValid(expected<=maxInflated);
  // Node returns both values with info:true, even where @types/node says Buffer.
  const decoded=inflateSync(data,{info:true,maxOutputLength:expected}) as unknown as {
    buffer:Buffer;engine:{bytesWritten:number};
  };
  const raw=decoded.buffer;
  requireValid(raw.length===expected && decoded.engine.bytesWritten===data.length);
  let clear=0,visible=0;
  for(let row=0;row<raw.length;row+=stride) {
    const filter=raw[row];
    requireValid(filter<=4);
    for(let i=row+1;i<row+stride;i++) {
      const left=i>row+4 ? raw[i-4] : 0;
      const up=row ? raw[i-stride] : 0;
      const diagonal=row && i>row+4 ? raw[i-stride-4] : 0;
      if(filter===1)raw[i]+=left;
      if(filter===2)raw[i]+=up;
      if(filter===3)raw[i]+=(left+up)>>>1;
      if(filter===4)raw[i]+=paeth(left,up,diagonal);
      if((i-row)%4===0) {
        const alpha=raw[i];
        if(alpha===0)clear++;
        // Contrast against a white sheet after alpha compositing.
        if(alpha*(255-Math.min(raw[i-3],raw[i-2],raw[i-1]))>=16*255)visible++;
      }
    }
  }
  const pixels=width*height;
  requireValid(clear>=pixels/100 && visible>=pixels/1000);
}

// Accept one static, non-interlaced, 8-bit RGBA image. Pass only the verified
// IHDR, contiguous IDAT chunks and IEND to PDFKit, never unrelated metadata.
function validate(png:Buffer) {
  requireValid(png.length<=maxBytes && png.subarray(0,8).equals(pngHeader));
  let width=0,height=0,closed=false,chunks=0;
  const payloads:Buffer[]=[],clean:Buffer[]=[pngHeader];
  for(let pos=8;pos<png.length;) {
    requireValid(++chunks<=2048 && pos+12<=png.length);
    const length=png.readUInt32BE(pos),end=pos+8+length;
    requireValid(end+4<=png.length && png.readUInt32BE(end)===crc32(png.subarray(pos+4,end)));
    const kind=png.toString('latin1',pos+4,pos+8);
    const data=png.subarray(pos+8,end),chunk=png.subarray(pos,end+4);
    if(pos===8) {
      requireValid(kind==='IHDR' && length===13);
      width=data.readUInt32BE(0);
      height=data.readUInt32BE(4);
      requireValid(width>0 && width<=maxSide && height>0 && height<=maxSide);
      requireValid(data[8]===8 && data[9]===6 && data[10]===0 && data[11]===0 && data[12]===0);
      clean.push(chunk);
    } else if(kind==='IDAT') {
      requireValid(!closed);
      payloads.push(data);
      clean.push(chunk);
    } else if(kind==='IEND') {
      requireValid(length===0 && end+4===png.length && payloads.length>0);
      checkPixels(Buffer.concat(payloads),width,height);
      clean.push(chunk);
      return Buffer.concat(clean);
    } else {
      requireValid(/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(kind) && !['acTL','fcTL','fdAT','tRNS'].includes(kind));
      if(payloads.length)closed=true;
    }
    pos=end+4;
  }
  throw new Error('REVIEW_MARK_INVALID');
}

export type ReviewMarkStatus='ready'|'missing'|'invalid';

// Availability is requested on every workspace load. Decode a given PNG once,
// but revalidate the actual source on every issue and after secret rotation.
// Cache only successful validation and metadata, never image bytes or I/O errors.
let readyKey:string|undefined;
export function reviewMarkStatus(isTest:boolean):ReviewMarkStatus {
  try {
    const input=source(isTest);
    if(!input)return 'missing';
    if(!isTest&&input.key===readyKey)return 'ready';
    validate(input.read());
    if(!isTest)readyKey=input.key;
    return 'ready';
  } catch {return 'invalid';}
}

export function reviewMark(isTest:boolean):Uint8Array {
  try {
    const input=source(isTest);
    requireValid(input);
    return validate(input.read());
  } catch {
    // Never expose the secret, filesystem details or decompressor diagnostics.
    throw new Error('REVIEW_MARK_INVALID');
  }
}

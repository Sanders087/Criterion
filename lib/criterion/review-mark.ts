import {createHash} from 'node:crypto';
import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {crc32,inflateSync} from 'node:zlib';

const pngHeader=Buffer.from('89504e470d0a1a0a','hex');
const maxBytes=2*1024*1024;
const maxSide=2048;
const maxInflated=(4*maxSide+1)*maxSide;

function requireValid(value:unknown):asserts value {
  if(!value)throw new Error('REVIEW_MARK_INVALID');
}

function source(isTest:boolean) {
  if(isTest===true) {
    const file=join(process.cwd(),'tests','fixtures','review-test.png');
    requireValid(statSync(file).size<=maxBytes);
    return readFileSync(file);
  }
  requireValid(isTest===false);
  const encoded=process.env.CRITERION_REVIEW_MARK_BASE64;
  requireValid(encoded && encoded.length<=4*Math.ceil(maxBytes/3));
  const png=Buffer.from(encoded,'base64');
  // Node's Base64 decoder otherwise tolerates bad padding and stray characters.
  requireValid(png.toString('base64')===encoded);
  return png;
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
// Only a digest and the result are retained. The test file never uses this cache.
let cached:{digest:string;status:ReviewMarkStatus}|undefined;
export function reviewMarkStatus(isTest:boolean):ReviewMarkStatus {
  const encoded=isTest?undefined:process.env.CRITERION_REVIEW_MARK_BASE64;
  let digest:string|undefined;
  if(!isTest){
    if(!encoded)return 'missing';
    if(encoded.length>4*Math.ceil(maxBytes/3))return 'invalid';
    digest=createHash('sha256').update(encoded).digest('hex');
    if(cached?.digest===digest)return cached.status;
  }
  let status:ReviewMarkStatus;
  try {reviewMark(isTest);status='ready';}
  catch {status='invalid';}
  if(digest)cached={digest,status};
  return status;
}

export function reviewMark(isTest:boolean):Uint8Array {
  try {
    return validate(source(isTest));
  } catch {
    // Never expose the secret, filesystem details or decompressor diagnostics.
    throw new Error('REVIEW_MARK_INVALID');
  }
}

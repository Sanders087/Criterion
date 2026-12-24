import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chmodSync,linkSync,mkdtempSync,mkdirSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {reviewMark,reviewMarkStatus} from '../lib/criterion/review-mark.ts';

const header=Buffer.from('89504e470d0a1a0a','hex');
const raw=Buffer.from([0,0,0,0,0,20,45,165,220,0,0,0,0,0,20,45,165,220]);
const error={name:'Error',message:'REVIEW_MARK_INVALID'};
function chunk(type:string,data:Uint8Array=Buffer.alloc(0)) {
  const size=Buffer.alloc(4),crc=Buffer.alloc(4),body=Buffer.concat([Buffer.from(type),data]);
  size.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size,body,crc]);
}
function dimensions(width=2,height=2,options=[8,6,0,0,0]) {
  const data=Buffer.alloc(13);
  data.writeUInt32BE(width);
  data.writeUInt32BE(height,4);
  data.set(options,8);
  return chunk('IHDR',data);
}
const ihdr=dimensions(),idat=chunk('IDAT',deflateSync(raw)),end=chunk('IEND');
const valid=Buffer.concat([header,ihdr,idat,end]);
function image(bytes:Buffer) {
  return Buffer.concat([header,ihdr,chunk('IDAT',deflateSync(bytes)),end]);
}
function load(value?:string|Buffer,isTest=false) {
  // Replace the environment, without reading any actual configured mark.
  const env=process.env;
  const encoded=typeof value==='string'?value:value?.toString('base64');
  process.env={NODE_ENV:'test',CRITERION_REVIEW_MARK_BASE64:encoded};
  try {return reviewMark(isTest);}
  finally {process.env=env;}
}

test('sale readiness tracks mark changes, validates the PNG and keeps the test fixture separate',()=>{
  const env=process.env;
  process.env={NODE_ENV:'test'};
  try {
    assert.equal(reviewMarkStatus(false),'missing');
    assert.equal(reviewMarkStatus(true),'ready');
    process.env.CRITERION_REVIEW_MARK_BASE64='not an image';
    assert.equal(reviewMarkStatus(false),'invalid');
    process.env.CRITERION_REVIEW_MARK_BASE64=valid.toString('base64');
    assert.equal(reviewMarkStatus(false),'ready');
    assert.equal(reviewMarkStatus(false),'ready');
    process.env.CRITERION_REVIEW_MARK_BASE64=image(Buffer.alloc(raw.length)).toString('base64');
    assert.equal(reviewMarkStatus(false),'invalid');
    assert.equal(reviewMarkStatus(true),'ready');
    delete process.env.CRITERION_REVIEW_MARK_BASE64;
    assert.equal(reviewMarkStatus(false),'missing');
  } finally {process.env=env;}
});

test('private upload overrides Base64, tracks replacements and never signs test orders',t=>{
  const root=mkdtempSync(join(tmpdir(),'criterion-mark-')),file=join(root,'review-mark.png');
  const env=process.env;
  t.after(()=>{process.env=env;rmSync(root,{force:true,recursive:true});});
  process.env={NODE_ENV:'test',DATABASE_PATH:join(root,'criterion.sqlite')};
  const demo=reviewMark(true);
  assert.equal(reviewMarkStatus(false),'missing');
  writeFileSync(file,valid,{mode:0o600});
  assert.equal(reviewMarkStatus(false),'ready');
  assert.deepEqual(reviewMark(false),valid);
  assert.notDeepEqual(demo,valid);
  assert.deepEqual(reviewMark(true),demo);
  process.env.CRITERION_REVIEW_MARK_BASE64='broken';
  assert.equal(reviewMarkStatus(false),'ready');
  assert.deepEqual(reviewMark(false),valid);
  process.env.CRITERION_REVIEW_MARK_BASE64=valid.toString('base64');
  for(const bad of [Buffer.alloc(0),Buffer.from('bad'),Buffer.alloc(2*1024*1024+1)]){
    writeFileSync(file,bad);
    assert.equal(reviewMarkStatus(false),'invalid');
    assert.throws(()=>reviewMark(false),error);
    assert.deepEqual(reviewMark(true),demo);
  }
  unlinkSync(file);
  assert.equal(reviewMarkStatus(false),'ready');
  assert.deepEqual(reviewMark(false),valid);
  delete process.env.CRITERION_REVIEW_MARK_BASE64;
  assert.equal(reviewMarkStatus(false),'missing');
});

test('unsafe file types and permissions block signing even with a valid legacy mark',t=>{
  const root=mkdtempSync(join(tmpdir(),'criterion-mark-')),file=join(root,'review-mark.png');
  const env=process.env,target=join(root,'other.png');
  t.after(()=>{process.env=env;rmSync(root,{force:true,recursive:true});});
  process.env={NODE_ENV:'test',DATABASE_PATH:join(root,'test.sqlite'),CRITERION_REVIEW_MARK_BASE64:valid.toString('base64')};
  const invalid=()=>{
    assert.equal(reviewMarkStatus(false),'invalid');
    assert.throws(()=>reviewMark(false),error);
  };
  writeFileSync(target,valid,{mode:0o600});
  linkSync(target,file);
  invalid();
  unlinkSync(file);
  if(process.platform!=='win32'){
    symlinkSync(target,file);
    invalid();
    unlinkSync(target);
    invalid();
    unlinkSync(file);
    writeFileSync(file,valid);
    chmodSync(file,0o644);
    invalid();
    chmodSync(file,0o600);
    assert.equal(reviewMarkStatus(false),'ready');
    unlinkSync(file);
  }
  mkdirSync(file);
  invalid();
});

test('the test fixture never falls back to a real mark, production never falls back to the fixture',t=>{
  const root=mkdtempSync(join(tmpdir(),'criterion-mark-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  t.mock.method(process,'cwd',()=>root);
  assert.throws(()=>load(valid,true),error);
  const dir=join(root,'tests','fixtures');
  mkdirSync(dir,{recursive:true});
  const fixture=join(dir,'review-test.png');
  writeFileSync(fixture,valid);
  assert.deepEqual(load('invalid',true),valid);
  assert.throws(()=>load(),error);
  writeFileSync(fixture,'invalid');
  assert.throws(()=>load(valid,true),error);
  assert.deepEqual(load(valid),valid);
});

test('accepts contiguous IDAT chunks, strips unrelated metadata, requires canonical bounded Base64',()=>{
  const data=deflateSync(raw);
  const chunks=[chunk('IDAT',data.subarray(0,4)),chunk('IDAT',data.subarray(4))];
  const meta=chunk('tEXt',Buffer.from('Author\0synthetic'));
  assert.deepEqual(load(Buffer.concat([header,ihdr,meta,...chunks,end])),Buffer.concat([header,ihdr,...chunks,end]));
  for(const s of ['',valid.toString('base64')+'!','data:image/png;base64,'+valid.toString('base64'),
    valid.toString('base64')+'\n','A'.repeat(3*1024*1024)])assert.throws(()=>load(s),error);
});

test('rejects broken CRCs, non-static images, malformed chunks, missing or extra data',()=>{
  const corrupt=Buffer.from(valid);
  corrupt[32]^=1;
  for(const parts of [
    [corrupt],[header,idat,end],[header,ihdr,ihdr,idat,end],[header,ihdr,idat],[header,ihdr,end],
    [valid,Buffer.from([0])],[header,ihdr,idat,chunk('IEND',Buffer.from([1]))],
    [header,ihdr,chunk('acTL',Buffer.alloc(8)),idat,end],[header,ihdr,chunk('ZZZZ'),idat,end],
    [header,ihdr,idat,chunk('tEXt'),idat,end],[header,ihdr,chunk('tRNS'),idat,end],
    [header,ihdr,Buffer.from('ffffffff49444154','hex'),end],
  ])assert.throws(()=>load(Buffer.concat(parts)),error);
});

test('validates dimensions and RGBA8 mode, bounded exact decompression and PNG filter IDs',()=>{
  for(const wrong of [
    dimensions(0),dimensions(2049),dimensions(2,2049),
    ...[0,2,3,4].map(type=>dimensions(2,2,[8,type,0,0,0])),
    ...[[16,6,0,0,0],[8,6,1,0,0],[8,6,0,1,0],[8,6,0,0,1]].map(opts=>dimensions(2,2,opts)),
  ])assert.throws(()=>load(Buffer.concat([header,wrong,idat,end])),error);
  const badFilter=Buffer.from(raw);badFilter[9]=5;
  for(const bytes of [raw.subarray(1),badFilter,Buffer.concat([raw,Buffer.alloc(1024*1024)])])
    assert.throws(()=>load(image(bytes)),error);
  const data=deflateSync(raw);
  for(const payload of [data.subarray(0,-1),Buffer.concat([data,deflateSync(raw)]),Buffer.from('invalid')])
    assert.throws(()=>load(Buffer.concat([header,ihdr,chunk('IDAT',payload),end])),error);
});

test('decodes all five filters before deciding transparency and visibility on white paper',()=>{
  // The two rows contain identical pixels. After Up and Paeth the second row is all zeroes.
  for(const [filter,alpha] of [[0,[0,200,0,200]],[1,[0,200,0,200]],[2,[0,200,0,0]],
    [3,[0,200,0,100]],[4,[0,200,0,0]]] as const) {
    const bytes=Buffer.alloc(18);
    bytes[0]=bytes[9]=filter;
    [4,8,13,17].forEach((at,index)=>bytes[at]=alpha[index]);
    assert.deepEqual(load(image(bytes)),image(bytes));
  }
  for(const alpha of [[0,0,0,0],[255,255,255,255],[0,1,0,1],[190,190,190,190]]) {
    const bytes=Buffer.from(raw);
    [4,8,13,17].forEach((at,index)=>bytes[at]=alpha[index]);
    assert.throws(()=>load(image(bytes)),error);
  }
  // An opaque Sub-filtered row contains zero deltas. They are not a transparent background.
  const opaque=Buffer.from([1,0,0,0,255,0,0,0,0,1,0,0,0,255,0,0,0,0]);
  assert.throws(()=>load(image(opaque)),error);
  const white=Buffer.from(raw);
  white.fill(255,5,8);white.fill(255,14,17);
  assert.throws(()=>load(image(white)),error);
});

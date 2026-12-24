import {join} from 'node:path';
import PDFDocument from 'pdfkit';

type DocumentText = {title:string;sections:{id:string;title:string;content:string}[]};
type Block = {kind:Kind; left:string[]; right?:string[]; height:number; gap:number};
const styles = {
  title: {font:'bold', size:16, leading:21},
  heading: {font:'bold', size:12, leading:16},
  body: {font:'regular', size:11.5, leading:16},
  field: {font:'regular', size:10.5, leading:14},
};
type Kind = keyof typeof styles;
const maxBytes=5*1024*1024, maxPages=80;
const margin=62, top=57, footer=68, labelWidth=148, cellPadding=7;
// Reserve the same space before and after confirmation, without reading a
// private mark during preview. The full row in the template is 38.6 mm high.
const markGap=18, rowHeight=112, markSpace=rowHeight+markGap;
const graphemes=new Intl.Segmenter('ru',{granularity:'grapheme'});

function limit():never {throw new Error('REVIEW_PDF_LIMIT');}

// Validate the actual embedded face before layout. PDFKit otherwise replaces
// unknown characters with .notdef and still emits a seemingly valid document.
function checkGlyphs(pdf:PDFKit.PDFDocument,text:string) {
  const face=(pdf as unknown as {_font:{font:{hasGlyphForCodePoint:(code:number)=>boolean}}})._font.font;
  for(const char of new Set(text)) {
    if(!face.hasGlyphForCodePoint(char.codePointAt(0)!))throw new Error('REVIEW_PDF_UNSUPPORTED_GLYPH');
  }
}

// Break tokens such as long URLs only at grapheme boundaries, without adding hyphens.
function wrap(pdf:PDFKit.PDFDocument,text:string,width:number) {
  const result:string[]=[];
  let line='',space='';
  for(const token of text.match(/ +|[^ ]+/gu)??[]) {
    if(token.startsWith(' ')){space=token;continue;}
    if(line && (token.length+space.length>256 || pdf.widthOfString(line+space+token)>width)) {
      result.push(line);
      line='';
    }
    if(line)line+=space+token;
    else if(token.length<=256 && pdf.widthOfString(token)<=width)line=token;
    else {
      const chars=Array.from(graphemes.segment(token),part=>part.segment);
      for(let start=0;start<chars.length;) {
        let n=0, hi=Math.min(256,chars.length-start);
        while(n<hi) {
          const mid=Math.ceil((n+hi)/2);
          // Don't retain a full glyph layout for every rejected prefix.
          if(pdf.widthOfString(chars.slice(start,start+mid).join(''),{features:[]})<=width)n=mid;
          else hi=mid-1;
        }
        if(!n)limit();
        line=chars.slice(start,start+n).join('');
        start+=n;
        if(start<chars.length)result.push(line);
      }
    }
    space='';
  }
  if(line)result.push(line);
  return result;
}

function layout(pdf:PDFKit.PDFDocument,doc:DocumentText) {
  const width=pdf.page.width-2*margin;
  const height=pdf.page.height-top-footer;
  const blocks:Block[]=[];
  let lastSection=0;
  function add(kind:Kind,raw:string,gap:number) {
    const style=styles[kind];
    pdf.font(style.font).fontSize(style.size);
    checkGlyphs(pdf,raw);
    // Keep the label, its colon and the value in reading order. Other lines
    // span the full width of the details table, including standalone signatures.
    const pair=kind==='field'?raw.match(/^([^:]{1,34}:) +(.+)$/u):null;
    const inset=kind==='field'?2*cellPadding:0;
    const left=wrap(pdf,pair?pair[1]:raw,(pair?labelWidth:width)-inset);
    const right=pair?wrap(pdf,pair[2],width-labelWidth-inset):undefined;
    const count=Math.max(left.length,right?.length??0);
    if(!count)return;
    const heading=kind==='title'||kind==='heading';
    if(heading && count>10)limit();
    // Bound a single unbreakable paragraph or table row. Even very long
    // paragraphs keep at least two lines together across page boundaries.
    const size=heading?count:Math.ceil(count/Math.ceil(count/8));
    for(let i=0;i<count;) {
      const n=count-i===size+1&&size>2?size-1:Math.min(count-i,size);
      blocks.push({kind,left:left.slice(i,i+n),right:right?.slice(i,i+n),
        height:n*style.leading+(kind==='field'?10:0), gap:i?0:gap});
      if(blocks.length>maxPages*60)limit();
      i+=n;
    }
  }
  const lines=(value:string)=>value.replace(/\r\n?/g,'\n').replace(/\t/g,'    ').split('\n');
  for(const title of lines(doc.title))add('title',title,0);
  for(const section of doc.sections) {
    const start=blocks.length;
    if(section.id!=='parties') {
      for(const heading of lines(section.title))add('heading',heading,blocks.length===start?16:0);
    }
    let blank=false;
    for(const text of lines(section.content)) {
      if(!text || /^ +$/.test(text)){blank=true;continue;}
      const field=section.id==='details';
      const prev=blocks.at(-1)?.kind;
      const gap=prev==='title'?15:prev==='heading'?8:blank?10:field?0:5;
      add(field?'field':'body',text,gap);
      blank=false;
    }
    if(start<blocks.length)lastSection=start;
  }
  if(!blocks.length)throw new Error('REVIEW_PDF_EMPTY');

  // Reserve the same space in the preview as in the final PDF. When possible,
  // keep the final section (typically all requisites) together with the mark.
  const sectionSize=blocks.slice(lastSection).reduce((sum,b)=>sum+b.height+b.gap,0);
  let tail=blocks.length-1;
  if(sectionSize<height*0.52)tail=lastSection;
  else if(tail>lastSection && blocks[tail].height<70)tail--;
  const pages:{block:Block;y:number}[][]=[[]];
  let used=0;
  for(let i=0;i<blocks.length;) {
    let end=i;
    while(end<blocks.length-1 && ['heading','title'].includes(blocks[end].kind))end++;
    if(end>=tail)end=blocks.length-1;
    const group=blocks.slice(i,end+1);
    const space=group.reduce((sum,b)=>sum+b.height+b.gap,0)+(end===blocks.length-1?markSpace:0);
    if(space-group[0].gap>height)limit();
    if(used && used+space>height) {
      if(pages.length===maxPages)limit();
      pages.push([]);
      used=0;
    }
    for(const block of group) {
      if(used)used+=block.gap;
      pages[pages.length-1].push({block,y:top+used});
      used+=block.height;
    }
    i=end+1;
  }
  return pages;
}

function draw(pdf:PDFKit.PDFDocument,doc:DocumentText,mark?:Uint8Array) {
  const pages=layout(pdf,doc);
  const width=pdf.page.width-2*margin;
  const foot=pdf.page.height-footer+24;
  const text=(s:string,x:number,y:number)=>pdf.text(s,x,y,{lineBreak:false});
  for(const [index,page] of pages.entries()) {
    if(index)pdf.addPage();
    for(const {block:b,y} of page) {
      const style=styles[b.kind];
      pdf.font(style.font).fontSize(style.size).fillColor('#151515');
      if(b.kind==='field') {
        pdf.lineWidth(0.55).strokeColor('#A5A5A5').rect(margin,y,width,b.height).stroke();
        if(b.right)pdf.moveTo(margin+labelWidth,y).lineTo(margin+labelWidth,y+b.height).stroke();
        b.left.forEach((s,i)=>text(s,margin+cellPadding,y+5+i*style.leading));
        b.right?.forEach((s,i)=>text(s,margin+labelWidth+cellPadding,y+5+i*style.leading));
      } else {
        for(const [i,s] of b.left.entries()) {
          const offset=b.kind==='body'?0:(width-pdf.widthOfString(s))/2;
          text(s,margin+offset,y+i*style.leading);
        }
      }
    }
    if(mark && index===pages.length-1) {
      const last=page[page.length-1];
      const png=Buffer.from(mark);
      // The validated IHDR contains the original width and height in pixels.
      // A wide PNG includes the logo, printed details and stamp as one unit.
      const fullRow=png.readUInt32BE(16)>=4*png.readUInt32BE(20);
      const boxWidth=fullRow?width:205;
      pdf.image(png,margin+width-boxWidth,last.y+last.block.height+markGap,
        {fit:[boxWidth,fullRow?rowHeight:100],align:fullRow?'center':'right',valign:'center'});
    }
    pdf.lineWidth(0.55).strokeColor('#BBBBBB').moveTo(margin,foot).lineTo(margin+width,foot).stroke();
    pdf.font('regular').fontSize(9).fillColor('#555555');
    const pageNumber=String(index+1)+' / '+pages.length;
    text(pageNumber,margin+(width-pdf.widthOfString(pageNumber))/2,foot+9);
  }
}

// Only server-provided, already validated PNG bytes are ever passed to image().
export async function reviewPdf(doc:DocumentText,mark?:Uint8Array):Promise<Uint8Array> {
  const length=doc.sections.reduce((n,s)=>n+s.title.length+s.content.length,doc.title.length);
  if(length>200_000 || (mark && mark.byteLength>maxBytes))limit();
  const fonts=join(process.cwd(),'node_modules','dejavu-fonts-ttf','ttf');
  const pdf=new PDFDocument({pdfVersion:'1.7',size:'A4',margin:0,info:{Creator:'Criterion'}});
  pdf.registerFont('regular',join(fonts,'DejaVuSerif.ttf'));
  pdf.registerFont('bold',join(fonts,'DejaVuSerif-Bold.ttf'));
  return new Promise((resolve,reject)=>{
    const chunks:Buffer[]=[];
    let size=0;
    pdf.on('data',(chunk:Buffer)=>{
      size+=chunk.length;
      if(size>maxBytes)pdf.destroy(new Error('REVIEW_PDF_LIMIT'));
      else chunks.push(chunk);
    });
    pdf.once('error',reject);
    pdf.once('end',()=>resolve(Buffer.concat(chunks)));
    try {
      draw(pdf,doc,mark);
      pdf.end();
    } catch(error) {
      pdf.destroy();
      reject(error);
    }
  });
}

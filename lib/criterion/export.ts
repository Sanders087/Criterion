import { documentText, type Contract } from './domain.ts';
import { sectionHeading, textRuns } from './format.ts';
const enc=new TextEncoder();
const xml=(s:string)=>s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]!));
function crc32(bytes:Uint8Array){let crc=0xffffffff;for(const b of bytes){crc^=b;for(let n=0;n<8;n++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)}return (crc^0xffffffff)>>>0}
function zip(files:Record<string,string>){
 const chunks:Uint8Array[]=[],central:Uint8Array[]=[];let offset=0;
 for(const [name,text] of Object.entries(files)){
 const filename=enc.encode(name),data=enc.encode(text),crc=crc32(data),head=new Uint8Array(30+filename.length),h=new DataView(head.buffer);
 h.setUint32(0,0x04034b50,true);h.setUint16(4,20,true);h.setUint32(14,crc,true);h.setUint32(18,data.length,true);h.setUint32(22,data.length,true);h.setUint16(26,filename.length,true);head.set(filename,30);
 const entry=new Uint8Array(46+filename.length),c=new DataView(entry.buffer);c.setUint32(0,0x02014b50,true);c.setUint16(4,20,true);c.setUint16(6,20,true);c.setUint32(16,crc,true);c.setUint32(20,data.length,true);c.setUint32(24,data.length,true);c.setUint16(28,filename.length,true);c.setUint32(42,offset,true);entry.set(filename,46);chunks.push(head,data);central.push(entry);offset+=head.length+data.length;
 }
 const size=central.reduce((n,c)=>n+c.length,0),end=new Uint8Array(22),e=new DataView(end.buffer);e.setUint32(0,0x06054b50,true);e.setUint16(8,central.length,true);e.setUint16(10,central.length,true);e.setUint32(12,size,true);e.setUint32(16,offset,true);
 const all=[...chunks,...central,end],result=new Uint8Array(all.reduce((n,c)=>n+c.length,0));let p=0;for(const b of all){result.set(b,p);p+=b.length}return result;
}
export function docx(doc:Pick<Contract,'title'|'sections'|'facts'>):Uint8Array{
 const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
 const run=(text:string,bold=false,title=false)=>`<w:r><w:rPr><w:rFonts w:ascii="${title?'Garamond':'Times New Roman'}" w:hAnsi="${title?'Garamond':'Times New Roman'}" w:cs="${title?'Garamond':'Times New Roman'}"/><w:b w:val="${bold?'1':'0'}"/><w:i w:val="0"/><w:u w:val="none"/><w:color w:val="000000"/><w:sz w:val="${title?36:24}"/><w:szCs w:val="${title?36:24}"/></w:rPr><w:t xml:space="preserve">${xml(text)}</w:t></w:r>`;
 const p=(text:string,kind:'body'|'heading'|'title'='body',sectionId='')=>`<w:p><w:pPr><w:pStyle w:val="${kind==='heading'?'ListParagraph':'Normal'}"/>${kind==='heading'?'<w:keepNext/>':''}<w:widowControl/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="0" w:right="0" w:firstLine="0"/><w:jc w:val="${kind==='body'?'both':'center'}"/></w:pPr>${kind==='title'?run(text,false,true):textRuns(text,doc,sectionId).map(r=>run(r.text,r.bold)).join('')||run('')}</w:p>`;
 const row=(content:string,gray=false)=>`<w:tr><w:tc><w:tcPr><w:tcW w:w="9355" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="${gray?'C8C8C8':'FFFFFF'}"/><w:vAlign w:val="center"/></w:tcPr>${content}</w:tc></w:tr>`;
 const separator=row('<w:p><w:pPr><w:pStyle w:val="Normal"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:p>',true);
 const rows=row(p(doc.title,'title'))+doc.sections.map(s=>separator+row((sectionHeading(s)?p(sectionHeading(s),'heading'):'')+s.content.split('\n').map(t=>p(t,'body',s.id)).join(''))).join('');
 const table=`<w:tbl><w:tblPr><w:tblW w:w="9355" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblInd w:w="0" w:type="dxa"/><w:tblBorders>${['top','left','bottom','right'].map(side=>`<w:${side} w:val="single" w:sz="6" w:color="000000"/>`).join('')}<w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders><w:tblCellMar><w:top w:w="90" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="9355"/></w:tblGrid>${rows}</w:tbl>`;
 const styles=`<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${ns}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="24"/><w:lang w:val="ru-RU"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="0" w:right="0" w:firstLine="0"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/><w:keepNext/></w:pPr></w:style></w:styles>`;
 return zip({'[Content_Types].xml':'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
 '_rels/.rels':'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
 'word/_rels/document.xml.rels':'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
 'word/styles.xml':styles,
 'word/document.xml':`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${ns}"><w:body>${table}<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="2160" w:right="850" w:bottom="1140" w:left="1701"/></w:sectPr></w:body></w:document>`});
}
export function download(doc:Contract,format:'docx'|'txt'){
 const data=format==='docx'?docx(doc):documentText(doc);const blob=new Blob([data as BlobPart],{type:format==='docx'?'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'text/plain;charset=utf-8'});downloadBlob(blob,`${doc.title}.${format}`);
}
export function downloadBlob(blob:Blob,filename:string){
 const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_');a.style.display='none';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
}

import { cpSync, mkdirSync, existsSync } from 'node:fs';
mkdirSync('.next/standalone/.next', { recursive: true });
cpSync('public', '.next/standalone/public', { recursive: true });
cpSync('.next/static', '.next/standalone/.next/static', { recursive: true });
// PDFKit reads the two embedded faces from disk in the standalone server.
for(const rel of ['LICENSE','ttf/DejaVuSerif.ttf','ttf/DejaVuSerif-Bold.ttf']){
  const font='node_modules/dejavu-fonts-ttf/'+rel;
  const target='.next/standalone/'+font;
  if(!existsSync(target))cpSync(font,target);
}

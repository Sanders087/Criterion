// Static regression check for application sources. This is not data-flow analysis
// or a network sandbox. Keep the intercepted-transport tests and egress policy.
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

// pnpm test runs from the application root, including in the Docker test stage.
const ts = createRequire(resolve('package.json'))('typescript');
const gateway = 'lib/server/ai-gateway.ts';
const health = 'lib/server/admin-health.ts';
const detector = 'lib/criterion/privacy-detector.ts';
const endpoint = 'https://api.openai.com/v1/chat/completions';
const modelPrefix = 'https://api.openai.com/v1/models/';
const transports = new Map([
  [gateway, ['POST','error']], [health, ['GET','manual']], [detector, ['POST','manual']],
]);

function restricted(file) {
  return transports.has(file) ||
    /^(?:app\/workspace|components\/(?:criterion-contract-sections|customer-documents|admin-templates))\.tsx$/.test(file) ||
    /^app\/api\/(documents|materials|workspace|admin\/templates)\//.test(file) ||
    /^lib\/(server\/ai-|criterion\/(ai[.-]|privacy[.-]|.*templates?\.|legal-|domain\.|export\.|server\.|app-error\.))/.test(file);
}

function inspect(file, text) {
  const tree = ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  const errors = [], checked = restricted(file), expected = transports.get(file);
  const flag = (node, code) => errors.push(file+':'+(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line+1)+' '+code);
  const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;
  let calls = 0, hostReferences = 0;
  if (tree.parseDiagnostics.length) errors.push(file+' parse error');
  function visit(node) {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && /api\.openai\.com/i.test(node.text)) {
      hostReferences++;
      if (!(file === gateway && node.text === endpoint || file === health && node.text === modelPrefix))
        flag(node,'unexpected provider reference');
    }
    if (checked) {
      // Only local modules and the current non-network dependencies are needed here.
      // Fail pending review on a new SDK, a built-in HTTP client or a dynamic name.
      let specifier;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
      if (ts.isExternalModuleReference(node)) specifier = node.expression;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
      if (specifier && !/^(?:\.\.?\/|@\/|(?:react|lucide-react|next\/link|next\/navigation|zod|drizzle-orm)$)/.test(literal(specifier) ?? ''))
        flag(node,'unexpected dependency');

      // Inspect identifiers as well as calls, so aliases and globalThis.fetch are covered.
      if ((ts.isIdentifier(node) && node.text === 'fetch') ||
          (ts.isElementAccessExpression(node) && literal(node.argumentExpression) === 'fetch')) {
        const call = node.parent;
        calls++;
        if (!expected || !ts.isCallExpression(call) || call.expression !== node || !ts.isIdentifier(node)) {
          flag(node,'unexpected fetch');
        } else {
          const [target, init] = call.arguments;
          if (!target || (file === gateway ? literal(target) !== endpoint : !ts.isIdentifier(target)))
            flag(call,'unexpected target');
          const props = init && ts.isObjectLiteralExpression(init) ? init.properties : [];
          const field = name => {
            const matches = props.filter(p=>p.name?.text===name);
            return matches.length===1 && ts.isPropertyAssignment(matches[0]) ? literal(matches[0].initializer) : undefined;
          };
          if (field('method') !== expected[0] || field('redirect') !== expected[1] ||
              props.some(p => ts.isSpreadAssignment(p) || p.name && ts.isComputedPropertyName(p.name)))
            flag(call,'unexpected request options');
        }
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(tree);
  if (expected && calls !== 1) errors.push(file+' requires exactly one fetch');
  if ((file===gateway || file===health) && hostReferences!==1) errors.push(file+' requires one provider reference');
  return errors;
}

test('Contract processing stays behind the reviewed transports and provider URLs', () => {
  const files = globSync(['{app,components,hooks,lib,db,public}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
    'instrumentation.ts','proxy.ts','next.config.ts']).map(file=>file.replaceAll('\\','/'));
  for (const required of [...transports.keys(),'lib/criterion/ai.ts','app/api/documents/route.ts','app/workspace.tsx'])
    assert.ok(files.includes(required),'Missing application source: '+required);
  assert.deepEqual(files.flatMap(file=>inspect(file,readFileSync(file,'utf8'))),[]);
});

test('Local AST controls reject a direct send, SDK imports and a different gateway host', () => {
  const file='lib/criterion/ai.ts';
  for (const snippet of ['fetch(destination)', 'globalThis.fetch(destination)', 'const f=globalThis["fetch"];',
    'import Client from "openai";','require("node:https");','import("undici");']) {
    assert.ok(inspect(file,snippet).length,snippet);
  }
  assert.ok(inspect('public/sample.js','const base = "https://api.openai.com";').length);
  assert.ok(inspect('app/workspace.tsx','const send = globalThis.fetch;').length);
  const send = url => 'fetch ( "'+url+'", {redirect: "error", method: "POST"} );';
  assert.deepEqual(inspect(gateway,send(endpoint)),[]);
  assert.ok(inspect(gateway,send('https://wrong.example.test/v1/chat/completions')).some(e=>e.endsWith('unexpected target')));
  assert.ok(inspect(gateway,send(endpoint)+send(endpoint)).some(e=>e.includes('exactly one fetch')));
});

// Verify exactly the committed revision. No release, live providers or access to a running database.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const dir=mkdtempSync(join(tmpdir(),'criterion-privacy-'));
const source=join(dir,'src');
const output=join(root,'outputs/privacy');
const runId=randomUUID();
const start=new Date().toISOString();
let step='initialization';

function run(program,args,{cwd=source,env={},status=0,marker}={}) {
  const result=spawnSync(program,args,{cwd,encoding:'utf8',env:{...process.env,...env},
    maxBuffer:64*1024*1024,timeout:15*60*1000,windowsHide:true});
  // Do not dump build logs or raw requests into CI artifacts.
  if(result.error || result.status!==status || (marker && !result.stderr.includes(marker))) {
    throw new Error('Unexpected outcome for '+program);
  }
  return result.stdout.trim();
}
const git=(...args)=>run('git',args,{cwd:root});
function cleanRevision() {
  git('diff','--quiet','HEAD','--');
  const untracked=git('ls-files','--others','--exclude-standard','--',
    'app','lib','components','hooks','tests','services','drizzle','db','scripts','public','deploy','.github/workflows');
  assert.equal(untracked,'');
  return git('rev-parse','--verify','HEAD');
}
function progress(name) { step=name;console.log('[privacy] '+step); }
function build(target) {
  progress('build '+target);
  const iid=join(dir,target+'.iid');
  run('docker',['buildx','build','--load','--progress=plain','--target',target,
    ...(target==='test'?['--no-cache-filter','test']:[]),'--iidfile',iid,'.']);
  const id=readFileSync(iid,'utf8').trim();
  assert.match(id,/^sha256:[a-f0-9]{64}$/);
  return run('docker',['image','inspect','--format','{{.Id}}',id]);
}
const digest=path=>createHash('sha256').update(readFileSync(join(source,path),'utf8').replaceAll('\r\n','\n')).digest('hex');
const save=summary=>writeFileSync(join(output,'ci-summary.json'),JSON.stringify({runId,start,...summary},null,2)+'\n');
let revision;
try {
  mkdirSync(output,{recursive:true});
  save({status:'running'});
  progress('clean committed source');
  revision=cleanRevision();
  if(process.env.GITHUB_ACTIONS==='true')assert.equal(revision,process.env.GITHUB_SHA);
  progress('local credentials outside version control');
  git('check-ignore','--no-index','--quiet','--','.env.ai.local');
  assert.equal(git('ls-files','--','.env.ai.local'),'');
  const archive=join(dir,'source.tar');
  mkdirSync(source);
  git('archive','--format=tar','--output='+archive,revision);
  run('tar',['-xf',archive]);
  progress('offline monitoring rules and alert scenarios');
  const promtool='prom/prometheus@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996';
  const rules=['run','--rm','--network=none','--read-only','--cap-drop=ALL','--tmpfs','/tmp:rw,noexec,nosuid,size=64m','--entrypoint','/bin/promtool',
    '--workdir','/rules','--mount','type=bind,source='+join(source,'deploy/monitoring')+',target=/rules,readonly',promtool];
  run('docker',[...rules,'check','rules','alerts.yml']);
  run('docker',[...rules,'test','rules','alerts.test.yml']);
  const test=build('test');
  progress('local credentials outside build context');
  assert.match(readFileSync(join(source,'.dockerignore'),'utf8'),/^(\*\*\/)?\.env\*\r?$/m);
  run('docker',['run','--rm','--network=none','--pull=never','--entrypoint','node',test,
    '-e',"if(require('node:fs').existsSync('/app/.env.ai.local')) process.exit(1)"]);
  progress('TypeScript');
  run('docker',['run','--rm','--network=none','--pull=never','--entrypoint','node',test,
    'node_modules/typescript/bin/tsc','--noEmit','--incremental','false']);
  progress('ESLint');
  run('docker',['run','--rm','--network=none','--pull=never','--entrypoint','node','--mount',
    'type=bind,source='+join(source,'eslint.config.mjs')+',target=/app/eslint.config.mjs,readonly',test,
    'node_modules/eslint/bin/eslint.js','.','--ignore-pattern','dist','--ignore-pattern','.next']);
  const runtime=build('runtime');
  progress('site, HTTP, detector, payments isolation, backup and restart');
  run(process.execPath,['tests/container-e2e.mjs'],{env:{CRITERION_TEST_IMAGE:runtime}});
  const check=build('privacy-check');
  const fixture='security-audit/fixtures/corpus.jsonl';
  const base=['run','--rm','--pull=never','--network=none','--read-only','--cap-drop=ALL',
    '--tmpfs','/tmp:rw,noexec,nosuid,size=64m',
    '--tmpfs','/app/outputs:rw,mode=700,uid=10001,gid=10001,size=16m',
    '--mount','type=bind,source='+join(source,fixture)+',target=/app/'+fixture+',readonly'];
  progress('detector and 340 round trips');
  run('docker',[...base,'--entrypoint','/opt/pii/bin/python',check,'-m','unittest','services.pii.test_pii','services.pii.test_integrity']);
  const benchmark=JSON.parse(run('docker',[...base,check,'scripts/privacy-benchmark.mjs']));
  assert.ok(benchmark.allChecksPassed && benchmark.typescriptRoundTrips===340 &&
    benchmark.metrics.fullyCoveredSpans===818 && benchmark.metrics.damagedKeepSpans===0);
  progress('additional contract examples and dialog prefixes');
  const extraLog=run('docker',[...base,check,'tests/privacy-holdout.mjs','--embedded-python']);
  const extra=extraLog.split(/\r?\n/).filter(line=>line.startsWith('HOLDOUT_SUMMARY '));
  assert.equal(extra.length,1);
  const holdout=JSON.parse(extra[0].slice('HOLDOUT_SUMMARY '.length));
  assert.ok(holdout.examples===36 && holdout.requests===45 && holdout.leaks===0 && holdout.changedTerms===0);
  assert.ok(holdout.precision?.requests===50 && holdout.precision.leaks===0 &&
    holdout.precision.changedCases<=10 && holdout.precision.changedTerms<=11);
  assert.ok(holdout.recheck?.examples===32 && holdout.recheck.requests===40 && holdout.recheck.leaks===0 &&
    holdout.recheck.secretRanges===24 && holdout.recheck.keepRanges===48 &&
    holdout.recheck.changedCases===3 && holdout.recheck.changedTerms===3);
  assert.deepEqual([holdout.typedTerms,holdout.precision.typedTerms,holdout.recheck.typedTerms],[0,11,3]);
  const command=[...base,check,'tests/privacy-corpus.mjs','--embedded-python'];
  progress('negative control');
  run('docker',[...command,'--reject-control'],{status:42,marker:'SYNTHETIC_LEAK_REJECTED'});
  progress('272 scenarios with isolated mock transport');
  const log=run('docker',command);
  const reports=log.split(/\r?\n/).filter(line=>line.startsWith('PRIVACY_SUMMARY '));
  assert.equal(reports.length,1);
  const counts=JSON.parse(reports[0].slice('PRIVACY_SUMMARY '.length));
  assert.equal(counts.fixtureHash,digest(fixture));
  assert.equal(counts.detectorHash,digest('services/pii/detector.py'));
  assert.ok(counts.cases===272 && counts.requests===816 && counts.leaks===0 && counts.restorationErrors===0);
  assert.equal(counts.maskedNegativeCases,10);
  assert.equal(counts.unexpectedMaskCases,0);
  assert.equal(counts.missingMaskCases,0);
  assert.equal(counts.plaintextCopyCases,0);
  assert.deepEqual([counts.businessCases,counts.businessSpans,counts.misclassifiedCases],[10,12,0]);
  assert.equal(cleanRevision(),revision);
  const summary={status:'passed',revision,runtime,check,test,negativeControl:'rejected',
    monitoring:{promtool,rules:digest('deploy/monitoring/alerts.yml'),scenarios:digest('deploy/monitoring/alerts.test.yml')},
    benchmarkCases:benchmark.typescriptRoundTrips,profile:'ru-contract-v2',
    weightsManifest:digest('services/pii/integrity.py'),dependencies:digest('services/pii/requirements.lock.txt'),
    nodeDependencies:digest('pnpm-lock.yaml'),holdout,...counts};
  save(summary);
  console.log(JSON.stringify(summary));
} catch {
  save({status:'failed',revision,step});
  console.error('Privacy checks failed at '+step+'. Reproduce the failed check locally.');
  process.exitCode=1;
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}

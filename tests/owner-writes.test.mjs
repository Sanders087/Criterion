import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openDatabase} from '../db/sqlite.mjs';
import {insertDocumentForActiveOwner, saveMaterialsForActiveOwner} from '../db/owner-writes.mjs';

test('a late document or materials write requires a currently active owner', t=>{
  const dir=mkdtempSync(join(tmpdir(),'criterion-owner-'));
  const client=openDatabase(join(dir,'case.sqlite')), admin=openDatabase(join(dir,'case.sqlite'));
  t.after(()=>{client.close();admin.close();rmSync(dir,{recursive:true,force:true});});
  const owner='fixture-account';
  admin.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind(owner,'fixture@example.test','hash','salt','recovery',0).run();
  const doc={id:'first',owner,title:'Fixture',kind:'services',stage:'interview',body:'{}',
    revision:0,createdAt:'1',updatedAt:'1',billingState:'unpaid',aiOperationsUsed:0};
  assert.equal(insertDocumentForActiveOwner(client,doc),true);
  assert.equal(saveMaterialsForActiveOwner(client,owner,'first','1'),true);
  assert.equal(saveMaterialsForActiveOwner(client,owner,'second','2'),true);

  for(const status of ['blocked','archived']){
    admin.prepare('UPDATE accounts SET status=? WHERE id=?').bind(status,owner).run();
    assert.equal(insertDocumentForActiveOwner(client,{...doc,id:'late-'+status}),false);
    assert.equal(saveMaterialsForActiveOwner(client,owner,'late-'+status,'3'),false);
    assert.equal(admin.prepare('SELECT body FROM materials WHERE owner=?').bind(owner).first().body,'second');
    assert.equal(admin.prepare('SELECT count(*) n FROM documents WHERE owner=?').bind(owner).first().n,1);
  }
  admin.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind('empty','removed@example.test','hash','salt','recovery',0).run();
  admin.prepare("UPDATE accounts SET status='archived' WHERE id='empty'").run();
  admin.prepare("DELETE FROM accounts WHERE id='empty'").run();
  assert.equal(insertDocumentForActiveOwner(client,{...doc,owner:'empty',id:'orphan'}),false);
  assert.equal(saveMaterialsForActiveOwner(client,'empty','orphan','4'),false);
  assert.equal(admin.prepare("SELECT 1 FROM documents WHERE owner='empty'").first(),null);
  assert.equal(admin.prepare("SELECT 1 FROM materials WHERE owner='empty'").first(),null);
});

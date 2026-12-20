import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeContract } from '../lib/criterion/domain.ts';
import { createTestApp } from './node-app.mjs';

const origin = 'https://criterion.test';
const session = 'a'.repeat(64);
const owner = 'privacy-pause';
const sections = ['parties', 'subject', 'price'].map((id, i) => ({
  id, title: 'Раздел ' + (i + 1), content: 'Сохранённое условие ' + (i + 1),
}));

async function checkPause(setting) {
  let outbound = 0;
  const app = await createTestApp({
    bindings: {
      AI_CONTENT_ENABLED: setting,
      OPENAI_API_KEY: 'synthetic-only',
      PII_ANALYZER_URL: 'http://127.0.0.1:8100/analyze',
      PII_ANALYZER_TOKEN: 'synthetic-detector-token-123456789',
      CRITERION_ADMIN_IDS: owner,
    },
    fetchMock: {
      async dispatch() {
        outbound++;
        throw new Error('Unexpected request during AI pause');
      },
    },
  });
  try {
    const db = app.database();
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(owner, owner + '@example.test', 'fixture', 'fixture', 'fixture', Date.now()).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(session).digest('hex'), owner, Date.now() + 60_000).run();

    async function request(path, method = 'GET', body, status = 200) {
      const response = await app.dispatchFetch(origin + path, {
        method,
        headers: { Origin: origin, cookie: '__Host-criterion_session=' + session, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      assert.equal(response.status, status, method + ' ' + path + ' with setting ' + String(setting));
      return response;
    }

    const workspace = await (await request('/api/workspace')).json();
    assert.equal(workspace.ai, false);
    const guest = await app.dispatchFetch(origin + '/api/documents', {
      method:'POST', headers:{Origin:origin, 'Content-Type':'application/json', 'X-Criterion-Guest':'1'},
      body:JSON.stringify({kind:'services',mode:'ai'}),
    });
    assert.equal(guest.status,503);
    assert.equal((await guest.json()).code,'AI_CONTENT_PAUSED');
    await request('/api/documents', 'POST', { kind: 'services', mode: 'ai' }, 503);
    assert.equal(db.prepare('SELECT count(*) AS n FROM documents').first().n, 0);

    // Both records predate the pause. The paid document has one AI operation left.
    const open = makeContract('services', 'ai');
    const paid = makeContract('services', 'ai');
    paid.stage = 'review';
    paid.sections = sections;
    const insert = db.prepare(`INSERT INTO documents
      (id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,ai_operations_used)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for (const doc of [open, paid]) {
      insert.bind(doc.id, owner, doc.title, doc.kind, doc.stage, JSON.stringify(doc), doc.revision,
        doc.createdAt, doc.updatedAt, doc === paid ? 'paid' : 'unpaid', doc === paid ? 1 : 0).run();
    }
    const openPath = '/api/documents/' + open.id;
    const paidPath = '/api/documents/' + paid.id;
    const snapshot = () => db.prepare(`SELECT id,body,revision,billing_state,ai_operations_used,lock_token,lock_until
      FROM documents ORDER BY id`).all().results;
    const form = await (await request('/api/documents', 'POST', { kind:'sale', mode:'form' }, 201)).json();
    const before = snapshot();
    await request('/api/documents/' + form.id, 'PATCH', { action:'generate', revision:form.revision }, 503);
    await request(openPath, 'PATCH', { action: 'message', revision: open.revision, text: 'Тестовое сообщение' }, 503);
    await request(openPath, 'PATCH', { action: 'generate', revision: open.revision }, 503);
    await request(paidPath, 'PATCH', { action: 'revise', revision: paid.revision, text: 'Измените срок' }, 503);
    await request(paidPath, 'PATCH', { action: 'review', revision: paid.revision }, 503);
    await request('/api/admin/templates', 'POST', { action: 'generate', kind: 'services', sections }, 503);
    assert.deepEqual(snapshot(), before);

    await request(openPath, 'PATCH', { action: 'save', revision: open.revision, context: 'Локальная правка' });
    const saved = await (await request(openPath)).json();
    assert.equal(saved.context, 'Локальная правка');
    assert.equal(saved.revision, open.revision + 1);
    const existing = await (await request(paidPath)).json();
    assert.deepEqual(existing.sections, sections);
    assert.equal(existing.billing.aiRemaining, 1);
    const download = await request(paidPath + '/export?format=txt');
    assert.ok((await download.text()).includes(sections[0].content));
    const local = await (await request(paidPath, 'PATCH', { action:'review', revision:paid.revision, localReview:true })).json();
    assert.equal(local.billing.aiRemaining, 1);
    assert.equal(outbound, 0);
  } finally {
    await app.dispose();
  }
}

for (const value of [undefined, '', 'false', 'TRUE', '1']) await checkPause(value);
console.log('AI pause passed: no outbound calls, saved revisions and quotas preserved, local access and export available.');

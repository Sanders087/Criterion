// The account may be archived or removed while the request body is being read.
// Check ownership in the statement that writes, including the UPDATE side of the upsert.
export function insertDocumentForActiveOwner(db, row) {
  const result=db.prepare(`INSERT INTO documents
    (id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,ai_operations_used)
    SELECT ?,id,?,?,?,?,?,?,?,?,? FROM accounts WHERE id=? AND status='active'`)
    .bind(row.id,row.title,row.kind,row.stage,row.body,row.revision,row.createdAt,row.updatedAt,
      row.billingState,row.aiOperationsUsed,row.owner).run('document.create');
  return result.meta.changes === 1;
}

export function saveMaterialsForActiveOwner(db, owner, body, updatedAt) {
  const result=db.prepare(`INSERT INTO materials(owner,body,updated_at)
    SELECT id,?,? FROM accounts WHERE id=? AND status='active'
    ON CONFLICT(owner) DO UPDATE SET body=excluded.body,updated_at=excluded.updated_at`)
    .bind(body,updatedAt,owner).run();
  return result.meta.changes === 1;
}

// Password verification runs asynchronously. A block, revocation or password reset
// committed during verification must win even if the account is already active again.
export function insertCredentialSession(db, account, tokenHash, expiresAt) {
  const result=db.prepare(`INSERT INTO sessions (token_hash,account_id,expires_at)
    SELECT ?,id,? FROM accounts WHERE id=? AND status='active' AND password_hash=? AND management_version=?`)
    .bind(tokenHash,expiresAt,account.id,account.password_hash,account.management_version).run();
  return result.meta.changes === 1;
}

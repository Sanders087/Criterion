// Older orders store a single upload. Reviewed orders keep immutable pairs in review_issues.
export const hasSignatureSql='(p.signature_file IS NOT NULL OR EXISTS (SELECT 1 FROM review_issues i WHERE i.order_id=p.id))';

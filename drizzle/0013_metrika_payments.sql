CREATE TABLE metrika_payments (
 order_id TEXT PRIMARY KEY REFERENCES payment_orders(id) ON DELETE CASCADE,
 client_id TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending' CONSTRAINT metrika_payment_state CHECK(state IN ('pending','sending','sent','uncertain','rejected','expired')),
 updated_at INTEGER NOT NULL
);

import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, index, uniqueIndex, blob, primaryKey, foreignKey, check } from 'drizzle-orm/sqlite-core';
export const documents = sqliteTable('documents', {
  id: text('id').primaryKey(), owner: text('owner').notNull(), title: text('title').notNull(), kind: text('kind').notNull(), stage: text('stage').notNull(), body: text('body').notNull(), revision: integer('revision').notNull().default(0), lockToken: text('lock_token'), lockUntil: integer('lock_until'), createdAt: text('created_at').notNull(), updatedAt: text('updated_at').notNull(),
  selectedPackage: text('selected_package'),
  isTest: integer('is_test', {mode:'boolean'}).notNull().default(false),
  billingState: text('billing_state').notNull().default('legacy'), aiOperationsUsed: integer('ai_operations_used').notNull().default(0),
}, t => [index('documents_owner_updated').on(t.owner,t.updatedAt)]);
export const materials = sqliteTable('materials', {owner: text('owner').primaryKey(), body: text('body').notNull(), updatedAt: text('updated_at').notNull()});
export const accounts = sqliteTable('accounts', {id:text('id').primaryKey(), email:text('email').notNull().unique(), passwordHash:text('password_hash').notNull(), salt:text('salt').notNull(), recoveryHash:text('recovery_hash').notNull(), emailVerifiedAt:integer('email_verified_at'), createdAt:integer('created_at').notNull(),
  status:text('status', {enum:['active','blocked','archived']}).notNull().default('active'),
  managementVersion:integer('management_version').notNull().default(0)},
  t => [check('accounts_status_values',sql`${t.status} IN ('active','blocked','archived')`)]);
export const sessions = sqliteTable('sessions', {loginMethod:text('login_method',{enum:['password','email']}).notNull().default('password'),tokenHash:text('token_hash').primaryKey(), accountId:text('account_id').notNull(), expiresAt:integer('expires_at').notNull()}, t=>[index('sessions_account').on(t.accountId)]);
export const authLimits = sqliteTable('auth_limits', {key:text('key').primaryKey(), count:integer('count').notNull(), expiresAt:integer('expires_at').notNull()});

export const emailTokens = sqliteTable('email_tokens', {tokenHash:text('token_hash').primaryKey(), accountId:text('account_id').notNull(), email:text('email').notNull(), purpose:text('purpose').notNull(), credentialHash:text('credential_hash').notNull(), expiresAt:integer('expires_at').notNull(), claim:text('claim')},t=>[index('email_tokens_account').on(t.accountId)]);

export const paymentOrders = sqliteTable('payment_orders', {
  isTest: integer('is_test', {mode:'boolean'}).notNull().default(false),
  id: text('id').primaryKey(), documentId: text('document_id').notNull(), owner: text('owner').notNull(),
  operationId: text('operation_id'),
  activeDocument: text('active_document'), amount: integer('amount').notNull(), terminalKey: text('terminal_key').notNull(),
  paymentId: text('payment_id'), paymentUrl: text('payment_url'), status: text('status').notNull(),
  statusRank: integer('status_rank').notNull().default(0), createdAt: integer('created_at').notNull(), updatedAt: integer('updated_at').notNull(),
  checkedAt: integer('checked_at').notNull().default(0),
  packageSnapshot:text('package_snapshot').notNull().default('{"id":"contract","name":"Договор","amount":19900,"signature":false,"video":false,"consultationMinutes":0,"contents":["Договор под вашу ситуацию"],"terms":["Договор доступен после подтверждения оплаты банком."]}'), signatureFile:blob('signature_file',{mode:'buffer'}), videoUrl:text('video_url'), videoUploadId:text('video_upload_id'), consultationAt:text('consultation_at'), consultationTimezone:text('consultation_timezone'), meetingUrl:text('meeting_url'), consultationStatus:text('consultation_status').notNull().default('pending'), fulfillmentRevision:integer('fulfillment_revision').notNull().default(0),
  firstMissingAt: integer('first_missing_at').notNull().default(0), cancelRequestedAt: integer('cancel_requested_at').notNull().default(0),
  reconcileAttempts: integer('reconcile_attempts').notNull().default(0), reconcileNextAt: integer('reconcile_next_at').notNull().default(0),
  reconcileLeaseUntil: integer('reconcile_lease_until').notNull().default(0), notificationFailedAt: integer('notification_failed_at').notNull().default(0),
}, t => [uniqueIndex('payment_orders_operation_id').on(t.operationId), uniqueIndex('payment_orders_active_document').on(t.activeDocument), uniqueIndex('payment_orders_payment_id').on(t.paymentId), index('payment_orders_document').on(t.documentId),
  index('payment_orders_reconcile_due').on(t.reconcileNextAt,t.updatedAt),
  index('payment_orders_fulfillment').on(t.createdAt,t.id)
    .where(sql`status IN ('CONFIRMED','PARTIAL_REFUNDED','REFUNDED') AND json_extract(package_snapshot,'$.signature')=1`)]);
// Partial uploads are private until the order references their ID.
export const orderVideoUploads = sqliteTable('order_video_uploads', {
  circle:integer('circle',{mode:'boolean'}).notNull().default(false),
  publishedAt:integer('published_at'),
  durationMs:integer('duration_ms'),
  expiresAt:integer('expires_at'),
  id: text('id').primaryKey(),
  orderId: text('order_id').notNull().references(() => paymentOrders.id, {onDelete:'cascade'}),
  actor: text('actor').notNull(),
  version: integer('version').notNull(),
  size: integer('size').notNull(),
  mime: text('mime').notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [index('order_video_by_order').on(t.orderId), index('order_video_by_age').on(t.createdAt)]);

export const orderVideoChunks = sqliteTable('order_video_chunks', {
  uploadId: text('upload_id').notNull().references(() => orderVideoUploads.id, {onDelete:'cascade'}),
  chunkIndex: integer('chunk_index').notNull(),
  bytes: blob('bytes',{mode:'buffer'}).notNull(),
}, t => [primaryKey({columns:[t.uploadId,t.chunkIndex]})]);

export const paymentReconciliationClock = sqliteTable('payment_reconciliation_clock', {
  id: integer('id').primaryKey(), token: text('token').notNull(), availableAt: integer('available_at').notNull(),
});
export const adminBankCommands = sqliteTable('admin_bank_commands', {
  orderId:text('order_id').notNull().references(() => paymentOrders.id),
  requestId:text('request_id').primaryKey(),
  action:text('action',{enum:['close_or_refund','refund']}).notNull(),
  expectedStatus:text('expected_status').notNull(),
  outcome:text('outcome',{enum:['pending','completed','declined']}).notNull().default('pending'),
  rejectionReported:integer('rejection_reported',{mode:'boolean'}).notNull().default(false),
  amount:integer('amount').notNull(),
  actor:text('actor').notNull(),
  createdAt:integer('created_at').notNull(),
}, t => [uniqueIndex('admin_bank_commands_pending').on(t.orderId).where(sql`outcome='pending'`),
  index('admin_bank_commands_by_order').on(t.orderId,t.createdAt),
  check('admin_bank_commands_outcome',sql`${t.outcome} IN ('pending','completed','declined')`),
  check('admin_bank_commands_action',sql`${t.action} IN ('close_or_refund','refund')`),
  check('admin_bank_commands_amount',sql`${t.amount}>0`)]);
export const paymentEvents = sqliteTable('payment_events', {
  id: text('id').primaryKey(), orderId: text('order_id').notNull(), status: text('status').notNull(), amount: integer('amount').notNull(), createdAt: integer('created_at').notNull(),
}, t => [uniqueIndex('payment_events_once').on(t.orderId,t.status,t.amount)]);

export const metrikaPurchases = sqliteTable('metrika_purchases', {
  orderId: text('order_id').primaryKey().references(() => paymentOrders.id, {onDelete:'cascade'}),
  clientId: text('client_id').notNull(),
  transactionId: text('transaction_id').notNull().unique(),
  createdAt: integer('created_at').notNull(),
  confirmedAt: integer('confirmed_at'),
  nextAt: integer('next_at').notNull().default(0),
  attempts: integer('attempts').notNull().default(0),
}, t => [index('metrika_purchases_due').on(t.nextAt).where(sql`confirmed_at IS NOT NULL`)]);

// Delivery attempts outlive single-use tokens and never store recipients or token hashes.
export const mailAttempts = sqliteTable('mail_attempts', {
  operationId: text('operation_id').primaryKey(),
  mailType: text('mail_type').notNull(),
  providerMessageId: text('provider_message_id'),
  status: text('status').notNull(),
  errorCode: text('error_code'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [index('mail_attempts_created_at').on(table.createdAt)]);
export const orderServiceEvents = sqliteTable('order_service_events', {id:text('id').primaryKey(),orderId:text('order_id').notNull(),actor:text('actor').notNull(),action:text('action').notNull(),createdAt:integer('created_at').notNull()},t=>[index('order_service_events_order_time').on(t.orderId,t.createdAt)]);

export const staffRoles = sqliteTable('staff_roles', {
  accountId:text('account_id').notNull().references(() => accounts.id, {onDelete:'cascade'}),
  role:text('role',{enum:['support','operator','admin']}).notNull(),
}, t => [primaryKey({columns:[t.accountId,t.role]})]);

export const adminEvents = sqliteTable('admin_events', {
  id:text('id').primaryKey(), actor:text('actor').notNull(), action:text('action').notNull(),
  target:text('target').notNull(), reasonCode:text('reason_code'), createdAt:integer('created_at').notNull(),
}, t => [index('admin_events_time').on(t.createdAt,t.id)]);

export const packageSettings = sqliteTable('package_settings', {
  id:integer('id').primaryKey(), version:integer('version').notNull(),
  videoEnabled:integer('video_enabled',{mode:'boolean'}).notNull(),
  consultationEnabled:integer('consultation_enabled',{mode:'boolean'}).notNull(),
  signatureTerms:text('signature_terms').notNull(), videoTerms:text('video_terms').notNull(),
  consultationTerms:text('consultation_terms').notNull(),
});

export const adminTemplateVersions = sqliteTable('admin_template_versions', {
  id:text('id').primaryKey(), kind:text('kind').notNull(), version:integer('version').notNull(),
  template:text('template').notNull(), actor:text('actor').notNull(), createdAt:integer('created_at').notNull(),
}, t => [uniqueIndex('admin_template_kind_version').on(t.kind,t.version)]);

export const metrikaPayments=sqliteTable('metrika_payments',{orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),clientId:text('client_id'),state:text('state').notNull().default('pending'),updatedAt:integer('updated_at').notNull()},t=>[index('metrika_payments_active').on(t.orderId).where(sql`client_id IS NOT NULL`),check('metrika_payment_state',sql`${t.state} IN ('pending','sending','sent','uncertain','rejected','expired')`)]);

// A checkout email never grants a session. Only a redeemed link proves mailbox control.
export const loginLinks = sqliteTable('login_links', {
  tokenHash:text('token_hash').primaryKey(),
  email:text('email').notNull(),
  accountId:text('account_id').references(()=>accounts.id,{onDelete:'cascade'}),
  credentialHash:text('credential_hash'),
  managementVersion:integer('management_version'),
  expiresAt:integer('expires_at').notNull(),
},t=>[index('login_links_email').on(t.email),index('login_links_expiry').on(t.expiresAt)]);

export const checkoutEmails = sqliteTable('checkout_emails', {
  orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  accountId:text('account_id').notNull(),
  email:text('email').notNull(),
},t=>[index('checkout_emails_account').on(t.accountId)]);

// The file moves to the delivery queue on settlement. No interview or source material is copied.
export const checkoutDocuments=sqliteTable('checkout_documents',{
  orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  documentId:text('document_id').notNull().references(()=>documents.id,{onDelete:'cascade'}),
  revision:integer('revision').notNull(),
  sha256:text('sha256').notNull(),
  attachment:blob('attachment',{mode:'buffer'}),
  verification:text('verification').notNull().default('pending'),
},t=>[index('checkout_documents_by_document').on(t.documentId),
  check('checkout_document_state',sql`verification IN ('pending','matched','changed','invalid','cancelled')`)]);

// Pause attachment delivery and claiming a paid guest order together.
// The requested mailbox is compared by digest. Never expose it in the staff log.
export const deliveryControls=sqliteTable('delivery_controls',{
  orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  version:integer('version').notNull().default(0),
  held:integer('held',{mode:'boolean'}).notNull().default(false),
  requestedHash:text('requested_hash'),
  originalEmail:text('original_email'),
  originalAccountId:text('original_account_id'),
});
export const deliveryActions=sqliteTable('delivery_actions',{
  requestId:text('request_id').primaryKey(),
  orderId:text('order_id').notNull().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  actor:text('actor').notNull(),
  action:text('action').notNull(),
  digest:text('digest').notNull(),
  reason:text('reason').notNull(),
  createdAt:integer('created_at').notNull(),
},t=>[index('delivery_actions_history').on(t.orderId,t.createdAt)]);

// Retain the immutable attachment for failure recovery until acceptance or cancellation.
export const contractMail = sqliteTable('contract_mail', {
  generation:integer('generation').notNull().default(0),
  windowStart:integer('window_start'),
  orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  state:text('state',{enum:['pending','sending','accepted','failed','cancelled']}).notNull(),
  attachment:blob('attachment',{mode:'buffer'}),
  attempts:integer('attempts').notNull().default(0),
  nextAt:integer('next_at').notNull(),
  createdAt:integer('created_at').notNull(),
  updatedAt:integer('updated_at').notNull(),
  providerId:text('provider_id'),
  lastError:text('last_error'),
},t=>[index('contract_mail_due').on(t.nextAt).where(sql`state IN ('pending','sending')`),
  check('contract_mail_state',sql`state IN ('pending','sending','accepted','failed','cancelled')`)]);

// Missing rows denote purchases fulfilled under the previous workflow.
export const orderReviews = sqliteTable('order_reviews', {
  orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  reviewerId:text('reviewer_id'),
  state:text('state',{enum:['waiting','submitted','working','issued']}).notNull().default('waiting'),
  paidAt:integer('paid_at').notNull(),
  dueAt:integer('due_at').notNull(),
  deadlineRule:text('deadline_rule').notNull().default('weekdays-msk-2-v1'),
  requestId:text('request_id'),
  submittedAt:integer('submitted_at'),
  versionNumber:integer('version_number'),
  documentRevision:integer('document_revision'),
  snapshot:text('snapshot'),
  handoff:integer('handoff').notNull().default(1),
},t=>[index('order_review_queue').on(t.state,t.dueAt),
  index('order_reviews_due').on(t.dueAt,t.orderId),
  check('order_review_state',sql`state IN ('waiting','submitted','working','issued')`)]);

// Only explicitly submitted snapshots. An entry for the current handoff is an
// open request for changes. Advancing order_reviews.handoff closes it atomically.
export const reviewHandoffs=sqliteTable('review_handoffs',{
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  handoff:integer('handoff').notNull(),
  snapshot:text('snapshot').notNull(),
  submittedAt:integer('submitted_at').notNull(),
  requestId:text('request_id'),
  changeId:text('change_id'),
  reason:text('reason'),
  draft:text('draft'),
  draftRevision:integer('draft_revision'),
},t=>[primaryKey({columns:[t.orderId,t.handoff]}),
  uniqueIndex('review_handoff_request').on(t.orderId,t.requestId),
  uniqueIndex('review_handoff_change').on(t.orderId,t.changeId)]);

// Message sequence numbers are local to one order. Retried requests use the
// participant side rather than a guest cookie, so login does not change the key.
export const orderMessages = sqliteTable('order_messages',{
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  issueNumber:integer('issue_number'),
  videoId:text('video_id'),
  seq:integer('seq').notNull(), author:text('author').notNull(),kind:text('kind').notNull(),
  text:text('text').notNull(), createdAt:integer('created_at').notNull(), requestId:text('request_id'),
},t=>[primaryKey({columns:[t.orderId,t.seq]}),
  uniqueIndex('order_message_retry').on(t.orderId,t.author,t.requestId),
  check('order_message_author',sql`author IN ('customer','reviewer','system')`)]);

export const orderChatReads = sqliteTable('order_chat_reads',{
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  participant:text('participant').notNull(),readThrough:integer('read_through').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.participant]})]);

export const orderChatFiles = sqliteTable('order_chat_files',{
  id:text('id').primaryKey(),orderId:text('order_id').notNull(),seq:integer('seq').notNull(),
  name:text('name').notNull(),mime:text('mime').notNull(),size:integer('size').notNull(),
  digest:text('digest').notNull(),bytes:blob('bytes',{mode:'buffer'}).notNull(),
},t=>[uniqueIndex('order_chat_file_message').on(t.orderId,t.seq),
  foreignKey({columns:[t.orderId,t.seq],foreignColumns:[orderMessages.orderId,orderMessages.seq]}).onDelete('cascade')]);

// A delivery receipt per order and threshold. No email, rendered text or login token.
export const deadlineReminders=sqliteTable('deadline_reminders',{
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  kind:text('kind').notNull(),state:text('state').notNull(),
  attempts:integer('attempts').notNull(),nextAt:integer('next_at').notNull(),
  createdAt:integer('created_at').notNull(),updatedAt:integer('updated_at').notNull(),
  providerId:text('provider_id'),lastError:text('last_error'),fingerprint:text('fingerprint').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.kind]}),
  index('deadline_reminders_due').on(t.nextAt).where(sql`state IN ('pending','sending')`),
  check('deadline_reminders_kind',sql`kind IN ('customer_day','customer_soon','reviewer_soon','reviewer_overdue')`),
  check('deadline_reminders_state',sql`state IN ('pending','sending','accepted','failed','cancelled')`)]);

// Manual follow-ups are distinct from the fixed deadline thresholds. Only
// contact-independent metadata and a delivery fingerprint are persisted.
export const handoffReminders=sqliteTable('handoff_reminders',{
  requestId:text('request_id').primaryKey(),
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  actor:text('actor').notNull(),state:text('state').notNull(),
  attempts:integer('attempts').notNull().default(0),nextAt:integer('next_at').notNull(),
  createdAt:integer('created_at').notNull(),updatedAt:integer('updated_at').notNull(),
  providerId:text('provider_id'),lastError:text('last_error'),fingerprint:text('fingerprint').notNull(),
},t=>[index('handoff_reminders_order').on(t.orderId,t.updatedAt),
  index('handoff_reminders_due').on(t.nextAt).where(sql`state IN ('pending','sending')`),
  uniqueIndex('handoff_reminders_active').on(t.orderId).where(sql`state IN ('pending','sending')`),
  check('handoff_reminders_state',sql`state IN ('pending','sending','accepted','failed','cancelled')`)]);

export const orderChatMail = sqliteTable('order_chat_mail',{
  orderId:text('order_id').notNull(),seq:integer('seq').notNull(),
  state:text('state').notNull(),attempts:integer('attempts').notNull().default(0),
  nextAt:integer('next_at').notNull(),createdAt:integer('created_at').notNull(),updatedAt:integer('updated_at').notNull(),
  providerId:text('provider_id'),lastError:text('last_error'),
},t=>[primaryKey({columns:[t.orderId,t.seq]}),
  foreignKey({columns:[t.orderId,t.seq],foreignColumns:[orderMessages.orderId,orderMessages.seq]}).onDelete('cascade'),
  index('order_chat_mail_due').on(t.nextAt).where(sql`state IN ('pending','sending')`),
  check('order_chat_mail_state',sql`state IN ('pending','sending','accepted','failed','cancelled')`)]);

// An operator's private working copy. The initial text stays in order_reviews.snapshot.
export const reviewDrafts=sqliteTable('review_drafts',{
  orderId:text('order_id').primaryKey().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  revision:integer('revision').notNull(),
  body:text('body').notNull(),
  requestId:text('request_id').notNull(),
  updatedAt:integer('updated_at').notNull(),
  updatedBy:text('updated_by').notNull(),
});

export const reviewPreviews=sqliteTable('review_previews',{
  orderId:text('order_id').primaryKey().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  token:text('token').notNull().unique(),
  reviewerId:text('reviewer_id').notNull(),
  revision:integer('revision').notNull(),
  number:integer('number').notNull(),
  digest:text('digest').notNull(),
  expiresAt:integer('expires_at').notNull(),
});

export const reviewApprovals=sqliteTable('review_approvals',{
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  number:integer('number').notNull(),
  revision:integer('revision').notNull(),
  reviewerId:text('reviewer_id').notNull(),
  recipient:text('recipient').notNull(),
  token:text('token').notNull(),
  requestId:text('request_id').notNull(),
  confirmedAt:integer('confirmed_at').notNull(),
  body:text('body').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.number]}),
  uniqueIndex('review_approval_request').on(t.orderId,t.requestId),
  uniqueIndex('review_approval_draft').on(t.orderId,t.revision)]);

export const reviewIssues=sqliteTable('review_issues',{
  orderId:text('order_id').notNull(),number:integer('number').notNull(),
  docx:blob('docx',{mode:'buffer'}).notNull(),pdf:blob('pdf',{mode:'buffer'}).notNull(),
  docxHash:text('docx_hash').notNull(),pdfHash:text('pdf_hash').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.number]}),
  foreignKey({columns:[t.orderId,t.number],foreignColumns:[reviewApprovals.orderId,reviewApprovals.number]}).onDelete('cascade')]);

export const reviewIssueMail=sqliteTable('review_issue_mail',{
  generation:integer('generation').notNull().default(0),
  windowStart:integer('window_start'),
  orderId:text('order_id').notNull(),number:integer('number').notNull(),
  state:text('state').notNull(),attempts:integer('attempts').notNull().default(0),
  nextAt:integer('next_at').notNull(),createdAt:integer('created_at').notNull(),updatedAt:integer('updated_at').notNull(),
  providerId:text('provider_id'),lastError:text('last_error'),
},t=>[primaryKey({columns:[t.orderId,t.number]}),
  foreignKey({columns:[t.orderId,t.number],foreignColumns:[reviewIssues.orderId,reviewIssues.number]}).onDelete('cascade'),
  index('review_issue_mail_due').on(t.nextAt).where(sql`state IN ('pending','sending')`),
  check('review_issue_mail_state',sql`state IN ('pending','sending','accepted','failed','cancelled')`)]);

export const reviewCorrections=sqliteTable('review_corrections',{
  orderId:text('order_id').notNull(),number:integer('number').notNull(),
  reason:text('reason').notNull(),requestId:text('request_id').notNull(),
  createdAt:integer('created_at').notNull(),reviewerId:text('reviewer_id').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.number]}),
  uniqueIndex('review_correction_request').on(t.orderId,t.requestId),
  foreignKey({columns:[t.orderId,t.number],foreignColumns:[reviewIssues.orderId,reviewIssues.number]}).onDelete('cascade')]);

export const calendarProbes=sqliteTable('calendar_probes',{
  id:integer('id').primaryKey(),
  calendarHash:text('calendar_hash').notNull(),
  eventId:text('event_id').notNull(),
  startAt:integer('start_at').notNull(),
  targetAt:integer('target_at').notNull(),
  lease:text('lease').notNull(),
  leaseUntil:integer('lease_until').notNull(),
});

export const consultationPlans=sqliteTable('consultation_plans',{
  reviewerId:text('reviewer_id').primaryKey(),
  version:integer('version').notNull(),
  weekly:text('weekly').notNull(),
  closedDates:text('closed_dates').notNull(),
});

export const consultationBatches=sqliteTable('consultation_batches',{
  reviewerId:text('reviewer_id').notNull(),
  requestId:text('request_id').notNull(),
  result:text('result').notNull(),
  createdAt:integer('created_at').notNull(),
},t=>[primaryKey({columns:[t.reviewerId,t.requestId]})]);

// Instants use UTC milliseconds. A withdrawn publication retains its retry key.
export const consultationSlots=sqliteTable('consultation_slots',{
  id:text('id').primaryKey(),
  reviewerId:text('reviewer_id').notNull(),
  startAt:integer('start_at').notNull(),
  requestId:text('request_id').notNull(),
  createdAt:integer('created_at').notNull(),
  removedAt:integer('removed_at'),
},t=>[uniqueIndex('consultation_slots_retry').on(t.reviewerId,t.requestId),
  uniqueIndex('consultation_slots_active').on(t.reviewerId,t.startAt).where(sql`removed_at IS NULL`)]);

export const consultationBookings=sqliteTable('consultation_bookings',{
  orderId:text('order_id').primaryKey().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  slotId:text('slot_id').notNull().references(()=>consultationSlots.id),
  releasedAt:integer('released_at'),
  startAt:integer('start_at').notNull(),
  zone:text('zone').notNull(),
  method:text('method').notNull(),
  status:text('status').notNull(),
  requestId:text('request_id').notNull(),
  eventId:text('event_id').notNull().unique(),
  createdAt:integer('created_at').notNull(),
  updatedAt:integer('updated_at').notNull(),
},t=>[uniqueIndex('consultation_bookings_start').on(t.startAt).where(sql`released_at IS NULL`),
  uniqueIndex('active_consultation_slot').on(t.slotId).where(sql`released_at IS NULL`),
  check('consultation_booking_status',sql`status IN ('pending','scheduled','completed')`),
  check('consultation_booking_method',sql`method IN ('meet','teams','telemost','whatsapp','telegram')`)]);

// Simulation contains no client or order identifiers.
export const calendarMockEvents=sqliteTable('calendar_mock_events',{
  id:text('id').primaryKey(),
  startAt:integer('start_at').notNull(),
  endAt:integer('end_at').notNull(),
  cancelledAt:integer('cancelled_at'),
},t=>[index('calendar_mock_time').on(t.startAt),
  check('calendar_mock_duration',sql`end_at > start_at`)]);

// Keep operation keys after cancellation. A stale retry must not change a new booking.
export const consultationChanges=sqliteTable('consultation_changes',{
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  requestId:text('request_id').notNull(),
  version:integer('version').notNull(),
  actor:text('actor').notNull(),
  action:text('action').notNull(),
  slotId:text('slot_id'),
  bookingRequest:text('booking_request').notNull(),
  previousStart:integer('previous_start').notNull(),
  nextStart:integer('next_start'),
  zone:text('zone').notNull(),
  createdAt:integer('created_at').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.requestId]}),
  uniqueIndex('consultation_changes_revision').on(t.orderId,t.version),
  check('consultation_change_actor',sql`actor IN ('customer','reviewer')`),
  check('consultation_change_action',sql`action IN ('reschedule','cancel','no_show')`)]);

export const consultationNotifications=sqliteTable('consultation_notifications',{
  orderId:text('order_id').notNull(),
  requestId:text('request_id').notNull(),
  state:text('state').notNull(),
  attempts:integer('attempts').notNull().default(0),
  nextAt:integer('next_at').notNull(),
  updatedAt:integer('updated_at').notNull(),
  providerId:text('provider_id'),
},t=>[primaryKey({columns:[t.orderId,t.requestId]}),
  foreignKey({columns:[t.orderId,t.requestId],foreignColumns:[consultationChanges.orderId,consultationChanges.requestId]}).onDelete('cascade'),
  index('consultation_notifications_due').on(t.nextAt).where(sql`state IN ('pending','sending')`),
  check('consultation_notification_state',sql`state IN ('pending','sending','accepted','failed','cancelled')`)]);

// Proposals only. Publishing one never deletes data or changes customer access.
export const retentionPolicies=sqliteTable('retention_policies',{
  version:integer('version').primaryKey(),
  author:text('author').notNull(),
  createdAt:integer('created_at').notNull(),
  policy:text('policy').notNull(),
},()=>[check('retention_policy_json',sql`json_valid(policy)`)]);

// A new verified refund enters manual review. Allocations are cumulative.
export const refundAccess=sqliteTable('refund_access',{
  orderId:text('order_id').primaryKey().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  version:integer('version').notNull(),
  pending:integer('pending').notNull(),
  revoked:text('revoked').notNull(),
  updatedAt:integer('updated_at').notNull(),
  ruleVersion:integer('rule_version').notNull(),
},()=>[check('refund_access_valid',sql`pending IN (0,1) AND json_valid(revoked)`)]);

export const refundDecisions=sqliteTable('refund_decisions',{
  orderId:text('order_id').notNull().references(()=>paymentOrders.id,{onDelete:'cascade'}),
  version:integer('version').notNull(),
  requestId:text('request_id').notNull().unique(),
  author:text('author').notNull(),
  reason:text('reason').notNull(),
  revoked:text('revoked').notNull(),
  createdAt:integer('created_at').notNull(),
  ruleVersion:integer('rule_version').notNull(),
},t=>[primaryKey({columns:[t.orderId,t.version]})]);

// One durable operation per event. A move keeps the old booking and holds
// its target until Google confirms the write. A cancelled event is never reused.
export const calendarJobs=sqliteTable('calendar_jobs',{
  eventId:text('event_id').primaryKey(),
  orderId:text('order_id').notNull().references(()=>orderReviews.orderId,{onDelete:'cascade'}),
  calendarHash:text('calendar_hash').notNull(),
  action:text('action').notNull(),
  state:text('state').notNull(),
  startAt:integer('start_at').notNull(),
  targetAt:integer('target_at'),
  targetSlot:text('target_slot'),
  requestId:text('request_id').notNull(),
  version:integer('version').notNull(),
  actor:text('actor').notNull(),
  meetRequest:text('meet_request'),
  meet:text('meet').notNull(),
  sent:integer('sent').notNull().default(0),
  attempts:integer('attempts').notNull().default(0),
  nextAt:integer('next_at').notNull(),
  lease:text('lease'),
  leaseUntil:integer('lease_until'),
  updatedAt:integer('updated_at').notNull(),
},t=>[
  index('calendar_jobs_due').on(t.nextAt).where(sql`state <> 'closed'`),
  uniqueIndex('calendar_jobs_active').on(t.orderId).where(sql`state <> 'closed'`),
  uniqueIndex('calendar_jobs_target').on(t.targetAt).where(sql`target_at IS NOT NULL AND state <> 'closed'`),
  check('calendar_job_action',sql`action IN ('create','check','move','cancel','meet','refund')`),
  check('calendar_job_state',sql`state IN ('pending','synced','conflict','closed')`),
  check('calendar_job_meet',sql`meet IN ('none','pending','ready','failed')`),
]);

// Preserve digests after cancellation so a room cannot cross between bookings.
export const calendarRooms=sqliteTable('calendar_rooms',{
  digest:text('digest').primaryKey(),
  eventId:text('event_id').notNull().references(()=>calendarJobs.eventId,{onDelete:'cascade'}),
});

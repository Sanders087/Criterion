# Direct T-Bank transport on Amvera

Set TBANK_TRANSPORT=direct at runtime to send bank requests directly from the application. The existing terminal, password, API URL and receipt settings remain in use. Existing TBANK_GATEWAY_URL, TBANK_GATEWAY_SECRET and TBANK_NOTIFICATION_URL are retained but ignored in direct mode. New orders use TBANK_PUBLIC_URL + /api/payments/tbank/notification for callbacks.

The transport only accepts HTTPS and the four supported methods on the existing bank host allowlist. Bank CAs already present in the repository are copied into the runtime image and used only by the bank HTTPS agent. Certificate and hostname checks remain enabled. Redirects are never followed, the existing operation deadline is preserved, and responses are bounded to 1 MiB.

Rollback: unset TBANK_TRANSPORT and restart, or redeploy parent 37c5705f13bc2764980d65eac54d5325815e3f90. Stored gateway settings are unchanged. Existing orders keep their original bank callback URL; reconcile their statuses through the application.

Validation on 2026-12-02: 125 unit tests, production build, 89 payment integration checks with simulated bank. Live connectivity and a real payment must be verified separately after deployment.

Live diagnosis: direct Init, CheckOrder, GetState and Cancel returned successfully from Amvera; real cancellation notifications were accepted. Init returned pay.linksecurepayment.com as PaymentURL host through the authenticated bank API, with matching order, terminal and amount. The exact host is now allowlisted alongside the documented securepayments.tinkoff.ru host; lookalikes remain rejected. Final local validation: 126 unit tests, production build and 89 payment integration checks. Temporary NODE_OPTIONS diagnostics were removed from configured environment before deployment. A completed customer payment is still a separate acceptance step.

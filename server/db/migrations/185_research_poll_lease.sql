-- Short lease shared by interactive polls and the reconciliation worker.
-- Null leaves pre-existing jobs eligible for immediate processing.
ALTER TABLE research_gateway_jobs
  ADD COLUMN refresh_until timestamptz,
  ADD COLUMN review_alert_at timestamptz;

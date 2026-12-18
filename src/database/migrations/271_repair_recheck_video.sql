-- Repair quality recheck (2026-12-18): each new problem the shop finds can carry a short video, stored as evidence stage RECHECK.
ALTER TABLE repair_media DROP CONSTRAINT IF EXISTS repair_media_evidence_stage_check;
ALTER TABLE repair_media ADD CONSTRAINT repair_media_evidence_stage_check
  CHECK (evidence_stage IN ('CUSTOMER_SUBMISSION', 'INTAKE', 'DIAGNOSIS', 'REPAIR_PROGRESS', 'FINAL_QC', 'DELIVERY', 'DISPUTE', 'RECHECK'));

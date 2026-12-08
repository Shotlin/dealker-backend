-- Migration 258: vendor business proof = GST *or* MSME (Udyam)
-- Trade licence / FSSAI are no longer asked at registration (old rows and enum values are kept).

ALTER TABLE vendor_profiles ADD COLUMN IF NOT EXISTS udyam_number VARCHAR(30);
ALTER TABLE vendor_profiles ADD COLUMN IF NOT EXISTS business_proof_type VARCHAR(8);
ALTER TABLE vendor_profiles DROP CONSTRAINT IF EXISTS vendor_profiles_business_proof_type_check;
ALTER TABLE vendor_profiles ADD CONSTRAINT vendor_profiles_business_proof_type_check
  CHECK (business_proof_type IS NULL OR business_proof_type IN ('GST', 'MSME'));

-- Existing vendors who already gave a GSTIN keep working: they are GST vendors.
UPDATE vendor_profiles SET business_proof_type = 'GST'
 WHERE business_proof_type IS NULL AND COALESCE(gstin, '') <> '';

ALTER TABLE vendor_documents DROP CONSTRAINT IF EXISTS vendor_documents_document_type_check;
ALTER TABLE vendor_documents ADD CONSTRAINT vendor_documents_document_type_check
  CHECK (document_type IN ('TRADE_LICENSE', 'GSTIN_CERTIFICATE', 'FSSAI_LICENSE', 'PAN_CARD', 'BANK_CANCELLED_CHEQUE', 'UDYAM_CERTIFICATE', 'OTHER'));

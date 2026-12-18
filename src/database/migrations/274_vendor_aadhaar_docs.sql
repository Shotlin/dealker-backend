-- 274_vendor_aadhaar_docs.sql
-- Vendor identity proof: Aadhaar card front and back are separate documents.
ALTER TABLE vendor_documents DROP CONSTRAINT IF EXISTS vendor_documents_document_type_check;
ALTER TABLE vendor_documents ADD CONSTRAINT vendor_documents_document_type_check
  CHECK (document_type IN ('TRADE_LICENSE', 'GSTIN_CERTIFICATE', 'FSSAI_LICENSE', 'PAN_CARD', 'BANK_CANCELLED_CHEQUE', 'UDYAM_CERTIFICATE', 'AADHAAR_FRONT', 'AADHAAR_BACK', 'OTHER'));

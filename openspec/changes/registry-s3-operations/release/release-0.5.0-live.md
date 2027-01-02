# 0.5.0 live release (2027-01-02)
- Jenkins lv-s3-main #9, commit 3df84f6, digest sha256:a4a3d02ca4d1c767c70a981f30bb97fbe57898735387688c75acc834892b1a6c
- Traffic: build in 1.16 GB / out 0.03 GB (node-traffic.sh)
- Backup /root/backups/lvs3-20270102T014416Z.tgz (16 entries); rollout 01:44:18 -> 01:44:44 UTC (~26 s)
- Rollback rehearsal vs 0.4.0: ALL PASS (rollback-rehearsal-0.4.0.txt)
- Outside proofs: PDFs equal (FounderCV, MVPProof, StartupQatar deck); QSTP deck unchanged vs pre-deploy backup (3eca8224e72e), local copy is newer (0265384f9e46), NOT uploaded; PDF headers ok; /mcp 403; listeners 9000/9001 only; version 0.5.0
- Throwaway-bucket functional check: all PASS, resources deleted
- Finding: Range GET + x-amz-checksum-mode ENABLED returns full-object checksum header (boto3 default validation fails); follow-up

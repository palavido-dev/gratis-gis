-- Storage threshold emails to org admins (80, 95 and 100 percent).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'storage-threshold';

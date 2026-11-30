-- Email to the person who set up a layer feed when it keeps failing (#871).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'feed-refresh-failing';

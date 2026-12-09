-- Email and in-app notice to a person when an AI assistant is connected to
-- their account at their organization's address.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'assistant-connected';

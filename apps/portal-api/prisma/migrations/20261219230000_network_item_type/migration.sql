-- Utility network tracing: a Network item names the pipe, valve and structure
-- layers of a water, sewer or storm network and keeps the joins a person added.
-- The graph is rebuilt from the layers, so there is no new table.
ALTER TYPE "ItemType" ADD VALUE IF NOT EXISTS 'network';

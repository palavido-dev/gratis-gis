-- #2472 shared store for live-connection tickets (presence and shared drawing).
--
-- Replaces the per-process map in RealtimeService and DrawingsCollabService.
-- With two API instances behind a load balancer, a ticket handed out by one
-- was unknown to the other about half the time and the connection was refused.
-- Only a hash of the ticket is stored. Consuming is a DELETE, which keeps the
-- single-use guarantee when two instances are asked at once.

CREATE TABLE "realtime_ticket" (
    "token_hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "realtime_ticket_pkey" PRIMARY KEY ("token_hash")
);

-- Supports the expired-ticket sweep done when a ticket is made.
CREATE INDEX "realtime_ticket_expires_at_idx" ON "realtime_ticket" ("expires_at");

-- Authenticated relay streams and relay trust classes.
--
-- relay_routes.source_auth: where a route is in turning on authenticated stream records (relay_stream_auth_v1).
-- 'off': nothing changes; 'source': its sources offer authenticated records; 'on': its targets also refuse a tunnel
-- that does not authenticate. Every route starts off: Opfield turns it on once both ends advertise the capability.
--
-- relay_instances.trust_class: 'own' (every relay so far; nothing changes for it) or 'third_party', which an admin
-- sets for a relay on a machine run by someone else: workload endpoints are not placed there.
ALTER TABLE "relay_routes" ADD COLUMN IF NOT EXISTS "source_auth" varchar(16) DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_instances" ADD COLUMN IF NOT EXISTS "trust_class" varchar(16) DEFAULT 'own' NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_instances" DROP CONSTRAINT IF EXISTS "relay_instances_trust_class_valid";--> statement-breakpoint
ALTER TABLE "relay_instances" ADD CONSTRAINT "relay_instances_trust_class_valid" CHECK ("relay_instances"."trust_class" in ('own', 'third_party'));

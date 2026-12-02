ALTER TABLE "job" ADD COLUMN "owner_id" text;--> statement-breakpoint
ALTER TABLE "job" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "usage" ADD COLUMN "guest" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "job_owner_id_claimed_at_idx" ON "job" USING btree ("owner_id","claimed_at");
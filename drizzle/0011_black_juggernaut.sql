CREATE TYPE "public"."usage_status" AS ENUM('reserved', 'settled');--> statement-breakpoint
CREATE TABLE "quota_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text,
	"feature" text NOT NULL,
	"model" text NOT NULL,
	"status" "usage_status" DEFAULT 'reserved' NOT NULL,
	"estimate" double precision NOT NULL,
	"cost" double precision,
	"input_tokens" integer,
	"output_tokens" integer,
	"units" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "quota_event" ADD CONSTRAINT "quota_event_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage" ADD CONSTRAINT "usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quota_event_user_id_kind_created_at_idx" ON "quota_event" USING btree ("user_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "usage_created_at_idx" ON "usage" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "usage_user_id_created_at_idx" ON "usage" USING btree ("user_id","created_at");
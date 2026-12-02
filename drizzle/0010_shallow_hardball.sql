CREATE TYPE "public"."studio_output_status" AS ENUM('queued', 'running', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."studio_output_type" AS ENUM('audio', 'mind_map', 'quiz', 'flashcards', 'presentation', 'video', 'infographic', 'data_table');--> statement-breakpoint
CREATE TABLE "studio_output" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notebook_id" uuid NOT NULL,
	"type" "studio_output_type" NOT NULL,
	"status" "studio_output_status" DEFAULT 'queued' NOT NULL,
	"progress" jsonb,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"title" text NOT NULL,
	"content" jsonb,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "studio_output" ADD CONSTRAINT "studio_output_notebook_id_notebook_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebook"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "studio_output_notebook_id_created_at_idx" ON "studio_output" USING btree ("notebook_id","created_at");--> statement-breakpoint
CREATE INDEX "studio_output_active_idx" ON "studio_output" USING btree ("status") WHERE "studio_output"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "job_payload_output_id_idx" ON "job" USING btree (("payload" ->> 'outputId'));
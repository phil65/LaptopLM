CREATE TYPE "public"."note_kind" AS ENUM('manual', 'saved_answer', 'studio');--> statement-breakpoint
CREATE TYPE "public"."note_status" AS ENUM('streaming', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "note" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notebook_id" uuid NOT NULL,
	"kind" "note_kind" NOT NULL,
	"studio_type" text,
	"title" text NOT NULL,
	"markdown" text DEFAULT '' NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_id" uuid,
	"status" "note_status" DEFAULT 'ready' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_source_id_unique" UNIQUE("source_id")
);
--> statement-breakpoint
ALTER TABLE "note" ADD CONSTRAINT "note_notebook_id_notebook_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebook"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note" ADD CONSTRAINT "note_source_id_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."source"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_notebook_id_idx" ON "note" USING btree ("notebook_id");